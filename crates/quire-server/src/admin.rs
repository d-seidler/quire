//! Admin: user management and account invites (`/admin/*`).

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{delete, get, patch};
use axum::{Json, Router};
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api;
use crate::app::{JsonBody, PathParam};
use crate::auth::session::AdminUser;
use crate::auth::{hash_token, random_token};
use crate::config::Config;
use crate::db::{self, ms};
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::invites::{check_days, check_optional_email};
use crate::state::AppState;
use crate::users::{self, UserRow};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/admin/users", get(list_users))
        .route("/admin/users/{id}", patch(update_user))
        .route(
            "/admin/account-invites",
            get(list_invites).post(create_invite),
        )
        .route("/admin/account-invites/{id}", delete(revoke_invite))
}

#[derive(sqlx::FromRow)]
struct AdminRow {
    #[sqlx(flatten)]
    user: UserRow,
    project_count: i64,
}

impl From<AdminRow> for api::AdminUser {
    fn from(r: AdminRow) -> Self {
        Self {
            disabled: r.user.disabled,
            created_at: ms(r.user.created_at),
            project_count: r.project_count,
            user: r.user.to_api(),
        }
    }
}

macro_rules! admin_sql {
    ($tail:literal) => {
        concat!(
            "SELECT u.*, (SELECT count(*) FROM projects p WHERE p.owner_id = u.id AND p.deleted_at IS NULL)
                    AS project_count
             FROM users u ",
            $tail
        )
    };
}

async fn list_users(
    State(st): State<AppState>,
    _: AdminUser,
) -> ApiResult<Json<Vec<api::AdminUser>>> {
    let rows: Vec<AdminRow> = sqlx::query_as(admin_sql!("ORDER BY u.created_at, lower(u.email)"))
        .fetch_all(&st.db)
        .await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn update_user(
    State(st): State<AppState>,
    AdminUser(me): AdminUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(req): JsonBody<api::AdminUpdateUser>,
) -> ApiResult<Json<api::AdminUser>> {
    if id == me.user.id && (req.is_admin == Some(false) || req.disabled == Some(true)) {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "an admin cannot disable or demote itself",
        ));
    }
    let name = req.name.as_deref().map(users::check_name).transpose()?;
    let mut tx = st.db.begin().await?;
    let was_admin: bool = sqlx::query_scalar("SELECT is_admin FROM users WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
    let done = sqlx::query(
        "UPDATE users SET name = coalesce($2, name), is_admin = coalesce($3, is_admin),
                          disabled = coalesce($4, disabled)
         WHERE id = $1",
    )
    .bind(id)
    .bind(&name)
    .bind(req.is_admin)
    .bind(req.disabled)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    if req.disabled == Some(true) {
        sqlx::query("DELETE FROM sessions WHERE user_id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    if req.disabled == Some(true) || (was_admin && req.is_admin == Some(false)) {
        users::revoke_tokens(&mut tx, id).await?;
    }
    db::audit(
        &mut *tx,
        Some(me.user.id),
        None,
        "admin.user_updated",
        serde_json::json!({ "user": id, "name": name, "isAdmin": req.is_admin, "disabled": req.disabled }),
    )
    .await?;
    tx.commit().await?;
    if req.disabled == Some(true) {
        // Sessions are gone; also end what is already open (WebSockets, event streams).
        st.rooms.disconnect_user_everywhere(id).await;
        st.events.close_user(id);
    }
    let row: AdminRow = sqlx::query_as(admin_sql!("WHERE u.id = $1"))
        .bind(id)
        .fetch_one(&st.db)
        .await?;
    Ok(Json(row.into()))
}

#[derive(sqlx::FromRow)]
struct InviteRow {
    id: Uuid,
    email: Option<String>,
    make_admin: bool,
    created_at: OffsetDateTime,
    expires_at: OffsetDateTime,
}

impl InviteRow {
    fn to_api(&self, link: Option<String>) -> api::AccountInvite {
        api::AccountInvite {
            id: self.id,
            email: self.email.clone(),
            make_admin: self.make_admin,
            link,
            created_at: ms(self.created_at),
            expires_at: ms(self.expires_at),
        }
    }
}

/// Creates an account invite valid for `hours`; the answer carries the link. Also used by
/// `quire-server create-admin`.
pub async fn create_account_invite(
    db: &PgPool,
    config: &Config,
    email: Option<String>,
    make_admin: bool,
    hours: i32,
    created_by: Option<Uuid>,
) -> ApiResult<api::AccountInvite> {
    let token = random_token();
    let mut tx = db.begin().await?;
    let row: InviteRow = sqlx::query_as(
        "INSERT INTO account_invites (id, token_hash, email, make_admin, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6))
         RETURNING id, email, make_admin, created_at, expires_at",
    )
    .bind(Uuid::new_v4())
    .bind(hash_token(&token))
    .bind(&email)
    .bind(make_admin)
    .bind(created_by)
    .bind(hours)
    .fetch_one(&mut *tx)
    .await?;
    db::audit(
        &mut *tx,
        created_by,
        None,
        "account_invite.created",
        serde_json::json!({ "invite": row.id, "email": email, "makeAdmin": make_admin }),
    )
    .await?;
    tx.commit().await?;
    let link = format!("{}/invite/account/{token}", config.public_url);
    Ok(row.to_api(Some(link)))
}

async fn list_invites(
    State(st): State<AppState>,
    _: AdminUser,
) -> ApiResult<Json<Vec<api::AccountInvite>>> {
    let rows: Vec<InviteRow> = sqlx::query_as(
        "SELECT id, email, make_admin, created_at, expires_at FROM account_invites
         WHERE used_at IS NULL AND expires_at > now() ORDER BY created_at DESC",
    )
    .fetch_all(&st.db)
    .await?;
    Ok(Json(rows.iter().map(|r| r.to_api(None)).collect()))
}

async fn create_invite(
    State(st): State<AppState>,
    AdminUser(me): AdminUser,
    JsonBody(req): JsonBody<api::CreateAccountInvite>,
) -> ApiResult<Json<api::AccountInvite>> {
    let days = check_days(req.expires_in_days)?;
    let email = check_optional_email(req.email.as_deref())?;
    let invite = create_account_invite(
        &st.db,
        &st.config,
        email,
        req.make_admin,
        days * 24,
        Some(me.user.id),
    )
    .await?;
    Ok(Json(invite))
}

async fn revoke_invite(
    State(st): State<AppState>,
    AdminUser(me): AdminUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<StatusCode> {
    let done = sqlx::query("DELETE FROM account_invites WHERE id = $1 AND used_at IS NULL")
        .bind(id)
        .execute(&st.db)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::not_found());
    }
    db::audit(
        &st.db,
        Some(me.user.id),
        None,
        "account_invite.revoked",
        serde_json::json!({ "invite": id }),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
