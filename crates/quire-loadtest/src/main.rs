//! `quire-loadtest`: talks to a running `quire-server` like many browsers at once.
//!
//! - `quire-loadtest setup --admin-email <e> --admin-password <p> [--admin-invite <link>]
//!   --users N --projects P --out accounts.json`: accounts and projects (idempotent).
//! - `quire-loadtest run --accounts accounts.json --clients C --duration D`: simulated
//!   editing, commenting and chat; prints latency percentiles and a JSON summary
//!   (`SUMMARY_JSON {...}`), samples the server's `/api/v1/metrics` while it runs.

mod api;
mod run;
mod setup;
mod stats;

use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "quire-loadtest", about = "Load test for quire-server")]
struct Cli {
    /// Server origin.
    #[arg(
        long,
        env = "QUIRE_LOADTEST_URL",
        default_value = "http://127.0.0.1:39500"
    )]
    url: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Creates accounts and projects with members (idempotent) and writes them to a JSON file.
    Setup {
        #[arg(long)]
        admin_email: String,
        #[arg(long)]
        admin_password: String,
        /// One-time link of `quire-server create-admin`: registers the admin first.
        #[arg(long)]
        admin_invite: Option<String>,
        #[arg(long, default_value_t = 200)]
        users: usize,
        #[arg(long, default_value_t = 20)]
        projects: usize,
        #[arg(long, default_value = "loadtest-accounts.json")]
        out: PathBuf,
    },
    /// Runs the simulated clients and prints the summary.
    Run {
        #[arg(long, default_value = "loadtest-accounts.json")]
        accounts: PathBuf,
        #[arg(long, default_value_t = 200)]
        clients: usize,
        /// Seconds of typing (after the ramp-up).
        #[arg(long, default_value_t = 60)]
        duration: u64,
        /// Milliseconds between two edits of one client.
        #[arg(long, default_value_t = 2000)]
        edit_interval_ms: u64,
        /// Every Kth client writes comments (0: nobody).
        #[arg(long, default_value_t = 10)]
        comment_every: usize,
        /// Seconds between two comments of a commenting client.
        #[arg(long, default_value_t = 15)]
        comment_interval: u64,
        /// Seconds between two chat messages of one client.
        #[arg(long, default_value_t = 30)]
        chat_interval: u64,
        /// Seconds over which the clients start.
        #[arg(long, default_value_t = 10)]
        ramp: u64,
        /// Seconds the clients keep listening after the typing stopped.
        #[arg(long, default_value_t = 3)]
        grace: u64,
        /// Seconds between two scrapes of `/api/v1/metrics`.
        #[arg(long, default_value_t = 2)]
        sample_interval: u64,
        /// Also write the JSON summary to this file.
        #[arg(long)]
        summary: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    let cli = Cli::parse();
    let result = match cli.command {
        Command::Setup {
            admin_email,
            admin_password,
            admin_invite,
            users,
            projects,
            out,
        } => {
            setup::setup(setup::SetupArgs {
                origin: &cli.url,
                admin_email: &admin_email,
                admin_password: &admin_password,
                admin_invite: admin_invite.as_deref(),
                users,
                projects: projects.max(1),
                out: &out,
            })
            .await
        }
        Command::Run {
            accounts,
            clients,
            duration,
            edit_interval_ms,
            comment_every,
            comment_interval,
            chat_interval,
            ramp,
            grace,
            sample_interval,
            summary,
        } => {
            run::run(run::RunArgs {
                origin: cli.url,
                accounts,
                clients,
                duration: Duration::from_secs(duration),
                edit_interval: Duration::from_millis(edit_interval_ms.max(10)),
                comment_every,
                comment_interval: Duration::from_secs(comment_interval.max(1)),
                chat_interval: Duration::from_secs(chat_interval.max(1)),
                ramp: Duration::from_secs(ramp),
                grace: Duration::from_secs(grace),
                sample_interval: Duration::from_secs(sample_interval.max(1)),
                summary_out: summary,
            })
            .await
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("quire-loadtest: {e}");
            ExitCode::FAILURE
        }
    }
}
