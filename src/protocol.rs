//! Control-protocol types and framing shared by the daemon and the CLI.
//!
//! The CLI controls the daemon over a private Unix socket: one newline-terminated JSON
//! request per connection and one newline-terminated JSON reply.

use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::io;
use std::path::PathBuf;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::registry::Registration;

/// Bumped whenever the daemon/CLI control contract changes incompatibly.
pub const PROTOCOL: u32 = 2;

/// The largest control message accepted, including the trailing newline.
pub const MAX_MESSAGE: usize = 64 * 1024;

/// Names of the Server-Sent Events pushed by `GET /r/{id}/api/events`.
pub mod event_stream {
    /// `event: change` carries `{"version": "<16 hex chars>"}` when the repository
    /// state changed; clients should refresh their view of the repository.
    pub const CHANGE: &str = "change";
    /// `event: closed` carries `{}` right before the stream ends because the
    /// repository registration was removed (for every tab and CLI session).
    pub const CLOSED: &str = "closed";
}

/// What the running daemon reports about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Health {
    pub protocol: u32,
    pub version: String,
    pub port: u16,
}

/// One CLI request.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Health,
    List,
    Register { path: PathBuf },
    Shutdown,
}

/// One daemon reply. Domain failures are replies, not connection failures, so the CLI can
/// report the reason the daemon gave.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "reply", rename_all = "snake_case", deny_unknown_fields)]
pub enum Reply {
    Health { health: Health },
    Registrations { registrations: Vec<Registration> },
    Registered { registration: Registration },
    Stopped,
    Error { error: String },
}

/// Write one newline-terminated JSON message.
pub async fn write_message<W, T>(writer: &mut W, message: &T) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let mut line = serde_json::to_vec(message).map_err(io::Error::other)?;
    line.push(b'\n');
    writer.write_all(&line).await?;
    writer.flush().await
}

#[derive(Debug, thiserror::Error)]
pub enum MessageError {
    #[error("The gitto daemon closed the control connection")]
    Closed,
    #[error("The gitto control message is too large")]
    TooLarge,
    #[error("Invalid gitto control message: {0}")]
    Invalid(serde_json::Error),
    #[error(transparent)]
    Io(#[from] io::Error),
}

/// Read one newline-terminated JSON message, refusing to buffer more than [`MAX_MESSAGE`].
pub async fn read_message<R, T>(reader: &mut R) -> Result<T, MessageError>
where
    R: AsyncBufRead + Unpin,
    T: DeserializeOwned,
{
    let mut line = Vec::new();
    let mut limited = (&mut *reader).take(MAX_MESSAGE as u64);
    let read = limited.read_until(b'\n', &mut line).await?;
    if read == 0 {
        return Err(MessageError::Closed);
    }
    if !line.ends_with(b"\n") {
        return Err(MessageError::TooLarge);
    }
    serde_json::from_slice(&line).map_err(MessageError::Invalid)
}

/// Lowercase hex string of `bytes` random bytes, twice as many characters.
pub fn random_hex(bytes: usize) -> Result<String, getrandom::Error> {
    let mut buffer = vec![0_u8; bytes];
    getrandom::fill(&mut buffer)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(bytes * 2);
    for byte in buffer {
        hex.push(HEX[(byte >> 4) as usize] as char);
        hex.push(HEX[(byte & 0x0f) as usize] as char);
    }
    Ok(hex)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn random_hex_length_and_alphabet() {
        let hex = random_hex(16).unwrap();
        assert_eq!(hex.len(), 32);
        assert!(hex.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(random_hex(16).unwrap(), hex);
        assert_eq!(random_hex(0).unwrap(), "");
    }

    #[test]
    fn control_types_round_trip() {
        let health = Health {
            protocol: PROTOCOL,
            version: "0.0.0".into(),
            port: 47319,
        };
        let json = serde_json::to_string(&health).unwrap();
        assert_eq!(json, r#"{"protocol":2,"version":"0.0.0","port":47319}"#);
        assert_eq!(serde_json::from_str::<Health>(&json).unwrap(), health);
        let register: Command =
            serde_json::from_str(r#"{"command":"register","path":"/tmp"}"#).unwrap();
        assert!(matches!(register, Command::Register { path } if path.as_os_str() == "/tmp"));
        assert!(serde_json::from_str::<Command>(r#"{"command":"list"}"#).is_ok());
        assert!(serde_json::from_str::<Command>(r#"{"command":"unknown"}"#).is_err());
        let reply = Reply::Registrations {
            registrations: vec![Registration {
                id: "0123456789abcdef0123456789abcdef".into(),
                path: PathBuf::from("/tmp"),
                status: crate::registry::RegistrationStatus::Active,
            }],
        };
        let json = serde_json::to_string(&reply).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&json).unwrap()["reply"],
            "registrations"
        );
    }

    #[tokio::test]
    async fn framing_round_trips_a_message() {
        let (mut writer, reader) = tokio::io::duplex(4096);
        let mut reader = tokio::io::BufReader::new(reader);
        tokio::time::timeout(Duration::from_secs(5), async {
            let written =
                tokio::spawn(async move { write_message(&mut writer, &Command::Health).await });
            let received: Command = read_message(&mut reader).await.unwrap();
            assert!(matches!(received, Command::Health));
            written.await.unwrap().unwrap();
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn framing_refuses_to_buffer_an_oversized_message() {
        // A message with no newline inside the limit is reported as too large instead of being
        // parsed from a truncated buffer.
        let (mut write, read) = tokio::io::duplex(MAX_MESSAGE * 2);
        let payload = vec![b'x'; MAX_MESSAGE];
        let writer = tokio::spawn(async move {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut write, &payload).await;
        });
        let mut reader = tokio::io::BufReader::new(read);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            read_message::<_, Command>(&mut reader),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(MessageError::TooLarge)));
        tokio::time::timeout(Duration::from_secs(5), writer)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn framing_reports_a_closed_connection() {
        // Closing before a full message is a closed connection, not an invalid one.
        let (write, read) = tokio::io::duplex(16);
        drop(write);
        let mut reader = tokio::io::BufReader::new(read);
        let result = tokio::time::timeout(
            Duration::from_secs(5),
            read_message::<_, Command>(&mut reader),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(MessageError::Closed)));
    }
}
