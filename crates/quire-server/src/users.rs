//! Accounts: the `users` row, validation, colours and personal access tokens.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{delete, get};
use axum::{Json, Router};
use sqlx::PgExecutor;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::{self, Locale};
use crate::app::{JsonBody, PathParam};
use crate::auth::session::{SessionUser, TOKEN_PREFIX};
use crate::auth::{hash_token, random_token};
use crate::db::ms;
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

/// Readable colours for cursors and review, picked by user count.
pub const PALETTE: [&str; 12] = [
    "#1f77b4", "#d62728", "#2ca02c", "#9467bd", "#ff7f0e", "#17becf", "#8c564b", "#e377c2",
    "#bcbd22", "#3949ab", "#00897b", "#c2185b",
];

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct UserRow {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub color: String,
    pub password_hash: Option<String>,
    pub is_admin: bool,
    pub locale: String,
    pub disabled: bool,
    pub created_at: OffsetDateTime,
}

impl UserRow {
    pub fn to_api(&self) -> api::User {
        api::User {
            id: self.id,
            email: self.email.clone(),
            name: self.name.clone(),
            color: self.color.clone(),
            is_admin: self.is_admin,
            locale: parse_locale(&self.locale),
        }
    }
}

/// `UserRef` columns as selected by the other modules.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RefRow {
    pub id: Uuid,
    pub name: String,
    pub email: String,
    pub color: String,
}

impl From<RefRow> for api::UserRef {
    fn from(r: RefRow) -> Self {
        Self {
            id: r.id,
            name: r.name,
            email: r.email,
            color: r.color,
        }
    }
}

pub fn parse_locale(s: &str) -> Locale {
    if s == "en" { Locale::En } else { Locale::De }
}

pub fn locale_str(l: Locale) -> &'static str {
    match l {
        Locale::De => "de",
        Locale::En => "en",
    }
}

/// Trimmed email; 400 without `@` or when too long.
pub fn check_email(email: &str) -> ApiResult<String> {
    let email = email.trim();
    if !email.contains('@') || email.len() > 254 || email.starts_with('@') || email.ends_with('@') {
        return Err(ApiError::invalid("email: not a valid address"));
    }
    Ok(email.to_owned())
}

/// Trimmed name of 1..=100 characters.
pub fn check_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    let n = name.chars().count();
    if n == 0 || n > 100 {
        return Err(ApiError::invalid("name: 1 to 100 characters"));
    }
    Ok(name.to_owned())
}

/// `#rrggbb`.
pub fn check_color(color: &str) -> ApiResult<String> {
    let ok = color.len() == 7
        && color.starts_with('#')
        && color[1..].chars().all(|c| c.is_ascii_hexdigit());
    if !ok {
        return Err(ApiError::invalid("color: expected #rrggbb"));
    }
    Ok(color.to_ascii_lowercase())
}

pub async fn find_by_email(db: impl PgExecutor<'_>, email: &str) -> ApiResult<Option<UserRow>> {
    Ok(
        sqlx::query_as("SELECT * FROM users WHERE lower(email) = lower($1)")
            .bind(email.trim())
            .fetch_optional(db)
            .await?,
    )
}

/// Inserts an account (email and name already checked). 409 if the email is taken.
pub async fn insert(
    conn: &mut sqlx::PgConnection,
    email: &str,
    name: &str,
    password_hash: &str,
    is_admin: bool,
) -> ApiResult<UserRow> {
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM users")
        .fetch_one(&mut *conn)
        .await?;
    let color = PALETTE[count as usize % PALETTE.len()];
    sqlx::query_as(
        "INSERT INTO users (id, email, name, color, password_hash, is_admin)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
    )
    .bind(Uuid::new_v4())
    .bind(email)
    .bind(name)
    .bind(color)
    .bind(password_hash)
    .bind(is_admin)
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| {
        if crate::db::is_unique_violation(&e) {
            ApiError::new(
                crate::ErrorCode::Conflict,
                "an account with this email exists",
            )
        } else {
            e.into()
        }
    })
}

// ---- access tokens -------------------------------------------------------------------------

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/auth/tokens", get(list_tokens).post(create_token))
        .route("/auth/tokens/{id}", delete(delete_token))
}

#[derive(sqlx::FromRow)]
struct TokenRow {
    id: Uuid,
    name: String,
    created_at: OffsetDateTime,
    expires_at: OffsetDateTime,
    last_used: Option<OffsetDateTime>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AccessToken {
    #[serde(flatten)]
    info: api::AccessToken,
    expires_at: api::Millis,
}

impl From<TokenRow> for AccessToken {
    fn from(r: TokenRow) -> Self {
        Self {
            info: api::AccessToken {
                id: r.id,
                name: r.name,
                created_at: ms(r.created_at),
                last_used: r.last_used.map(ms),
            },
            expires_at: ms(r.expires_at),
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateToken {
    name: String,
    #[serde(default = "default_token_days")]
    expires_in_days: i32,
}

const fn default_token_days() -> i32 {
    90
}

pub(crate) fn token_days(days: i32) -> ApiResult<i32> {
    match days {
        30 | 90 | 365 => Ok(days),
        _ => Err(ApiError::invalid("expiresInDays: expected 30, 90 or 365")),
    }
}

#[derive(serde::Serialize)]
pub(crate) struct CreatedToken {
    #[serde(flatten)]
    info: AccessToken,
    token: String,
}

async fn list_tokens(
    State(st): State<AppState>,
    SessionUser(me): SessionUser,
) -> ApiResult<Json<Vec<AccessToken>>> {
    let rows: Vec<TokenRow> = sqlx::query_as(
        "SELECT id, name, created_at, expires_at, last_used FROM access_tokens WHERE user_id = $1 ORDER BY created_at DESC",
    )
    .bind(me.user.id)
    .fetch_all(&st.db)
    .await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn create_token(
    State(st): State<AppState>,
    SessionUser(me): SessionUser,
    JsonBody(req): JsonBody<CreateToken>,
) -> ApiResult<Json<CreatedToken>> {
    let name = check_name(&req.name)?;
    let days = token_days(req.expires_in_days)?;
    mint_token(&st.db, &me.user, &name, days).await.map(Json)
}

/// Creates an access token for `user` (`days` must have passed [`token_days`]).
pub(crate) async fn mint_token(
    db: &sqlx::PgPool,
    user: &UserRow,
    name: &str,
    days: i32,
) -> ApiResult<CreatedToken> {
    let token = format!("{TOKEN_PREFIX}{}", random_token());
    // Lock the user row against password changes and admin updates. A request
    // authenticated before revocation must not mint a token after it.
    let row: Option<TokenRow> = sqlx::query_as(
        "INSERT INTO access_tokens (id, user_id, name, token_hash, expires_at)
         SELECT $1, id, $3, $4, now() + make_interval(days => $5)
         FROM users WHERE id = $2 AND NOT disabled AND is_admin = $6
           AND password_hash IS NOT DISTINCT FROM $7 FOR UPDATE
         RETURNING id, name, created_at, expires_at, last_used",
    )
    .bind(Uuid::new_v4())
    .bind(user.id)
    .bind(name)
    .bind(hash_token(&token))
    .bind(days)
    .bind(user.is_admin)
    .bind(&user.password_hash)
    .fetch_optional(db)
    .await?;
    let row =
        row.ok_or_else(|| ApiError::new(crate::ErrorCode::Unauthenticated, "not signed in"))?;
    Ok(CreatedToken {
        info: row.into(),
        token,
    })
}

pub(crate) async fn revoke_tokens(conn: &mut sqlx::PgConnection, id: Uuid) -> ApiResult<()> {
    sqlx::query("DELETE FROM access_tokens WHERE user_id = $1")
        .bind(id)
        .execute(conn)
        .await?;
    Ok(())
}

async fn delete_token(
    State(st): State<AppState>,
    SessionUser(me): SessionUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<StatusCode> {
    let done = sqlx::query("DELETE FROM access_tokens WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(me.user.id)
        .execute(&st.db)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_expiry_choices() {
        let default: CreateToken = serde_json::from_str(r#"{"name":"Desktop"}"#).unwrap();
        assert_eq!(token_days(default.expires_in_days).unwrap(), 90);
        for days in [30, 90, 365] {
            let request: CreateToken = serde_json::from_value(
                serde_json::json!({"name": "Desktop", "expiresInDays": days}),
            )
            .unwrap();
            assert_eq!(token_days(request.expires_in_days).unwrap(), days);
        }
        assert!(token_days(31).is_err());
        for invalid in [
            serde_json::Value::Null,
            serde_json::json!("90"),
            serde_json::json!(30.5),
        ] {
            assert!(
                serde_json::from_value::<CreateToken>(
                    serde_json::json!({"name": "Desktop", "expiresInDays": invalid})
                )
                .is_err()
            );
        }
    }

    #[test]
    fn validation() {
        assert_eq!(check_email("  a@b.de ").unwrap(), "a@b.de");
        assert!(check_email("nope").is_err());
        assert!(check_name("   ").is_err());
        assert!(check_name(&"x".repeat(101)).is_err());
        assert_eq!(check_color("#AABBCC").unwrap(), "#aabbcc");
        assert!(check_color("red").is_err());
    }
}
