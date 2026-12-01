//! Control-protocol types and helpers shared by the daemon, server, and registry.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Bumped whenever the daemon/server control contract changes incompatibly.
pub const PROTOCOL: u32 = 1;

/// Names of the Server-Sent Events pushed by `GET /r/{id}/api/events`.
pub mod event_stream {
    /// `event: change` carries the repository state version; clients should refresh their
    /// view of the repository. The stream opens with a snapshot frame,
    /// `{"version": "<16 hex chars>", "snapshot": true}`, holding the version observed at
    /// connect time, so a client that reconnects learns about the changes it missed. Later
    /// frames carry `{"version": "<16 hex chars>"}` for versions the client has not seen
    /// and omit `snapshot`. When the repository's fingerprint cannot be read the version is
    /// `"unknown"`.
    pub const CHANGE: &str = "change";
    /// `event: closed` carries `{}` right before the stream ends because the
    /// repository registration was removed (for every tab and CLI session). A server
    /// shutdown ends the stream without this event.
    pub const CLOSED: &str = "closed";
}

/// `POST /_gitto/repos` request body.
#[derive(Debug, Serialize, Deserialize)]
pub struct Register {
    pub path: PathBuf,
}

/// `GET /_gitto/health` response body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Health {
    pub protocol: u32,
    pub version: String,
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
        };
        let json = serde_json::to_string(&health).unwrap();
        assert_eq!(json, r#"{"protocol":1,"version":"0.0.0"}"#);
        assert_eq!(serde_json::from_str::<Health>(&json).unwrap(), health);
        let register: Register = serde_json::from_str(r#"{"path":"/tmp"}"#).unwrap();
        assert_eq!(register.path, PathBuf::from("/tmp"));
    }
}
