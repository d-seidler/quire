//! Sign-in, sign-out, registration and the own account (`/auth/*`).

pub mod idp;
pub mod limits;
pub mod password;
pub mod session;

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use rand::TryRng;
use sha2::{Digest, Sha256};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api;
use crate::app::{JsonBody, PathParam};
use crate::config::Registration;
use crate::db::{self, ms};
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::state::AppState;
use crate::users::{self, UserRow};
use limits::ClientIp;
use session::{CurrentUser, SessionUser};

/// Random bytes from the OS.
pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    rand::rngs::SysRng
        .try_fill_bytes(&mut buf)
        .expect("OS random source");
    buf
}

/// 32 random bytes, base64url without padding (sessions, invites, access tokens).
pub fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(random_bytes::<32>())
}

/// sha256 hex: what the database stores instead of a token.
pub fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/auth/login", post(login))
        .route("/auth/token-login", post(token_login))
        .route("/auth/logout", post(logout))
        .route("/auth/me", get(me).patch(update_me))
        .route("/auth/password", post(change_password))
        .route("/auth/account-invites/{token}", get(account_invite))
        .route("/auth/register", post(register))
}

fn user_agent(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
}

/// Creates a session and answers with the cookie and [`api::AuthState`].
async fn sign_in(st: &AppState, user: &UserRow, headers: &HeaderMap) -> ApiResult<Response> {
    let (value, csrf) = session::create(&st.db, user.id, user_agent(headers)).await?;
    let body = api::AuthState {
        user: user.to_api(),
        csrf,
    };
    Ok((
        [(header::SET_COOKIE, session::cookie(&st.config, &value))],
        Json(body),
    )
        .into_response())
}

async fn login(
    State(st): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    JsonBody(req): JsonBody<api::LoginRequest>,
) -> ApiResult<Response> {
    let email = req.email.trim().to_lowercase();
    limits::check(&st.db, &email, ip.as_deref()).await?;
    let user = users::find_by_email(&st.db, &email).await?;
    let ok = password::verify(
        &req.password,
        user.as_ref().and_then(|u| u.password_hash.clone()),
    )
    .await?;
    let user = match user {
        Some(u) if ok => u,
        _ => {
            limits::record_failure(&st.db, &email, ip.as_deref()).await?;
            return Err(ApiError::new(
                ErrorCode::BadCredentials,
                "wrong email or password",
            ));
        }
    };
    if user.disabled {
        return Err(ApiError::new(ErrorCode::Disabled, "account disabled"));
    }
    sign_in(&st, &user, &headers).await
}

/// `POST /auth/token-login` for the desktop app: email and password in, a new access token out
/// (no session, no cookie). Same limits and checks as [`login`].
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenLogin {
    email: String,
    password: String,
    /// Token name, e.g. "Desktop – <host>".
    name: String,
    #[serde(default = "token_login_days")]
    expires_in_days: i32,
}

const fn token_login_days() -> i32 {
    365
}

async fn token_login(
    State(st): State<AppState>,
    ClientIp(ip): ClientIp,
    JsonBody(req): JsonBody<TokenLogin>,
) -> ApiResult<Response> {
    let name = users::check_name(&req.name)?;
    let days = users::token_days(req.expires_in_days)?;
    let email = req.email.trim().to_lowercase();
    limits::check(&st.db, &email, ip.as_deref()).await?;
    let user = users::find_by_email(&st.db, &email).await?;
    let ok = password::verify(
        &req.password,
        user.as_ref().and_then(|u| u.password_hash.clone()),
    )
    .await?;
    let user = match user {
        Some(u) if ok => u,
        _ => {
            limits::record_failure(&st.db, &email, ip.as_deref()).await?;
            return Err(ApiError::new(
                ErrorCode::BadCredentials,
                "wrong email or password",
            ));
        }
    };
    if user.disabled {
        return Err(ApiError::new(ErrorCode::Disabled, "account disabled"));
    }
    let created = users::mint_token(&st.db, &user, &name, days).await?;
    Ok(Json(created).into_response())
}

async fn logout(State(st): State<AppState>, SessionUser(me): SessionUser) -> ApiResult<Response> {
    if let Some(s) = &me.session {
        sqlx::query("DELETE FROM sessions WHERE id_hash = $1")
            .bind(&s.id_hash)
            .execute(&st.db)
            .await?;
    }
    Ok((
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, session::clear_cookie(&st.config))],
    )
        .into_response())
}

async fn me(me: CurrentUser) -> Json<api::AuthState> {
    let csrf = me.session.map(|s| s.csrf).unwrap_or_default();
    Json(api::AuthState {
        user: me.user.to_api(),
        csrf,
    })
}

async fn update_me(
    State(st): State<AppState>,
    me: CurrentUser,
    JsonBody(req): JsonBody<api::UpdateMe>,
) -> ApiResult<Json<api::User>> {
    let name = req.name.as_deref().map(users::check_name).transpose()?;
    let color = req.color.as_deref().map(users::check_color).transpose()?;
    let locale = req.locale.map(users::locale_str);
    let user: UserRow = sqlx::query_as(
        "UPDATE users SET name = coalesce($2, name), color = coalesce($3, color), locale = coalesce($4, locale)
         WHERE id = $1 RETURNING *",
    )
    .bind(me.user.id)
    .bind(name)
    .bind(color)
    .bind(locale)
    .fetch_one(&st.db)
    .await?;
    Ok(Json(user.to_api()))
}

async fn change_password(
    State(st): State<AppState>,
    ClientIp(ip): ClientIp,
    SessionUser(me): SessionUser,
    JsonBody(req): JsonBody<api::ChangePassword>,
) -> ApiResult<StatusCode> {
    password::check_new(&req.new)?;
    // Guessing the current password counts like failed logins (a stolen session must not be
    // able to try passwords without limit).
    let email = me.user.email.trim().to_lowercase();
    limits::check(&st.db, &email, ip.as_deref()).await?;
    if !password::verify(&req.current, me.user.password_hash.clone()).await? {
        limits::record_failure(&st.db, &email, ip.as_deref()).await?;
        return Err(ApiError::new(
            ErrorCode::BadCredentials,
            "wrong current password",
        ));
    }
    let hash = password::hash(&req.new).await?;
    let current = me
        .session
        .as_ref()
        .map(|s| s.id_hash.clone())
        .unwrap_or_default();
    let mut tx = st.db.begin().await?;
    sqlx::query("UPDATE users SET password_hash = $2 WHERE id = $1")
        .bind(me.user.id)
        .bind(hash)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM sessions WHERE user_id = $1 AND id_hash <> $2")
        .bind(me.user.id)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    users::revoke_tokens(&mut tx, me.user.id).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow)]
struct OpenInvite {
    id: Uuid,
    email: Option<String>,
    make_admin: bool,
    expires_at: OffsetDateTime,
}

async fn account_invite(
    State(st): State<AppState>,
    PathParam(token): PathParam<String>,
) -> ApiResult<Json<api::AccountInviteInfo>> {
    let invite: OpenInvite = sqlx::query_as(
        "SELECT id, email, make_admin, expires_at FROM account_invites
         WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()",
    )
    .bind(hash_token(&token))
    .fetch_optional(&st.db)
    .await?
    .ok_or_else(ApiError::not_found)?;
    Ok(Json(api::AccountInviteInfo {
        email: invite.email,
        expires_at: ms(invite.expires_at),
    }))
}

async fn register(
    State(st): State<AppState>,
    ClientIp(ip): ClientIp,
    headers: HeaderMap,
    body: ApiResult<JsonBody<api::RegisterRequest>>,
) -> ApiResult<Response> {
    limits::register(&st.db, ip).await?;
    let JsonBody(req) = body?;
    let email = users::check_email(&req.email)?;
    let name = users::check_name(&req.name)?;
    password::check_new(&req.password)?;
    let open = st.config.registration == Registration::Open;
    let closed = || {
        ApiError::new(
            ErrorCode::RegistrationClosed,
            "registration needs a valid invite",
        )
    };

    let mut tx = st.db.begin().await?;
    let invite: Option<OpenInvite> = match req.invite_token.as_deref().filter(|t| !t.is_empty()) {
        Some(token) => {
            sqlx::query_as(
                "SELECT id, email, make_admin, expires_at FROM account_invites
                 WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() FOR UPDATE",
            )
            .bind(hash_token(token))
            .fetch_optional(&mut *tx)
            .await?
        }
        None => None,
    };
    if invite.is_none() && !open {
        return Err(closed());
    }
    if let Some(fixed) = invite.as_ref().and_then(|i| i.email.as_deref())
        && fixed.trim().to_lowercase() != email.to_lowercase()
    {
        return Err(ApiError::new(
            ErrorCode::RegistrationClosed,
            "the invite is for another email address",
        ));
    }
    let bound = invite.as_ref().is_some_and(|i| i.email.is_some());
    let duplicate = || {
        if bound {
            ApiError::new(ErrorCode::Conflict, "an account with this email exists")
        } else {
            ApiError::invalid("email: not a valid address")
        }
    };
    if users::find_by_email(&mut *tx, &email).await?.is_some() {
        return Err(duplicate());
    }
    let hash = password::hash(&req.password).await?;
    let make_admin = invite.as_ref().is_some_and(|i| i.make_admin);
    let user = users::insert(&mut tx, &email, &name, &hash, make_admin)
        .await
        .map_err(|error| {
            if error.code == ErrorCode::Conflict {
                duplicate()
            } else {
                error
            }
        })?;
    if let Some(invite) = &invite {
        sqlx::query("UPDATE account_invites SET used_at = now(), used_by = $2 WHERE id = $1")
            .bind(invite.id)
            .bind(user.id)
            .execute(&mut *tx)
            .await?;
    }
    db::audit(
        &mut *tx,
        Some(user.id),
        None,
        "account.created",
        serde_json::json!({ "email": email, "admin": make_admin, "invite": invite.as_ref().map(|i| i.id) }),
    )
    .await?;
    tx.commit().await?;
    sign_in(&st, &user, &headers).await
}
