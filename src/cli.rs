use clap::Parser;
use std::path::PathBuf;

/// The loopback port the shared daemon listens on unless `--port` overrides it when the
/// daemon starts.
pub const DEFAULT_PORT: u16 = 47319;

#[derive(Debug, Parser)]
#[command(version, about = "Browse a local Git repository in your browser")]
pub struct Cli {
    /// Repository path (subdirectories are also accepted)
    #[arg(default_value = ".")]
    pub path: PathBuf,
    /// Start the daemon on this loopback port instead of the default 47319
    #[arg(
        long,
        value_name = "PORT",
        value_parser = clap::value_parser!(u16).range(1..),
        conflicts_with_all = ["list", "kill"]
    )]
    pub port: Option<u16>,
    /// Print the URL without opening a browser
    #[arg(long)]
    pub no_open: bool,
    /// List the repositories the running daemon serves
    #[arg(
        long,
        visible_alias = "ls",
        conflicts_with_all = ["path", "no_open", "server", "kill", "port"]
    )]
    pub list: bool,
    /// Stop the shared daemon
    #[arg(
        long,
        conflicts_with_all = ["path", "no_open", "server", "list", "port"]
    )]
    pub kill: bool,
    /// Run the internal shared daemon in the foreground
    #[arg(long, hide = true, conflicts_with_all = ["path", "no_open"])]
    pub server: bool,
    /// Print gitto's license and third-party notices
    #[arg(long, exclusive = true)]
    pub licenses: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_command_uses_repository_path_and_the_default_port() {
        let cli = Cli::try_parse_from(["gitto", "."]).unwrap();
        assert_eq!(cli.path, PathBuf::from("."));
        assert_eq!(cli.port, None);
        assert!(!cli.no_open);
        assert!(!cli.list);
        assert!(!cli.kill);
        assert!(!cli.server);
        assert!(!cli.licenses);
        assert_eq!(DEFAULT_PORT, 47319);
    }

    #[test]
    fn kill_stops_the_shared_daemon_without_a_port_argument() {
        assert!(Cli::try_parse_from(["gitto", "--kill"]).unwrap().kill);
        for value in ["0", "65536", "-1", "all", "47319"] {
            assert!(
                Cli::try_parse_from(["gitto", "--kill", value]).is_err(),
                "accepted: --kill {value}"
            );
        }
    }

    #[test]
    fn kill_cannot_be_combined_with_other_modes_or_a_port() {
        for args in [
            vec!["gitto", ".", "--kill"],
            vec!["gitto", "--kill", "--no-open"],
            vec!["gitto", "--kill", "--list"],
            vec!["gitto", "--kill", "--server"],
            vec!["gitto", "--kill", "--port", "5000"],
        ] {
            assert!(
                Cli::try_parse_from(args.clone()).is_err(),
                "accepted: {args:?}"
            );
        }
    }

    #[test]
    fn help_lists_the_kill_option() {
        let help = Cli::try_parse_from(["gitto", "--help"]).unwrap_err();
        assert!(help.to_string().contains("--kill"));
    }

    #[test]
    fn development_options_and_invalid_ports() {
        let cli = Cli::try_parse_from(["gitto", "src", "--port", "3000", "--no-open"]).unwrap();
        assert_eq!(cli.port, Some(3000));
        assert!(cli.no_open);
        assert!(Cli::try_parse_from(["gitto", "--port", "65536"]).is_err());
    }

    #[test]
    fn zero_port_is_rejected() {
        assert!(Cli::try_parse_from(["gitto", "--port", "0"]).is_err());
    }

    #[test]
    fn list_aliases_are_flags_but_ls_remains_a_path() {
        for flag in ["--list", "--ls"] {
            let cli = Cli::try_parse_from(["gitto", flag]).unwrap();
            assert!(cli.list);
            assert_eq!(cli.port, None);
            assert!(Cli::try_parse_from(["gitto", flag, "--port", "5000"]).is_err());
        }
        let cli = Cli::try_parse_from(["gitto", "ls"]).unwrap();
        assert_eq!(cli.path, PathBuf::from("ls"));
        assert!(!cli.list);
    }

    #[test]
    fn server_mode_starts_the_daemon_on_an_optional_port() {
        assert!(Cli::try_parse_from(["gitto", "--server"]).unwrap().server);
        assert_eq!(
            Cli::try_parse_from(["gitto", "--server", "--port", "5000"])
                .unwrap()
                .port,
            Some(5000)
        );
        let help = Cli::try_parse_from(["gitto", "--help"]).unwrap_err();
        assert!(!help.to_string().contains("--server"));
    }

    #[test]
    fn help_lists_the_licenses_option() {
        let help = Cli::try_parse_from(["gitto", "--help"]).unwrap_err();
        assert!(help.to_string().contains("--licenses"));
    }

    #[test]
    fn licenses_option_preserves_repository_paths_and_rejects_other_arguments() {
        let cli = Cli::try_parse_from(["gitto", "--licenses"]).unwrap();
        assert!(cli.licenses);

        for path in ["licenses", "./licenses"] {
            let cli = Cli::try_parse_from(["gitto", path]).unwrap();
            assert_eq!(cli.path, PathBuf::from(path));
            assert!(!cli.licenses);
        }

        assert!(Cli::try_parse_from(["gitto", ".", "--licenses"]).is_err());
        assert!(Cli::try_parse_from(["gitto", "--no-open", "--licenses"]).is_err());
    }
}
