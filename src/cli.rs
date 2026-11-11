use clap::Parser;
use std::path::PathBuf;

/// Which shared server `--kill` stops.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KillTarget {
    All,
    Port(u16),
}

fn parse_kill_target(value: &str) -> Result<KillTarget, String> {
    if value == "all" {
        return Ok(KillTarget::All);
    }
    match value.parse::<u16>() {
        Ok(port) if port > 0 => Ok(KillTarget::Port(port)),
        _ => Err("expected 'all' or a port between 1 and 65535".to_owned()),
    }
}

#[derive(Debug, Parser)]
#[command(version, about = "Browse a local Git repository in your browser")]
pub struct Cli {
    /// Repository path (subdirectories are also accepted)
    #[arg(default_value = ".")]
    pub path: PathBuf,
    /// Use this fixed loopback port for the shared server
    #[arg(long, default_value_t = 47319, value_parser = clap::value_parser!(u16).range(1..))]
    pub port: u16,
    /// Print the URL without opening a browser
    #[arg(long)]
    pub no_open: bool,
    /// List registered repositories without starting the server
    #[arg(long, visible_alias = "ls", conflicts_with_all = ["path", "no_open", "server"])]
    pub list: bool,
    /// Stop the shared server and exit (omit PORT to stop every port)
    #[arg(
        long,
        value_name = "PORT",
        num_args = 0..=1,
        default_missing_value = "all",
        value_parser = parse_kill_target,
        conflicts_with_all = ["path", "no_open", "server", "list", "port"]
    )]
    pub kill: Option<KillTarget>,
    /// Run the internal shared server in the foreground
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
    fn basic_command_uses_repository_path_and_fixed_port() {
        let cli = Cli::try_parse_from(["gitto", "."]).unwrap();
        assert_eq!(cli.path, PathBuf::from("."));
        assert_eq!(cli.port, 47319);
        assert!(!cli.no_open);
        assert!(!cli.list);
        assert_eq!(cli.kill, None);
        assert!(!cli.server);
        assert!(!cli.licenses);
    }

    #[test]
    fn kill_stops_every_port_by_default_or_one_explicit_port() {
        let all = Cli::try_parse_from(["gitto", "--kill"]).unwrap();
        assert_eq!(all.kill, Some(KillTarget::All));
        assert_eq!(
            Cli::try_parse_from(["gitto", "--kill", "47320"])
                .unwrap()
                .kill,
            Some(KillTarget::Port(47320))
        );
        assert_eq!(
            Cli::try_parse_from(["gitto", "--kill", "all"])
                .unwrap()
                .kill,
            Some(KillTarget::All)
        );
        for value in ["0", "65536", "-1", "server"] {
            assert!(Cli::try_parse_from(["gitto", "--kill", value]).is_err());
        }
    }

    #[test]
    fn kill_cannot_be_combined_with_other_modes_or_a_fixed_port() {
        for args in [
            vec!["gitto", ".", "--kill"],
            vec!["gitto", "--kill", "--no-open"],
            vec!["gitto", "--kill", "--list"],
            vec!["gitto", "--kill", "--server"],
            vec!["gitto", "--kill", "--port", "5000"],
            vec!["gitto", "--kill", "47320", "--port", "47319"],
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
        assert_eq!(cli.port, 3000);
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
            let cli = Cli::try_parse_from(["gitto", flag, "--port", "5000"]).unwrap();
            assert!(cli.list);
            assert_eq!(cli.port, 5000);
        }
        let cli = Cli::try_parse_from(["gitto", "ls"]).unwrap();
        assert_eq!(cli.path, PathBuf::from("ls"));
        assert!(!cli.list);
    }

    #[test]
    fn server_mode_is_internal_and_hidden_from_help() {
        assert!(Cli::try_parse_from(["gitto", "--server"]).unwrap().server);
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
