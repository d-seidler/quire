//! `quire-server`: the hosted Quire.
//!
//! CONTRACT (subcommands, wave 1 implements them):
//! - `quire-server serve [--config <file>] [--bind <addr>] [--public-url <url>]`: runs migrations,
//!   then serves until Ctrl+C/SIGTERM (flushes rooms before exiting).
//! - `quire-server migrate [--config <file>]`: only runs the migrations.
//! - `quire-server create-admin --email <e> --name <n> [--config <file>]`: prints a one-time
//!   account link (`<public_url>/invite/account/<token>`, 24 h) that creates an admin account.
//! - `quire-server import <folder> --owner <email> [--name <name>] [--main <path>] [--dry-run] [--config <file>]`.

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use clap::{Parser, Subcommand};
use quire_server::storage::DiskBlobStore;
use quire_server::{AppState, Config, app, db};
use tracing_subscriber::EnvFilter;

#[derive(Parser)]
#[command(name = "quire-server", version, about = "The hosted Quire")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Runs migrations, then serves the API and the web app.
    Serve {
        #[arg(long)]
        config: Option<PathBuf>,
        #[arg(long)]
        bind: Option<SocketAddr>,
        #[arg(long)]
        public_url: Option<String>,
    },
    /// Only runs the database migrations.
    Migrate {
        #[arg(long)]
        config: Option<PathBuf>,
    },
    /// Prints a one-time link (24 h) that creates an admin account.
    CreateAdmin {
        #[arg(long)]
        email: String,
        #[arg(long)]
        name: String,
        #[arg(long)]
        config: Option<PathBuf>,
    },
    /// Imports an existing Quire project folder.
    Import {
        folder: PathBuf,
        #[arg(long)]
        owner: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        main: Option<String>,
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        config: Option<PathBuf>,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();
    match run(Cli::parse().command).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("quire-server: {e}");
            ExitCode::FAILURE
        }
    }
}

async fn run(command: Command) -> Result<(), String> {
    match command {
        Command::Serve {
            config,
            bind,
            public_url,
        } => {
            let mut config = Config::load(config.as_deref())?;
            if let Some(bind) = bind {
                config.bind = bind;
            }
            if let Some(url) = public_url {
                config.public_url = url;
            }
            config.normalize();
            serve(config).await
        }
        Command::Migrate { config } => {
            let config = Config::load(config.as_deref())?;
            let pool = connect(&config).await?;
            tracing::info!("migrations applied");
            pool.close().await;
            Ok(())
        }
        Command::CreateAdmin {
            email,
            name,
            config,
        } => {
            let config = Config::load(config.as_deref())?;
            let email = quire_server::users::check_email(&email).map_err(|e| e.message)?;
            quire_server::users::check_name(&name).map_err(|e| e.message)?;
            let pool = connect(&config).await?;
            let invite = quire_server::admin::create_account_invite(
                &pool,
                &config,
                Some(email),
                true,
                24,
                None,
            )
            .await
            .map_err(|e| e.message)?;
            pool.close().await;
            eprintln!("Admin invite for {name} (valid 24 h, one use):");
            // The registration form takes the name from `?name=` (the invite itself keeps no name).
            let name: String = name
                .bytes()
                .map(|b| match b.is_ascii_alphanumeric() {
                    true => (b as char).to_string(),
                    false => format!("%{b:02X}"),
                })
                .collect();
            println!("{}?name={name}", invite.link.unwrap_or_default());
            Ok(())
        }
        Command::Import {
            folder,
            owner,
            name,
            main,
            dry_run,
            config,
        } => {
            let config = Config::load(config.as_deref())?;
            let owner = quire_server::users::check_email(&owner).map_err(|e| e.message)?;
            let limits = config.limits.clone();
            let plan = tokio::task::spawn_blocking(move || {
                quire_server::import::Plan::scan(&folder, name.as_deref(), main.as_deref(), &limits)
            })
            .await
            .map_err(|e| e.to_string())??;
            if dry_run {
                print!("{}", plan.report(&owner));
            } else {
                let pool = db::connect(&config.database_url)
                    .await
                    .map_err(|e| format!("database: {e}"))?;
                let blobs = Arc::new(DiskBlobStore::new(&config.data_dir));
                let (id, summary) = plan.execute(&pool, blobs, &owner, &config.limits).await?;
                println!("{summary}Project ID: {id}");
            }
            Ok(())
        }
    }
}

/// Connects and runs the migrations.
async fn connect(config: &Config) -> Result<sqlx::PgPool, String> {
    let pool = db::connect(&config.database_url)
        .await
        .map_err(|e| format!("database: {e}"))?;
    db::migrate(&pool)
        .await
        .map_err(|e| format!("migrations: {e}"))?;
    Ok(pool)
}

async fn serve(config: Config) -> Result<(), String> {
    let pool = connect(&config).await?;
    std::fs::create_dir_all(&config.data_dir)
        .map_err(|e| format!("{}: {e}", config.data_dir.display()))?;
    if !config.web_dir.is_dir() {
        tracing::warn!(
            "web app folder {} missing: only the API is served",
            config.web_dir.display()
        );
    }
    let listener = tokio::net::TcpListener::bind(config.bind)
        .await
        .map_err(|e| format!("{}: {e}", config.bind))?;
    tracing::info!("listening on {} ({})", config.bind, config.public_url);
    let config = Arc::new(config);
    let blobs: Arc<dyn quire_server::storage::BlobStore> =
        Arc::new(DiskBlobStore::new(&config.data_dir));
    let events = Arc::new(quire_server::events::EventHub::new());
    let indexer = quire_server::review_index::ReviewIndexer::new(pool.clone(), events.clone());
    let rooms = Arc::new(quire_server::rooms::Rooms::new(
        config.clone(),
        blobs.clone(),
        Some(indexer),
    ));
    let state = AppState {
        db: pool.clone(),
        blobs,
        config,
        rooms: rooms.clone(),
        events,
        metrics: Arc::new(quire_server::metrics::Metrics::new()),
    };
    axum::serve(
        listener,
        app::router(state).into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await
    .map_err(|e| e.to_string())?;
    rooms.flush_all().await;
    pool.close().await;
    tracing::info!("stopped");
    Ok(())
}

async fn shutdown() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = term => {}
    }
}
