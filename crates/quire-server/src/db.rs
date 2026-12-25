//! Database pool, migrations and small shared helpers.

use std::time::Duration;

use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::Millis;

pub async fn connect(url: &str) -> Result<PgPool, sqlx::Error> {
    PgPoolOptions::new()
        .max_connections(16)
        .acquire_timeout(Duration::from_secs(10))
        .connect(url)
        .await
}

pub async fn migrate(db: &PgPool) -> Result<(), sqlx::migrate::MigrateError> {
    sqlx::migrate!("./migrations").run(db).await
}

/// Unix milliseconds of a database time.
pub fn ms(t: OffsetDateTime) -> Millis {
    (t.unix_timestamp_nanos() / 1_000_000) as Millis
}

/// Writes one `audit_log` row.
pub async fn audit(
    db: impl sqlx::PgExecutor<'_>,
    user: Option<Uuid>,
    project: Option<Uuid>,
    action: &str,
    detail: serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO audit_log (user_id, project_id, action, detail) VALUES ($1, $2, $3, $4)",
    )
    .bind(user)
    .bind(project)
    .bind(action)
    .bind(sqlx::types::Json(detail))
    .execute(db)
    .await?;
    Ok(())
}

/// True for a unique-constraint violation (Postgres `23505`).
pub fn is_unique_violation(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(d) if d.code().as_deref() == Some("23505"))
}
