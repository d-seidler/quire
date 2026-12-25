//! Review index: mirrors the comment threads of every saved text document into
//! `comment_threads`/`comment_messages`, notifies mentioned users and earlier participants of
//! new messages, and serves `GET /projects/{id}/threads`.
//!
//! [`ReviewIndexer`] is the [`DocListener`] of the rooms: it copies the Yjs `review`/`replies`
//! maps (schema in `frontend/ui/src/collab/types.ts`) in one read transaction and does the
//! database work on a spawned task.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use quire_collab::Writers;
use serde::Deserialize;
use serde_json::Value;
use sqlx::PgPool;
use time::OffsetDateTime;
use uuid::Uuid;
use yrs::{Any, Map, Out, Transact};

use crate::api::{self, Role};
use crate::app::PathParam;
use crate::auth::session::CurrentUser;
use crate::db::ms;
use crate::error::{ApiError, ApiResult};
use crate::events::EventHub;
use crate::projects;
use crate::rooms::DocListener;
use crate::state::AppState;

pub const REVIEW_KEY: &str = "review";
pub const REPLIES_KEY: &str = "replies";
/// Longest excerpt of a message in a notification, in characters.
pub const EXCERPT_CHARS: usize = 140;
/// Messages older than this never notify (first indexing after a restart or an import).
pub const NOTIFY_WINDOW_MS: i64 = 10 * 60 * 1000;
pub const MAX_THREADS: i64 = 500;

// ---- snapshot of a document ------------------------------------------------------------------

/// A `CollabUser` of the Yjs schema; `user` is set for `u:<uuid>` ids.
#[derive(Debug, Clone)]
pub struct Author {
    pub user: Option<Uuid>,
    pub name: String,
    pub color: String,
    /// For `ai:*` ids: the AI's name in notifications ("Claude (KI)").
    pub ai: Option<String>,
    /// For `ai:*` ids: the account whose connection wrote the message (if known).
    pub via: Option<Uuid>,
}

#[derive(Debug, Clone)]
pub struct Comment {
    pub id: String,
    pub author: Author,
    pub time: i64,
    pub text: String,
    pub quote: String,
    pub resolved: bool,
    pub resolved_at: Option<i64>,
    pub resolved_by: Option<Author>,
    pub edited: Option<i64>,
    pub mentions: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Reply {
    pub id: String,
    pub parent: String,
    pub author: Author,
    pub time: i64,
    pub text: String,
    pub edited: Option<i64>,
    pub mentions: Vec<String>,
}

/// The comment threads of one document.
#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub comments: Vec<Comment>,
    pub replies: Vec<Reply>,
}

/// `u:<uuid>` → the account id.
pub fn user_of(collab_id: &str) -> Option<Uuid> {
    collab_id
        .strip_prefix("u:")
        .and_then(|s| Uuid::parse_str(s).ok())
}

fn to_json(a: &Any) -> Value {
    serde_json::to_value(a).unwrap_or(Value::Null)
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn num_of(v: &Value, key: &str) -> Option<i64> {
    let n = v.get(key)?;
    n.as_i64().or_else(|| n.as_f64().map(|f| f as i64))
}

fn author_of(v: Option<&Value>) -> Option<Author> {
    let v = v.filter(|v| v.is_object())?;
    let id = str_of(v, "id");
    let name = str_of(v, "name");
    let color = str_of(v, "color");
    let ai = id.strip_prefix("ai:").map(|n| match n {
        "claude" => "Claude (KI)".to_owned(),
        n => format!("{n} (KI)"),
    });
    Some(Author {
        user: user_of(&id),
        name: if name.is_empty() { id } else { name },
        color: if color.is_empty() {
            "#888888".into()
        } else {
            color
        },
        ai,
        via: None,
    })
}

/// Takes the account from the connection that wrote a message (S-14): an `ai:*` author was
/// written through `writer`'s connection, a `u:<uuid>` author that is not `writer` is ignored.
/// Messages without a known writer (written before the room was loaded) keep their author.
fn attribute(author: &mut Author, writer: Option<&String>) {
    let Some(writer) = writer.and_then(|w| user_of(w)) else {
        return;
    };
    if author.ai.is_some() {
        author.via = Some(writer);
    } else if author.user != Some(writer) {
        author.user = None;
    }
}

fn mentions_of(v: &Value) -> Vec<String> {
    v.get("mentions")
        .and_then(Value::as_array)
        .map(|xs| {
            xs.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn entries(map: &yrs::MapRef, txn: &yrs::Transaction) -> Vec<(String, Value)> {
    map.iter(txn)
        .filter_map(|(k, out)| match out {
            Out::Any(a) => Some((k.to_owned(), to_json(&a))),
            _ => None,
        })
        .collect()
}

/// Copies the comment threads out of `doc` (one read transaction).
pub fn snapshot(doc: &yrs::Doc) -> Snapshot {
    snapshot_by(doc, &Writers::default())
}

/// Like [`snapshot`], with authors checked against the connections that wrote them; the account
/// that resolved a comment comes only from the connection that resolved it.
pub fn snapshot_by(doc: &yrs::Doc, writers: &Writers) -> Snapshot {
    let mut snap = read_doc(doc);
    for c in &mut snap.comments {
        attribute(&mut c.author, writers.items.get(&c.id));
        if let (Some(by), Some(writer)) = (
            c.resolved_by.as_mut(),
            writers.resolved.get(&c.id).and_then(|w| user_of(w)),
        ) {
            by.user = Some(writer);
        }
    }
    for r in &mut snap.replies {
        attribute(&mut r.author, writers.replies.get(&r.id));
    }
    snap
}

fn read_doc(doc: &yrs::Doc) -> Snapshot {
    let review = doc.get_or_insert_map(REVIEW_KEY);
    let replies = doc.get_or_insert_map(REPLIES_KEY);
    let txn = doc.transact();
    let mut snap = Snapshot::default();
    for (key, v) in entries(&review, &txn) {
        if v.get("kind").and_then(Value::as_str) != Some("comment") {
            continue;
        }
        let Some(author) = author_of(v.get("author")) else {
            continue;
        };
        let resolved = v.get("resolved").and_then(Value::as_bool).unwrap_or(false);
        snap.comments.push(Comment {
            id: key,
            author,
            time: num_of(&v, "time").unwrap_or(0),
            text: str_of(&v, "text"),
            quote: str_of(&v, "quote"),
            resolved,
            resolved_at: num_of(&v, "resolvedAt").filter(|_| resolved),
            resolved_by: author_of(v.get("resolvedBy")).filter(|_| resolved),
            edited: num_of(&v, "edited"),
            mentions: mentions_of(&v),
        });
    }
    for (key, v) in entries(&replies, &txn) {
        let parent = str_of(&v, "parent");
        let Some(author) = author_of(v.get("author")) else {
            continue;
        };
        if parent.is_empty() {
            continue;
        }
        snap.replies.push(Reply {
            id: key,
            parent,
            author,
            time: num_of(&v, "time").unwrap_or(0),
            text: str_of(&v, "text"),
            edited: num_of(&v, "edited"),
            mentions: mentions_of(&v),
        });
    }
    snap
}

/// At most [`EXCERPT_CHARS`] characters, whitespace collapsed, `…` when cut.
pub fn excerpt(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() <= EXCERPT_CHARS {
        return flat;
    }
    let mut cut: String = flat.chars().take(EXCERPT_CHARS - 1).collect();
    cut.push('…');
    cut
}

fn at(ms: i64) -> OffsetDateTime {
    OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .unwrap_or_else(|_| OffsetDateTime::now_utc())
}

// ---- indexer ---------------------------------------------------------------------------------

pub struct ReviewIndexer {
    db: PgPool,
    events: Arc<EventHub>,
    /// One indexing run at a time, so saves of the same file never interleave.
    lock: Arc<tokio::sync::Mutex<()>>,
}

impl DocListener for ReviewIndexer {
    fn doc_saved(&self, project: Uuid, path: &str, doc: &yrs::Doc) {
        self.doc_saved_by(project, path, doc, &Writers::default());
    }

    fn doc_saved_by(&self, project: Uuid, path: &str, doc: &yrs::Doc, writers: &Writers) {
        let snap = snapshot_by(doc, writers);
        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            tracing::warn!("review index: no runtime, {path} not indexed");
            return;
        };
        let me = self.clone_handle();
        let path = path.to_owned();
        rt.spawn(async move {
            if let Err(e) = me.index(project, &path, snap).await {
                tracing::warn!("review index of {project}/{path}: {e}");
            }
        });
    }
}

/// What one message (comment or reply) is, for notifications.
struct NewMessage<'a> {
    thread: &'a Comment,
    author: &'a Author,
    time: i64,
    text: &'a str,
    mentions: &'a [String],
    /// Earlier participants to tell about a reply (empty for the first comment).
    participants: Vec<Uuid>,
}

impl ReviewIndexer {
    pub fn new(db: PgPool, events: Arc<EventHub>) -> Arc<Self> {
        Arc::new(Self {
            db,
            events,
            lock: Arc::default(),
        })
    }

    /// A handle for a spawned task (same pool, hub and lock).
    fn clone_handle(&self) -> Self {
        Self {
            db: self.db.clone(),
            events: self.events.clone(),
            lock: self.lock.clone(),
        }
    }

    /// Indexes `doc` now and waits for it (tests; [`DocListener::doc_saved`] spawns instead).
    pub async fn index_doc(
        &self,
        project: Uuid,
        path: &str,
        doc: &yrs::Doc,
    ) -> Result<(), sqlx::Error> {
        let snap = snapshot(doc);
        self.index(project, path, snap).await
    }

    /// Like [`ReviewIndexer::index_doc`], with the connections that wrote the items.
    pub async fn index_doc_by(
        &self,
        project: Uuid,
        path: &str,
        doc: &yrs::Doc,
        writers: &Writers,
    ) -> Result<(), sqlx::Error> {
        let snap = snapshot_by(doc, writers);
        self.index(project, path, snap).await
    }

    /// Mirrors `snap` as the threads of `path` and notifies about new messages.
    pub async fn index(
        &self,
        project: Uuid,
        path: &str,
        snap: Snapshot,
    ) -> Result<(), sqlx::Error> {
        let _guard = self.lock.lock().await;
        let live: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM projects WHERE id = $1 AND deleted_at IS NULL)",
        )
        .bind(project)
        .fetch_one(&self.db)
        .await?;
        if !live {
            return Ok(());
        }

        // Accounts that exist (author ids of other servers or deleted users are kept as names).
        let mut candidates: Vec<Uuid> = snap
            .comments
            .iter()
            .flat_map(|c| {
                [
                    c.author.user,
                    c.author.via,
                    c.resolved_by.as_ref().and_then(|a| a.user),
                ]
            })
            .chain(
                snap.replies
                    .iter()
                    .flat_map(|r| [r.author.user, r.author.via]),
            )
            .flatten()
            .collect();
        candidates.sort();
        candidates.dedup();
        let known: HashSet<Uuid> = sqlx::query_scalar("SELECT id FROM users WHERE id = ANY($1)")
            .bind(&candidates)
            .fetch_all(&self.db)
            .await?
            .into_iter()
            .collect();
        let account = |a: &Author| a.user.filter(|u| known.contains(u));

        let mut by_thread: HashMap<&str, Vec<&Reply>> = HashMap::new();
        let comment_ids: HashSet<&str> = snap.comments.iter().map(|c| c.id.as_str()).collect();
        for r in &snap.replies {
            if comment_ids.contains(r.parent.as_str()) {
                by_thread.entry(r.parent.as_str()).or_default().push(r);
            }
        }
        for replies in by_thread.values_mut() {
            replies.sort_by_key(|r| (r.time, r.id.clone()));
        }

        let mut new_comments: Vec<&Comment> = Vec::new();
        let mut new_replies: Vec<&Reply> = Vec::new();
        let mut tx = self.db.begin().await?;
        for c in &snap.comments {
            let replies = by_thread
                .get(c.id.as_str())
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let last = replies
                .iter()
                .flat_map(|r| [Some(r.time), r.edited])
                .chain([Some(c.time), c.edited, c.resolved_at])
                .flatten()
                .max()
                .unwrap_or(c.time);
            let inserted: bool = sqlx::query_scalar(
                "INSERT INTO comment_threads (project_id, id, path, author_id, author_name,
                     author_color, quote, text, created_at, resolved_at, resolved_by,
                     resolved_by_name, last_activity, reply_count)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9,
                     CASE WHEN $14 THEN coalesce($10::timestamptz, now()) END,
                     $11, $12, $13, $15)
                 ON CONFLICT (project_id, id) DO UPDATE SET
                     path = EXCLUDED.path, author_id = EXCLUDED.author_id,
                     author_name = EXCLUDED.author_name, author_color = EXCLUDED.author_color,
                     quote = EXCLUDED.quote, text = EXCLUDED.text,
                     created_at = EXCLUDED.created_at,
                     resolved_at = CASE WHEN $14
                         THEN coalesce($10::timestamptz, comment_threads.resolved_at, now()) END,
                     resolved_by = EXCLUDED.resolved_by,
                     resolved_by_name = EXCLUDED.resolved_by_name,
                     last_activity = EXCLUDED.last_activity,
                     reply_count = EXCLUDED.reply_count
                 RETURNING (xmax = 0)",
            )
            .bind(project)
            .bind(&c.id)
            .bind(path)
            .bind(account(&c.author))
            .bind(&c.author.name)
            .bind(&c.author.color)
            .bind(&c.quote)
            .bind(&c.text)
            .bind(at(c.time))
            .bind(c.resolved_at.map(at))
            .bind(c.resolved_by.as_ref().and_then(account))
            .bind(c.resolved_by.as_ref().map(|a| a.name.as_str()))
            .bind(at(last))
            .bind(c.resolved)
            .bind(replies.len() as i32)
            .fetch_one(&mut *tx)
            .await?;
            if inserted {
                new_comments.push(c);
            }
            for r in replies {
                let inserted: bool = sqlx::query_scalar(
                    "INSERT INTO comment_messages (project_id, thread_id, id, author_id,
                         author_name, body, created_at, edited_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                     ON CONFLICT (project_id, id) DO UPDATE SET
                         thread_id = EXCLUDED.thread_id, author_id = EXCLUDED.author_id,
                         author_name = EXCLUDED.author_name, body = EXCLUDED.body,
                         created_at = EXCLUDED.created_at, edited_at = EXCLUDED.edited_at
                     RETURNING (xmax = 0)",
                )
                .bind(project)
                .bind(&c.id)
                .bind(&r.id)
                .bind(account(&r.author))
                .bind(&r.author.name)
                .bind(&r.text)
                .bind(at(r.time))
                .bind(r.edited.map(at))
                .fetch_one(&mut *tx)
                .await?;
                if inserted {
                    new_replies.push(r);
                }
            }
        }
        let thread_ids: Vec<&str> = snap.comments.iter().map(|c| c.id.as_str()).collect();
        sqlx::query(
            "DELETE FROM comment_threads WHERE project_id = $1 AND path = $2 AND NOT (id = ANY($3))",
        )
        .bind(project)
        .bind(path)
        .bind(&thread_ids)
        .execute(&mut *tx)
        .await?;
        let reply_ids: Vec<&str> = by_thread
            .values()
            .flatten()
            .map(|r| r.id.as_str())
            .collect();
        sqlx::query(
            "DELETE FROM comment_messages m USING comment_threads t
             WHERE m.project_id = $1 AND t.project_id = m.project_id AND t.id = m.thread_id
               AND t.path = $2 AND NOT (m.id = ANY($3))",
        )
        .bind(project)
        .bind(path)
        .bind(&reply_ids)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        if new_comments.is_empty() && new_replies.is_empty() {
            return Ok(());
        }
        let members: HashSet<Uuid> =
            sqlx::query_scalar("SELECT user_id FROM project_members WHERE project_id = $1")
                .bind(project)
                .fetch_all(&self.db)
                .await?
                .into_iter()
                .collect();
        let comments: HashMap<&str, &Comment> =
            snap.comments.iter().map(|c| (c.id.as_str(), c)).collect();
        let mut messages: Vec<NewMessage> = new_comments
            .iter()
            .map(|c| NewMessage {
                thread: c,
                author: &c.author,
                time: c.time,
                text: &c.text,
                mentions: &c.mentions,
                participants: Vec::new(),
            })
            .collect();
        for r in new_replies {
            let thread = comments[r.parent.as_str()];
            let earlier = by_thread[r.parent.as_str()]
                .iter()
                .filter(|o| o.id != r.id && (o.time, &o.id) < (r.time, &r.id))
                .map(|o| &o.author);
            let mut participants = Vec::new();
            for a in std::iter::once(&thread.author).chain(earlier) {
                if let Some(u) = account(a)
                    && !participants.contains(&u)
                {
                    participants.push(u);
                }
            }
            messages.push(NewMessage {
                thread,
                author: &r.author,
                time: r.time,
                text: &r.text,
                mentions: &r.mentions,
                participants,
            });
        }
        let now = ms(OffsetDateTime::now_utc());
        for m in messages {
            if m.time < now - NOTIFY_WINDOW_MS {
                continue;
            }
            // The AI's messages come from the account whose connection wrote them.
            let actor = account(m.author).or(m.author.via.filter(|u| known.contains(u)));
            self.notify(project, path, &members, actor, m).await?;
        }
        Ok(())
    }

    async fn notify(
        &self,
        project: Uuid,
        path: &str,
        members: &HashSet<Uuid>,
        actor: Option<Uuid>,
        m: NewMessage<'_>,
    ) -> Result<(), sqlx::Error> {
        let author = m.author.user;
        let via = m.author.via;
        let ai = m.author.ai.as_deref();
        let mut told: HashSet<Uuid> = HashSet::new();
        let excerpt = excerpt(m.text);
        let mentioned = m.mentions.iter().filter_map(|id| user_of(id));
        for user in mentioned {
            if Some(user) == author
                || Some(user) == via
                || !members.contains(&user)
                || !told.insert(user)
            {
                continue;
            }
            let kind = api::NotificationKind::Mention {
                path: path.to_owned(),
                thread_id: m.thread.id.clone(),
                excerpt: excerpt.clone(),
            };
            crate::notify::create_via(&self.db, &self.events, user, project, actor, kind, ai)
                .await?;
        }
        for user in m.participants {
            if Some(user) == author
                || Some(user) == via
                || !members.contains(&user)
                || !told.insert(user)
            {
                continue;
            }
            let kind = api::NotificationKind::Reply {
                path: path.to_owned(),
                thread_id: m.thread.id.clone(),
                excerpt: excerpt.clone(),
            };
            crate::notify::create_via(&self.db, &self.events, user, project, actor, kind, ai)
                .await?;
        }
        Ok(())
    }
}

// ---- route -----------------------------------------------------------------------------------

pub fn routes() -> Router<AppState> {
    Router::new().route("/projects/{id}/threads", get(threads))
}

#[derive(Deserialize)]
struct ThreadsQuery {
    status: Option<String>,
    path: Option<String>,
}

#[derive(sqlx::FromRow)]
struct ThreadRow {
    id: String,
    path: String,
    author_id: Option<Uuid>,
    author_name: String,
    author_email: Option<String>,
    author_color: String,
    quote: String,
    text: String,
    reply_count: i32,
    created_at: OffsetDateTime,
    resolved_at: Option<OffsetDateTime>,
    resolved_by: Option<Uuid>,
    resolved_by_name: Option<String>,
    resolved_by_email: Option<String>,
    resolved_by_color: Option<String>,
    last_activity: OffsetDateTime,
}

impl From<ThreadRow> for api::ThreadSummary {
    fn from(r: ThreadRow) -> Self {
        let resolved_by = r
            .resolved_at
            .and(r.resolved_by_name)
            .map(|name| api::UserRef {
                id: r.resolved_by.unwrap_or(Uuid::nil()),
                name,
                email: r.resolved_by_email.unwrap_or_default(),
                color: r.resolved_by_color.unwrap_or_else(|| "#888888".into()),
            });
        Self {
            id: r.id,
            path: r.path,
            // Authors without an account (AI, local users) get the nil UUID.
            author: api::UserRef {
                id: r.author_id.unwrap_or(Uuid::nil()),
                name: r.author_name,
                email: r.author_email.unwrap_or_default(),
                color: r.author_color,
            },
            quote: r.quote,
            text: r.text,
            reply_count: r.reply_count,
            created_at: ms(r.created_at),
            resolved_at: r.resolved_at.map(ms),
            resolved_by,
            last_activity: ms(r.last_activity),
        }
    }
}

async fn threads(
    State(st): State<AppState>,
    me: CurrentUser,
    PathParam(id): PathParam<Uuid>,
    Query(q): Query<ThreadsQuery>,
) -> ApiResult<Json<Vec<api::ThreadSummary>>> {
    projects::require(&st.db, id, me.user.id, Role::Read).await?;
    let status = match q.status.as_deref() {
        None | Some("") | Some("open") => "open",
        Some("resolved") => "resolved",
        Some("all") => "all",
        Some(_) => return Err(ApiError::invalid("status: open, resolved or all")),
    };
    let path = q.path.filter(|p| !p.is_empty());
    let rows: Vec<ThreadRow> = sqlx::query_as(
        "SELECT t.id, t.path, t.author_id,
                coalesce(ua.name, t.author_name) AS author_name, ua.email AS author_email,
                coalesce(ua.color, t.author_color) AS author_color,
                t.quote, t.text, t.reply_count, t.created_at, t.resolved_at, t.resolved_by,
                coalesce(ur.name, t.resolved_by_name) AS resolved_by_name,
                ur.email AS resolved_by_email, ur.color AS resolved_by_color, t.last_activity
         FROM comment_threads t
         LEFT JOIN users ua ON ua.id = t.author_id
         LEFT JOIN users ur ON ur.id = t.resolved_by
         WHERE t.project_id = $1 AND ($2::text IS NULL OR t.path = $2)
           AND ($3 = 'all' OR ($3 = 'open') = (t.resolved_at IS NULL))
         ORDER BY t.last_activity DESC, t.id LIMIT $4",
    )
    .bind(id)
    .bind(path)
    .bind(status)
    .bind(MAX_THREADS)
    .fetch_all(&st.db)
    .await?;
    Ok(Json(rows.into_iter().map(Into::into).collect()))
}
