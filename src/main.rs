mod api;
mod assets;
mod cli;
mod daemon;
mod git;
mod protocol;
mod registry;
mod server;

use clap::Parser;
use std::io::{ErrorKind, Write};

#[tokio::main]
async fn main() {
    let cli = cli::Cli::parse();
    if cli.licenses {
        if let Err(error) = write!(
            std::io::stdout(),
            "gitto\n\n{}\n{}",
            include_str!("../LICENSE"),
            include_str!("../THIRD_PARTY_NOTICES.txt")
        ) && error.kind() != ErrorKind::BrokenPipe
        {
            eprintln!("gitto: {error}");
            std::process::exit(1);
        }
        return;
    }
    let result = if cli.server {
        server::run(cli).await
    } else {
        daemon::run(cli).await
    };
    if let Err(error) = result {
        // A reader that stops early (`gitto --list | head`) ends the output normally, as
        // `--licenses` already does.
        if is_broken_pipe(&*error) {
            return;
        }
        eprintln!("gitto: {error}");
        std::process::exit(1);
    }
}

fn is_broken_pipe(error: &(dyn std::error::Error + 'static)) -> bool {
    error
        .downcast_ref::<std::io::Error>()
        .is_some_and(|error| error.kind() == ErrorKind::BrokenPipe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_closed_stdout_counts_as_a_broken_pipe() {
        let closed: Box<dyn std::error::Error> =
            Box::new(std::io::Error::new(ErrorKind::BrokenPipe, "closed"));
        assert!(is_broken_pipe(&*closed));
        let denied: Box<dyn std::error::Error> =
            Box::new(std::io::Error::new(ErrorKind::PermissionDenied, "denied"));
        assert!(!is_broken_pipe(&*denied));
        let other: Box<dyn std::error::Error> = "A plain error".into();
        assert!(!is_broken_pipe(&*other));
    }
}
