//! Project invites: owners create links, signed-in users accept them.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::{self, Role};
use crate::app::{JsonBody, PathParam};
use crate::auth::session::CurrentUser;
use crate::auth::{hash_token, random_token};
use crate::db::{self, ms};
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::projects;
use crate::state::AppState;
use crate::users::RefRow;

pub const DEFAULT_DAYS: u32 = 14;
pub const MAX_DAYS: u32 = 365;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects/{id}/invites", get(list).post(create))
        .route("/projects/{id}/invites/{invite_id}", delete(revoke))
        .route("/invites/{token}", get(info))
        .route("/invites/{token}/accept", post(accept))
}

/// Days of validity: default 14, 1..=365.
pub fn check_days(days: Option<u32>) -> ApiResult<i32> {
    let days = days.unwrap_or(DEFAULT_DAYS);
    if days == 0 || days > MAX_DAYS {
        return Err(ApiError::invalid(format!("expiresInDays: 1 to {MAX_DAYS}")));
    }
    Ok(days as i32)
}

/// Trimmed optional email (empty means none).
pub fn check_optional_email(email: Option<&str>) -> ApiResult<Option<String>> {
    match email.map(str::trim).filter(|e| !e.is_empty()) {
        Some(e) => crate::users::check_email(e).map(Some),
        None => Ok(None),
    }
}

#[derive(sqlx::FromRow)]
struct InviteRow {
    id: Uuid,
    role: Role,
    email: Option<String>,
    created_at: OffsetDateTime,
    expires_at: OffsetDateTime,
    max_uses: Option<i32>,
    uses: i32,
}

impl InviteRow {
    fn to_api(&self, link: Option<String>) -> api::ProjectInvite {
        api::ProjectInvite {
            id: self.id,
            role: self.role,
            email: self.email.clone(),
            link,
            created_at: ms(self.created_at),
            expires_at: ms(self.expires_at),
            max_uses: self.max_uses,
            uses: self.uses,
        }
    }
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<Json<Vec<api::ProjectInvite>>> {
    projects::require(&st.db, id, me.user.id, Role::Owner).await?;
    let rows: Vec<InviteRow> = sqlx::query_as(
        "SELECT id, role, email, created_at, expires_at, max_uses, uses FROM project_invites
         WHERE project_id = $1 ORDER BY created_at DESC",
    )
    .bind(id)
    .fetch_all(&st.db)
    .await?;
    Ok(Json(rows.iter().map(|r| r.to_api(None)).collect()))
}

async fn create(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(req): JsonBody<api::CreateProjectInvite>,
) -> ApiResult<Json<api::ProjectInvite>> {
    projects::require(&st.db, id, me.user.id, Role::Owner).await?;
    if req.role == Role::Owner {
        return Err(ApiError::invalid("role: an invite cannot make an owner"));
    }
    if req.max_uses.is_some_and(|n| n < 1) {
        return Err(ApiError::invalid("maxUses: at least 1"));
    }
    let days = check_days(req.expires_in_days)?;
    let email = check_optional_email(req.email.as_deref())?;
    let token = random_token();
    let row: InviteRow = sqlx::query_as(
        "INSERT INTO project_invites (id, project_id, token_hash, role, email, created_by, expires_at, max_uses)
         VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7), $8)
         RETURNING id, role, email, created_at, expires_at, max_uses, uses",
    )
    .bind(Uuid::new_v4())
    .bind(id)
    .bind(hash_token(&token))
    .bind(req.role)
    .bind(&email)
    .bind(me.user.id)
    .bind(days)
    .bind(req.max_uses)
    .fetch_one(&st.db)
    .await?;
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "invite.created",
        serde_json::json!({ "invite": row.id, "role": row.role, "email": email }),
    )
    .await?;
    let link = format!("{}/invite/{token}", st.config.public_url);
    Ok(Json(row.to_api(Some(link))))
}

async fn revoke(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam((id, invite)): PathParam<(Uuid, Uuid)>,
) -> ApiResult<StatusCode> {
    projects::require(&st.db, id, me.user.id, Role::Owner).await?;
    let done = sqlx::query("DELETE FROM project_invites WHERE id = $1 AND project_id = $2")
        .bind(invite)
        .bind(id)
        .execute(&st.db)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "invite.revoked",
        serde_json::json!({ "invite": invite }),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(sqlx::FromRow)]
struct TokenRow {
    id: Uuid,
    project_id: Uuid,
    project_name: String,
    role: Role,
    email: Option<String>,
    max_uses: Option<i32>,
    uses: i32,
    expired: bool,
    created_by: Option<Uuid>,
}

/// The invite behind a token, with checks: 404 unknown, 410 expired or used up, 403 when it is
/// meant for another address.
async fn usable(
    db: &mut sqlx::PgConnection,
    token: &str,
    me: &CurrentUser,
    lock: bool,
) -> ApiResult<TokenRow> {
    let sql = if lock {
        "SELECT i.id, i.project_id, p.name AS project_name, i.role, i.email, i.max_uses, i.uses,
                i.expires_at <= now() AS expired, i.created_by
         FROM project_invites i JOIN projects p ON p.id = i.project_id
         WHERE i.token_hash = $1 AND p.deleted_at IS NULL FOR UPDATE OF i"
    } else {
        "SELECT i.id, i.project_id, p.name AS project_name, i.role, i.email, i.max_uses, i.uses,
                i.expires_at <= now() AS expired, i.created_by
         FROM project_invites i JOIN projects p ON p.id = i.project_id
         WHERE i.token_hash = $1 AND p.deleted_at IS NULL"
    };
    let row: TokenRow = sqlx::query_as(sql)
        .bind(hash_token(token))
        .fetch_optional(&mut *db)
        .await?
        .ok_or_else(ApiError::not_found)?;
    if row.expired || row.max_uses.is_some_and(|max| row.uses >= max) {
        return Err(ApiError::new(
            ErrorCode::Expired,
            "the invite has expired or is used up",
        ));
    }
    if let Some(email) = &row.email
        && email.to_lowercase() != me.user.email.to_lowercase()
    {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "the invite is for another email address",
        ));
    }
    Ok(row)
}

async fn info(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(token): PathParam<String>,
) -> ApiResult<Json<api::ProjectInviteInfo>> {
    let mut conn = st.db.acquire().await?;
    let row = usable(&mut conn, &token, &me, false).await?;
    let invited_by: Option<RefRow> = match row.created_by {
        Some(user) => {
            sqlx::query_as("SELECT id, name, email, color FROM users WHERE id = $1")
                .bind(user)
                .fetch_optional(&mut *conn)
                .await?
        }
        None => None,
    };
    Ok(Json(api::ProjectInviteInfo {
        project_name: row.project_name,
        role: row.role,
        invited_by: invited_by.map(Into::into),
    }))
}

async fn accept(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(token): PathParam<String>,
) -> ApiResult<Json<api::ProjectSummary>> {
    let mut tx = st.db.begin().await?;
    let row = usable(&mut tx, &token, &me, true).await?;
    let current: Option<Role> = sqlx::query_scalar(
        "SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2 FOR UPDATE",
    )
    .bind(row.project_id)
    .bind(me.user.id)
    .fetch_optional(&mut *tx)
    .await?;
    let shared = current.is_none_or(|old| old < row.role);
    match current {
        None => {
            sqlx::query(
                "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3)",
            )
            .bind(row.project_id)
            .bind(me.user.id)
            .bind(row.role)
            .execute(&mut *tx)
            .await?;
            db::audit(
                &mut *tx,
                Some(me.user.id),
                Some(row.project_id),
                "member.added",
                serde_json::json!({ "user": me.user.id, "role": row.role, "invite": row.id }),
            )
            .await?;
        }
        Some(old) if old < row.role => {
            sqlx::query(
                "UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2",
            )
            .bind(row.project_id)
            .bind(me.user.id)
            .bind(row.role)
            .execute(&mut *tx)
            .await?;
            db::audit(
                &mut *tx,
                Some(me.user.id),
                Some(row.project_id),
                "member.role_changed",
                serde_json::json!({ "user": me.user.id, "from": old, "to": row.role, "invite": row.id }),
            )
            .await?;
        }
        Some(_) => {}
    }
    sqlx::query("UPDATE project_invites SET uses = uses + 1 WHERE id = $1")
        .bind(row.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if shared {
        if let Ok(project) = projects::full(&st, row.project_id, me.user.id).await {
            st.events
                .to_project(row.project_id, crate::events::Event::Project(project));
        }
        crate::notify::shared(&st, me.user.id, row.project_id, row.created_by, row.role).await;
    }
    Ok(Json(
        projects::summary(&st.db, row.project_id, me.user.id).await?,
    ))
}
