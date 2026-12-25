//! Projects and their members (`/projects`, `/projects/{id}`, `/projects/{id}/members`).

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, put};
use axum::{Json, Router};
use sqlx::{PgExecutor, PgPool};
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::{self, Role};
use crate::app::{JsonBody, PathParam};
use crate::auth::session::CurrentUser;
use crate::db::{self, ms};
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::state::AppState;
use crate::storage::check_path;
use crate::users::{self, RefRow};

pub const MAIN_FILE: &str = "main.typ";

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/projects", get(list).post(create))
        .route("/projects/{id}", get(fetch).patch(update).delete(remove))
        .route("/projects/{id}/members", axum::routing::post(add_member))
        .route(
            "/projects/{id}/members/{user_id}",
            put(set_role).delete(remove_member),
        )
}

/// The caller's role in a live project; 404 for non-members and deleted projects.
pub async fn role(db: impl PgExecutor<'_>, project: Uuid, user: Uuid) -> ApiResult<Role> {
    sqlx::query_scalar(
        "SELECT m.role FROM project_members m JOIN projects p ON p.id = m.project_id
         WHERE m.project_id = $1 AND m.user_id = $2 AND p.deleted_at IS NULL",
    )
    .bind(project)
    .bind(user)
    .fetch_optional(db)
    .await?
    .ok_or_else(ApiError::not_found)
}

/// Like [`role`], but 403 below `min`.
pub async fn require(
    db: impl PgExecutor<'_>,
    project: Uuid,
    user: Uuid,
    min: Role,
) -> ApiResult<Role> {
    let role = role(db, project, user).await?;
    if role < min {
        return Err(ApiError::forbidden());
    }
    Ok(role)
}

macro_rules! summary_sql {
    ($tail:literal) => {
        concat!(
            "SELECT p.id, p.name, m.role, p.main_file, p.size_bytes, p.created_at, p.updated_at,
                    u.id AS owner_id, u.name AS owner_name, u.email AS owner_email, u.color AS owner_color
             FROM projects p
             JOIN project_members m ON m.project_id = p.id AND m.user_id = $1
             JOIN users u ON u.id = p.owner_id
             WHERE p.deleted_at IS NULL ",
            $tail
        )
    };
}

#[derive(sqlx::FromRow)]
struct SummaryRow {
    id: Uuid,
    name: String,
    role: Role,
    main_file: Option<String>,
    size_bytes: i64,
    created_at: OffsetDateTime,
    updated_at: OffsetDateTime,
    owner_id: Uuid,
    owner_name: String,
    owner_email: String,
    owner_color: String,
}

impl From<SummaryRow> for api::ProjectSummary {
    fn from(r: SummaryRow) -> Self {
        Self {
            id: r.id,
            name: r.name,
            role: r.role,
            owner: api::UserRef {
                id: r.owner_id,
                name: r.owner_name,
                email: r.owner_email,
                color: r.owner_color,
            },
            main_file: r.main_file,
            size_bytes: r.size_bytes,
            created_at: ms(r.created_at),
            updated_at: ms(r.updated_at),
        }
    }
}

/// The project as `user` sees it; 404 if not a member.
pub async fn summary(
    db: impl PgExecutor<'_>,
    project: Uuid,
    user: Uuid,
) -> ApiResult<api::ProjectSummary> {
    let row: SummaryRow = sqlx::query_as(summary_sql!("AND p.id = $2"))
        .bind(user)
        .bind(project)
        .fetch_optional(db)
        .await?
        .ok_or_else(ApiError::not_found)?;
    Ok(row.into())
}

#[derive(sqlx::FromRow)]
struct MemberRow {
    #[sqlx(flatten)]
    user: RefRow,
    role: Role,
}

impl From<MemberRow> for api::Member {
    fn from(r: MemberRow) -> Self {
        Self {
            user: r.user.into(),
            role: r.role,
        }
    }
}

async fn members(db: impl PgExecutor<'_>, project: Uuid) -> ApiResult<Vec<api::Member>> {
    let rows: Vec<MemberRow> = sqlx::query_as(
        "SELECT u.id, u.name, u.email, u.color, m.role
         FROM project_members m JOIN users u ON u.id = m.user_id
         WHERE m.project_id = $1 ORDER BY m.role DESC, lower(u.name)",
    )
    .bind(project)
    .fetch_all(db)
    .await?;
    Ok(rows.into_iter().map(Into::into).collect())
}

async fn member(db: impl PgExecutor<'_>, project: Uuid, user: Uuid) -> ApiResult<api::Member> {
    let row: MemberRow = sqlx::query_as(
        "SELECT u.id, u.name, u.email, u.color, m.role
         FROM project_members m JOIN users u ON u.id = m.user_id
         WHERE m.project_id = $1 AND m.user_id = $2",
    )
    .bind(project)
    .bind(user)
    .fetch_one(db)
    .await?;
    Ok(row.into())
}

pub(crate) async fn full(st: &AppState, project: Uuid, user: Uuid) -> ApiResult<api::Project> {
    let summary = summary(&st.db, project, user).await?;
    let members = members(&st.db, project).await?;
    Ok(api::Project { summary, members })
}

fn check_project_name(name: &str) -> ApiResult<String> {
    let name = name.trim();
    let n = name.chars().count();
    if n == 0 || n > 200 {
        return Err(ApiError::invalid("name: 1 to 200 characters"));
    }
    Ok(name.to_owned())
}

/// Runs a blocking [`crate::storage::BlobStore`] call.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> std::io::Result<T> + Send + 'static,
) -> ApiResult<T> {
    Ok(tokio::task::spawn_blocking(f)
        .await
        .map_err(ApiError::internal)??)
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
) -> ApiResult<Json<Vec<api::ProjectSummary>>> {
    let rows: Vec<SummaryRow> = sqlx::query_as(summary_sql!("ORDER BY p.updated_at DESC"))
        .bind(me.user.id)
        .fetch_all(&st.db)
        .await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn create(
    State(st): State<AppState>,
    me: CurrentUser,
    JsonBody(req): JsonBody<api::CreateProject>,
) -> ApiResult<Json<api::Project>> {
    let name = check_project_name(&req.name)?;
    let owned: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM projects WHERE owner_id = $1 AND deleted_at IS NULL",
    )
    .bind(me.user.id)
    .fetch_one(&st.db)
    .await?;
    let max = st.config.limits.max_projects_per_user;
    if owned >= i64::from(max) {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            format!("project limit reached ({max} projects)"),
        ));
    }

    let id = Uuid::new_v4();
    let mut tx = st.db.begin().await?;
    sqlx::query("INSERT INTO projects (id, name, owner_id) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&name)
        .bind(me.user.id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')")
        .bind(id)
        .bind(me.user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let blobs = st.blobs.clone();
    let text = format!("= {name}\n\n");
    let size = text.len() as i64;
    let written = blocking(move || {
        blobs.create_project(id)?;
        blobs.write(id, MAIN_FILE, text.as_bytes())
    })
    .await;
    if let Err(e) = written {
        sqlx::query("DELETE FROM projects WHERE id = $1")
            .bind(id)
            .execute(&st.db)
            .await?;
        return Err(e);
    }
    sqlx::query(
        "UPDATE projects SET main_file = $2, size_bytes = $3, updated_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(MAIN_FILE)
    .bind(size)
    .execute(&st.db)
    .await?;
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "project.created",
        serde_json::json!({ "name": name }),
    )
    .await?;
    Ok(Json(full(&st, id, me.user.id).await?))
}

async fn fetch(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<Json<api::Project>> {
    Ok(Json(full(&st, id, me.user.id).await?))
}

async fn update(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(req): JsonBody<api::UpdateProject>,
) -> ApiResult<Json<api::Project>> {
    let role = require(&st.db, id, me.user.id, Role::Edit).await?;
    let name = req.name.as_deref().map(check_project_name).transpose()?;
    if name.is_some() && role != Role::Owner {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            "only the owner can rename the project",
        ));
    }
    if let Some(path) = &req.main_file {
        check_path(path)?;
    }
    sqlx::query(
        "UPDATE projects SET name = coalesce($2, name), main_file = coalesce($3, main_file), updated_at = now()
         WHERE id = $1",
    )
    .bind(id)
    .bind(name)
    .bind(req.main_file.as_deref())
    .execute(&st.db)
    .await?;
    if let Some(path) = &req.main_file {
        st.rooms.set_main(id, Some(path)).await;
    }
    let project = full(&st, id, me.user.id).await?;
    st.events
        .to_project(id, crate::events::Event::Project(project.clone()));
    Ok(Json(project))
}

async fn remove(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
) -> ApiResult<StatusCode> {
    require(&st.db, id, me.user.id, Role::Owner).await?;
    sqlx::query("UPDATE projects SET deleted_at = now(), updated_at = now() WHERE id = $1")
        .bind(id)
        .execute(&st.db)
        .await?;
    st.rooms.close_project(id).await;
    let blobs = st.blobs.clone();
    let moved = blocking(move || blobs.delete_project(id)).await;
    match moved {
        Ok(()) => {}
        Err(e) if e.code == ErrorCode::NotFound => {
            tracing::warn!("project {id}: no files to move to the trash")
        }
        Err(e) => return Err(e),
    }
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "project.deleted",
        serde_json::json!({}),
    )
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn add_member(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(req): JsonBody<api::AddMember>,
) -> ApiResult<Json<api::Member>> {
    require(&st.db, id, me.user.id, Role::Owner).await?;
    if req.role == Role::Owner {
        return Err(ApiError::invalid(
            "role: use PUT …/members/{userId} to transfer ownership",
        ));
    }
    let user = lookup_member(&st.db, me.user.id, &req.email).await?;
    let added = sqlx::query(
        "INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(user.id)
    .bind(req.role)
    .execute(&st.db)
    .await?;
    if added.rows_affected() == 0 {
        return Err(ApiError::new(ErrorCode::Conflict, "already a member"));
    }
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "member.added",
        serde_json::json!({ "user": user.id, "role": req.role }),
    )
    .await?;
    if let Ok(project) = full(&st, id, me.user.id).await {
        st.events
            .to_project(id, crate::events::Event::Project(project));
    }
    crate::notify::shared(&st, user.id, id, Some(me.user.id), req.role).await;
    Ok(Json(member(&st.db, id, user.id).await?))
}

async fn lookup_member(db: &PgPool, actor: Uuid, email: &str) -> ApiResult<users::UserRow> {
    let mut tx = db.begin().await?;
    // Lock the actor row so concurrent misses share the same budget.
    sqlx::query("SELECT id FROM users WHERE id = $1 FOR UPDATE")
        .bind(actor)
        .fetch_one(&mut *tx)
        .await?;
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM member_lookup_failures
         WHERE user_id = $1 AND at > now() - interval '1 hour'",
    )
    .bind(actor)
    .fetch_one(&mut *tx)
    .await?;
    if count >= 20 {
        return Err(ApiError::new(
            ErrorCode::RateLimited,
            "too many unknown email lookups, try again later",
        ));
    }
    if let Some(user) = users::find_by_email(&mut *tx, email).await? {
        tx.commit().await?;
        return Ok(user);
    }
    sqlx::query("INSERT INTO member_lookup_failures (user_id) VALUES ($1)")
        .bind(actor)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    sqlx::query("DELETE FROM member_lookup_failures WHERE at <= now() - interval '1 hour'")
        .execute(db)
        .await?;
    Err(ApiError::new(
        ErrorCode::NotFound,
        "no account with this email",
    ))
}

async fn set_role(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam((id, target)): PathParam<(Uuid, Uuid)>,
    JsonBody(req): JsonBody<api::SetRole>,
) -> ApiResult<Json<api::Member>> {
    require(&st.db, id, me.user.id, Role::Owner).await?;
    let current = role(&st.db, id, target).await?;
    if current == req.role {
        return Ok(Json(member(&st.db, id, target).await?));
    }
    if current == Role::Owner {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "transfer ownership to another member first",
        ));
    }
    let mut tx = st.db.begin().await?;
    if req.role == Role::Owner {
        sqlx::query(
            "UPDATE project_members SET role = 'edit' WHERE project_id = $1 AND role = 'owner'",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE project_members SET role = 'owner' WHERE project_id = $1 AND user_id = $2",
        )
        .bind(id)
        .bind(target)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE projects SET owner_id = $2, updated_at = now() WHERE id = $1")
            .bind(id)
            .bind(target)
            .execute(&mut *tx)
            .await?;
        db::audit(
            &mut *tx,
            Some(me.user.id),
            Some(id),
            "ownership.transferred",
            serde_json::json!({ "from": me.user.id, "to": target }),
        )
        .await?;
    } else {
        sqlx::query("UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2")
            .bind(id)
            .bind(target)
            .bind(req.role)
            .execute(&mut *tx)
            .await?;
        db::audit(
            &mut *tx,
            Some(me.user.id),
            Some(id),
            "member.role_changed",
            serde_json::json!({ "user": target, "from": current, "to": req.role }),
        )
        .await?;
    }
    tx.commit().await?;
    // Open sockets carry the write permission of the old role: the client reconnects with the
    // new one.
    st.rooms.disconnect_user(id, target).await;
    if let Ok(project) = full(&st, id, me.user.id).await {
        st.events
            .to_project(id, crate::events::Event::Project(project));
    }
    crate::notify::shared(&st, target, id, Some(me.user.id), req.role).await;
    Ok(Json(member(&st.db, id, target).await?))
}

async fn remove_member(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam((id, target)): PathParam<(Uuid, Uuid)>,
) -> ApiResult<StatusCode> {
    let my_role = role(&st.db, id, me.user.id).await?;
    if target != me.user.id && my_role != Role::Owner {
        return Err(ApiError::forbidden());
    }
    let target_role = role(&st.db, id, target).await?;
    if target_role == Role::Owner {
        return Err(ApiError::new(
            ErrorCode::Conflict,
            "the owner cannot leave; transfer ownership first",
        ));
    }
    sqlx::query("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2")
        .bind(id)
        .bind(target)
        .execute(&st.db)
        .await?;
    db::audit(
        &st.db,
        Some(me.user.id),
        Some(id),
        "member.removed",
        serde_json::json!({ "user": target }),
    )
    .await?;
    // The member may have left on its own: send the project as the owner sees it.
    let owner: Option<Uuid> = sqlx::query_scalar("SELECT owner_id FROM projects WHERE id = $1")
        .bind(id)
        .fetch_optional(&st.db)
        .await?;
    if let Some(owner) = owner
        && let Ok(project) = full(&st, id, owner).await
    {
        st.events
            .to_project(id, crate::events::Event::Project(project));
    }
    st.events
        .to_user(target, crate::events::Event::Removed { project_id: id });
    st.rooms.disconnect_user(id, target).await;
    Ok(StatusCode::NO_CONTENT)
}

/// Checks the name and the owner's project limit, then inserts the project row and the owner
/// membership in one transaction (no files yet). Returns the new id and the trimmed name.
pub(crate) async fn insert_project(
    st: &AppState,
    owner: Uuid,
    name: &str,
) -> ApiResult<(Uuid, String)> {
    let name = check_project_name(name)?;
    let owned: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM projects WHERE owner_id = $1 AND deleted_at IS NULL",
    )
    .bind(owner)
    .fetch_one(&st.db)
    .await?;
    let max = st.config.limits.max_projects_per_user;
    if owned >= i64::from(max) {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            format!("project limit reached ({max} projects)"),
        ));
    }
    let id = Uuid::new_v4();
    let mut tx = st.db.begin().await?;
    sqlx::query("INSERT INTO projects (id, name, owner_id) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&name)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO project_members (project_id, user_id, role) VALUES ($1, $2, 'owner')")
        .bind(id)
        .bind(owner)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok((id, name))
}

/// The full project as `user` sees it (summary and members).
pub(crate) async fn project_for(
    st: &AppState,
    project: Uuid,
    user: Uuid,
) -> ApiResult<api::Project> {
    full(st, project, user).await
}

pub(crate) fn import_name(name: &str) -> ApiResult<String> {
    check_project_name(name)
}

/// Reserves an owner's quota slot. Membership is added once the import is ready.
pub(crate) async fn reserve_import(
    db: &sqlx::PgPool,
    project: Uuid,
    email: &str,
    name: &str,
    main: &str,
    bytes: i64,
    max: u32,
) -> ApiResult<Uuid> {
    let mut tx = db.begin().await?;
    let owner: Uuid =
        sqlx::query_scalar("SELECT id FROM users WHERE lower(email) = lower($1) FOR UPDATE")
            .bind(email)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::invalid(format!("owner account not found: {email}")))?;
    let owned: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM projects WHERE owner_id = $1 AND deleted_at IS NULL",
    )
    .bind(owner)
    .fetch_one(&mut *tx)
    .await?;
    if owned >= i64::from(max) {
        return Err(ApiError::new(
            ErrorCode::Forbidden,
            format!("project limit reached ({max} projects)"),
        ));
    }
    sqlx::query("INSERT INTO projects (id, name, owner_id, main_file, size_bytes) VALUES ($1, $2, $3, $4, $5)")
        .bind(project)
        .bind(name)
        .bind(owner)
        .bind(main)
        .bind(bytes)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(owner)
}
