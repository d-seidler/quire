//! Project chat (`/projects/{id}/chat`): read+ lists, review+ posts; new messages go live to
//! the project's event streams.

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::{self, Role};
use crate::app::{JsonBody, PathParam};
use crate::auth::session::CurrentUser;
use crate::db::ms;
use crate::error::{ApiError, ApiResult};
use crate::events::Event;
use crate::notify::parse_limit;
use crate::projects;
use crate::state::AppState;

pub const MAX_BODY: usize = 4000;
pub const DEFAULT_LIMIT: i64 = 50;
pub const MAX_LIMIT: i64 = 200;

pub fn routes() -> Router<AppState> {
    Router::new().route("/projects/{id}/chat", get(list).post(post))
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    project_id: Uuid,
    body: String,
    created_at: OffsetDateTime,
    author_id: Uuid,
    author_name: String,
    author_email: String,
    author_color: String,
}

impl From<Row> for api::ChatMessage {
    fn from(r: Row) -> Self {
        Self {
            id: r.id,
            project_id: r.project_id,
            author: api::UserRef {
                id: r.author_id,
                name: r.author_name,
                email: r.author_email,
                color: r.author_color,
            },
            body: r.body,
            created_at: ms(r.created_at),
        }
    }
}

#[derive(Deserialize)]
struct ListQuery {
    before: Option<String>,
    limit: Option<String>,
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Vec<api::ChatMessage>>> {
    projects::require(&st.db, id, me.user.id, Role::Read).await?;
    let limit = parse_limit(q.limit.as_deref(), DEFAULT_LIMIT, MAX_LIMIT)?;
    let before = match q.before.as_deref().filter(|s| !s.is_empty()) {
        Some(s) => {
            let ms: i64 = s
                .parse()
                .map_err(|_| ApiError::invalid("before: Unix milliseconds"))?;
            Some(
                OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
                    .map_err(|_| ApiError::invalid("before: out of range"))?,
            )
        }
        None => None,
    };
    let mut rows: Vec<Row> = sqlx::query_as(
        "SELECT c.id, c.project_id, c.body, c.created_at, u.id AS author_id,
                u.name AS author_name, u.email AS author_email, u.color AS author_color
         FROM chat_messages c JOIN users u ON u.id = c.author_id
         WHERE c.project_id = $1 AND ($2::timestamptz IS NULL OR c.created_at < $2)
         ORDER BY c.created_at DESC, c.id DESC LIMIT $3",
    )
    .bind(id)
    .bind(before)
    .bind(limit)
    .fetch_all(&st.db)
    .await?;
    rows.reverse();
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}

async fn post(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    JsonBody(req): JsonBody<api::PostChat>,
) -> ApiResult<Json<api::ChatMessage>> {
    projects::require(&st.db, id, me.user.id, Role::Review).await?;
    let body = req.body.trim();
    let n = body.chars().count();
    if n == 0 || n > MAX_BODY {
        return Err(ApiError::invalid(format!(
            "body: 1 to {MAX_BODY} characters"
        )));
    }
    let msg_id = Uuid::new_v4();
    let created_at: OffsetDateTime = sqlx::query_scalar(
        "INSERT INTO chat_messages (id, project_id, author_id, body) VALUES ($1, $2, $3, $4)
         RETURNING created_at",
    )
    .bind(msg_id)
    .bind(id)
    .bind(me.user.id)
    .bind(body)
    .fetch_one(&st.db)
    .await?;
    let msg = api::ChatMessage {
        id: msg_id,
        project_id: id,
        author: api::UserRef {
            id: me.user.id,
            name: me.user.name.clone(),
            email: me.user.email.clone(),
            color: me.user.color.clone(),
        },
        body: body.to_owned(),
        created_at: ms(created_at),
    };
    st.events.to_project(id, Event::Chat(msg.clone()));
    Ok(Json(msg))
}
