//! Notifications (`/notifications`): mentions, replies and shared projects. Created by the
//! review index and the member handlers, sent live through [`EventHub`].

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::PgExecutor;
use sqlx::types::Json as DbJson;
use time::OffsetDateTime;
use uuid::Uuid;

use crate::api::{self, Role};
use crate::app::JsonBody;
use crate::auth::session::CurrentUser;
use crate::db::ms;
use crate::error::{ApiError, ApiResult};
use crate::events::{Event, EventHub};
use crate::state::AppState;

pub const DEFAULT_LIMIT: i64 = 50;
pub const MAX_LIMIT: i64 = 200;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/notifications", get(list))
        .route("/notifications/read", post(mark_read))
}

macro_rules! select_sql {
    ($tail:literal) => {
        concat!(
            "SELECT n.id, n.project_id, p.name AS project_name, n.payload, n.created_at,
                    n.read_at, a.id AS actor_id, a.name AS actor_name, a.email AS actor_email,
                    a.color AS actor_color
             FROM notifications n
             JOIN projects p ON p.id = n.project_id
             LEFT JOIN users a ON a.id = n.actor_id ",
            $tail
        )
    };
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    project_id: Uuid,
    project_name: String,
    payload: DbJson<serde_json::Value>,
    created_at: OffsetDateTime,
    read_at: Option<OffsetDateTime>,
    actor_id: Option<Uuid>,
    actor_name: Option<String>,
    actor_email: Option<String>,
    actor_color: Option<String>,
}

impl Row {
    fn into_api(self) -> Option<api::Notification> {
        let via_ai = self
            .payload
            .0
            .get(VIA_AI)
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned);
        let kind = match serde_json::from_value(self.payload.0) {
            Ok(k) => k,
            Err(e) => {
                tracing::warn!("notification {}: bad payload: {e}", self.id);
                return None;
            }
        };
        let actor = match (
            self.actor_id,
            self.actor_name,
            self.actor_email,
            self.actor_color,
        ) {
            (Some(id), Some(name), Some(email), Some(color)) => Some(api::UserRef {
                id,
                name: match via_ai {
                    Some(ai) => format!("{ai} via {name}"),
                    None => name,
                },
                email,
                color,
            }),
            _ => None,
        };
        Some(api::Notification {
            id: self.id,
            project_id: self.project_id,
            project_name: self.project_name,
            actor,
            kind,
            created_at: ms(self.created_at),
            read_at: self.read_at.map(ms),
        })
    }
}

/// The wire JSON of a notification.
pub fn to_json(n: &api::Notification) -> serde_json::Value {
    serde_json::to_value(n).unwrap_or(serde_json::Value::Null)
}

fn kind_name(kind: &api::NotificationKind) -> &'static str {
    match kind {
        api::NotificationKind::Mention { .. } => "mention",
        api::NotificationKind::Reply { .. } => "reply",
        api::NotificationKind::Shared { .. } => "shared",
    }
}

/// Payload key of [`create_via`]: name of the AI that wrote the message through the actor.
const VIA_AI: &str = "viaAi";

/// Stores a notification for `user` and sends it to the user's open streams.
pub async fn create(
    db: impl PgExecutor<'_> + Copy,
    events: &EventHub,
    user: Uuid,
    project: Uuid,
    actor: Option<Uuid>,
    kind: api::NotificationKind,
) -> Result<api::Notification, sqlx::Error> {
    create_via(db, events, user, project, actor, kind, None).await
}

/// Like [`create`]; with `via_ai` (e.g. "Claude (KI)") the message was written by that AI
/// through the actor's connection, and the actor is shown as "Claude (KI) via <name>".
pub async fn create_via(
    db: impl PgExecutor<'_> + Copy,
    events: &EventHub,
    user: Uuid,
    project: Uuid,
    actor: Option<Uuid>,
    kind: api::NotificationKind,
    via_ai: Option<&str>,
) -> Result<api::Notification, sqlx::Error> {
    let id = Uuid::new_v4();
    let mut payload = serde_json::to_value(&kind).map_err(|e| sqlx::Error::Encode(Box::new(e)))?;
    if let (Some(ai), Some(fields)) = (via_ai.filter(|_| actor.is_some()), payload.as_object_mut())
    {
        fields.insert(VIA_AI.into(), ai.into());
    }
    sqlx::query(
        "INSERT INTO notifications (id, user_id, project_id, actor_id, kind, payload)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(user)
    .bind(project)
    .bind(actor)
    .bind(kind_name(&kind))
    .bind(DbJson(payload))
    .execute(db)
    .await?;
    let row: Row = sqlx::query_as(select_sql!("WHERE n.id = $1"))
        .bind(id)
        .fetch_one(db)
        .await?;
    let n = row.into_api().ok_or(sqlx::Error::RowNotFound)?;
    events.to_user(user, Event::Notification(n.clone()));
    Ok(n)
}

/// `shared` notification after a user was added to a project or got a new role. Best effort:
/// failures are logged, the calling request still succeeds.
pub async fn shared(st: &AppState, user: Uuid, project: Uuid, actor: Option<Uuid>, role: Role) {
    let kind = api::NotificationKind::Shared { role };
    if let Err(e) = create(&st.db, &st.events, user, project, actor, kind).await {
        tracing::warn!("shared notification for {user} in {project}: {e}");
    }
}

#[derive(Deserialize)]
struct ListQuery {
    unread: Option<String>,
    limit: Option<String>,
}

/// `limit` parameter: default `default`, 1..=`max`.
pub fn parse_limit(s: Option<&str>, default: i64, max: i64) -> ApiResult<i64> {
    match s {
        None | Some("") => Ok(default),
        Some(s) => match s.parse::<i64>() {
            Ok(n) if n >= 1 => Ok(n.min(max)),
            _ => Err(ApiError::invalid(format!("limit: 1 to {max}"))),
        },
    }
}

async fn list(
    State(st): State<AppState>,
    me: CurrentUser,
    Query(q): Query<ListQuery>,
) -> ApiResult<Json<Vec<serde_json::Value>>> {
    let unread = matches!(q.unread.as_deref(), Some("true" | "1"));
    let limit = parse_limit(q.limit.as_deref(), DEFAULT_LIMIT, MAX_LIMIT)?;
    let rows: Vec<Row> = sqlx::query_as(select_sql!(
        "WHERE n.user_id = $1 AND p.deleted_at IS NULL
           AND EXISTS (SELECT 1 FROM project_members m
                       WHERE m.project_id = n.project_id AND m.user_id = n.user_id)
           AND (NOT $2 OR n.read_at IS NULL)
         ORDER BY n.created_at DESC LIMIT $3"
    ))
    .bind(me.user.id)
    .bind(unread)
    .bind(limit)
    .fetch_all(&st.db)
    .await?;
    Ok(Json(
        rows.into_iter()
            .filter_map(Row::into_api)
            .map(|n| to_json(&n))
            .collect(),
    ))
}

async fn mark_read(
    State(st): State<AppState>,
    me: CurrentUser,
    JsonBody(req): JsonBody<api::MarkRead>,
) -> ApiResult<StatusCode> {
    if req.all {
        sqlx::query(
            "UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL",
        )
        .bind(me.user.id)
        .execute(&st.db)
        .await?;
    } else if !req.ids.is_empty() {
        sqlx::query(
            "UPDATE notifications SET read_at = now()
             WHERE user_id = $1 AND id = ANY($2) AND read_at IS NULL",
        )
        .bind(me.user.id)
        .bind(&req.ids)
        .execute(&st.db)
        .await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
