//! Live events to browser tabs over Server-Sent Events (CONTRACT for the public items;
//! implemented in wave 2, task "chat-notify"). Route: `GET /api/v1/events?project=<id>`.
//! In-process fan-out; with several nodes later this becomes Postgres LISTEN/NOTIFY.

use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Router;
use axum::extract::{Query, State};
use axum::response::sse::{self, KeepAlive, Sse};
use axum::routing::get;
use futures_util::Stream;
use parking_lot::Mutex;
use serde::Deserialize;
use tokio::sync::broadcast::{self, error::RecvError};
use uuid::Uuid;

use crate::api;
use crate::auth::session::CurrentUser;
use crate::error::{ApiError, ApiResult, ErrorCode};
use crate::projects;
use crate::state::AppState;

/// Buffered events per channel; a receiver that falls further behind skips the missed ones.
const CAPACITY: usize = 64;
const KEEP_ALIVE: Duration = Duration::from_secs(25);
/// Open streams per user (one per tab); more answer 429.
pub const MAX_STREAMS_PER_USER: usize = 32;

#[derive(Debug, Clone)]
pub enum Event {
    Notification(api::Notification),
    Chat(api::ChatMessage),
    /// The project changed (name, main file, members, roles).
    Project(api::Project),
    /// The receiving user lost access to the project.
    Removed {
        project_id: Uuid,
    },
}

impl Event {
    fn to_sse(&self) -> sse::Event {
        let (name, data) = match self {
            Event::Notification(n) => (
                "notification",
                serde_json::to_string(&crate::notify::to_json(n)),
            ),
            Event::Chat(m) => ("chat", serde_json::to_string(m)),
            Event::Project(p) => ("project", serde_json::to_string(p)),
            Event::Removed { project_id } => (
                "removed",
                serde_json::to_string(&serde_json::json!({ "projectId": project_id })),
            ),
        };
        sse::Event::default()
            .event(name)
            .data(data.unwrap_or_else(|_| "null".into()))
    }
}

type Channels = Mutex<HashMap<Uuid, broadcast::Sender<Event>>>;

#[derive(Default)]
pub struct EventHub {
    users: Channels,
    projects: Channels,
}

fn send(channels: &Channels, key: Uuid, event: Event) {
    let mut map = channels.lock();
    if let Some(tx) = map.get(&key)
        && tx.send(event).is_err()
    {
        map.remove(&key);
    }
}

fn subscribe(channels: &Channels, key: Uuid) -> broadcast::Receiver<Event> {
    channels
        .lock()
        .entry(key)
        .or_insert_with(|| broadcast::channel(CAPACITY).0)
        .subscribe()
}

/// Like [`subscribe`], but `None` when the channel already has `max` receivers.
fn subscribe_limited(
    channels: &Channels,
    key: Uuid,
    max: usize,
) -> Option<broadcast::Receiver<Event>> {
    let mut map = channels.lock();
    let tx = map
        .entry(key)
        .or_insert_with(|| broadcast::channel(CAPACITY).0);
    (tx.receiver_count() < max).then(|| tx.subscribe())
}

/// Drops the channel when its last receiver is gone.
fn release(channels: &Channels, key: Uuid) {
    let mut map = channels.lock();
    if map.get(&key).is_some_and(|tx| tx.receiver_count() == 0) {
        map.remove(&key);
    }
}

impl EventHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// To every open stream of `user`.
    pub fn to_user(&self, user: Uuid, event: Event) {
        send(&self.users, user, event);
    }

    /// To every stream opened with `?project=<project>`.
    pub fn to_project(&self, project: Uuid, event: Event) {
        send(&self.projects, project, event);
    }

    /// Ends every open stream of `user` (account disabled): dropping the sender closes the
    /// receivers.
    pub fn close_user(&self, user: Uuid) {
        self.users.lock().remove(&user);
    }

    /// Open streams (metrics): every stream holds exactly one receiver of its user's channel.
    pub fn streams(&self) -> usize {
        self.users
            .lock()
            .values()
            .map(|tx| tx.receiver_count())
            .sum()
    }
}

pub fn routes() -> Router<AppState> {
    Router::new().route("/events", get(stream))
}

#[derive(Deserialize)]
struct EventsQuery {
    project: Option<String>,
}

/// The receivers of one stream; releases the hub's channels when dropped.
struct Subscription {
    hub: Arc<EventHub>,
    user: Uuid,
    project: Option<Uuid>,
    user_rx: Option<broadcast::Receiver<Event>>,
    project_rx: Option<broadcast::Receiver<Event>>,
    done: bool,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        self.user_rx = None;
        self.project_rx = None;
        release(&self.hub.users, self.user);
        if let Some(p) = self.project {
            release(&self.hub.projects, p);
        }
    }
}

/// Next event of a receiver; `None` when the channel closed. Skips lagged events.
async fn next(rx: &mut Option<broadcast::Receiver<Event>>) -> Option<Event> {
    let Some(r) = rx else {
        return std::future::pending().await;
    };
    loop {
        match r.recv().await {
            Ok(e) => return Some(e),
            Err(RecvError::Lagged(_)) => continue,
            Err(RecvError::Closed) => return None,
        }
    }
}

impl Subscription {
    async fn recv(&mut self) -> Option<Event> {
        if self.done {
            return None;
        }
        loop {
            let event = tokio::select! {
                e = next(&mut self.user_rx) => match e {
                    Some(e) => e,
                    None => return None,
                },
                e = next(&mut self.project_rx) => match e {
                    Some(e) => e,
                    // The channel can only close while we hold a receiver if it was replaced.
                    None => { self.project_rx = None; continue; }
                },
            };
            if let Event::Removed { project_id } = &event
                && Some(*project_id) == self.project
            {
                // Access to the stream's project is gone: deliver, then end the stream.
                self.done = true;
            }
            return Some(event);
        }
    }
}

async fn stream(
    State(st): State<AppState>,
    me: CurrentUser,
    Query(q): Query<EventsQuery>,
) -> ApiResult<Sse<impl Stream<Item = Result<sse::Event, Infallible>>>> {
    let project = match q.project.as_deref().filter(|p| !p.is_empty()) {
        Some(p) => {
            let id = Uuid::parse_str(p).map_err(|_| ApiError::invalid("project: not a UUID"))?;
            projects::role(&st.db, id, me.user.id).await?;
            Some(id)
        }
        None => None,
    };
    let hub = st.events.clone();
    let user_rx = subscribe_limited(&hub.users, me.user.id, MAX_STREAMS_PER_USER)
        .ok_or_else(|| ApiError::new(ErrorCode::RateLimited, "too many open event streams"))?;
    let sub = Subscription {
        user_rx: Some(user_rx),
        project_rx: project.map(|p| subscribe(&hub.projects, p)),
        hub,
        user: me.user.id,
        project,
        done: false,
    };
    let events = futures_util::stream::unfold(sub, |mut sub| async move {
        let event = sub.recv().await?;
        Some((Ok(event.to_sse()), sub))
    });
    Ok(Sse::new(events).keep_alive(KeepAlive::new().interval(KEEP_ALIVE)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn streams_per_user_are_limited() {
        let hub = EventHub::new();
        let user = Uuid::new_v4();
        let mut open: Vec<_> = (0..3)
            .map(|_| subscribe_limited(&hub.users, user, 3).expect("below the limit"))
            .collect();
        assert!(subscribe_limited(&hub.users, user, 3).is_none());
        open.pop();
        assert!(subscribe_limited(&hub.users, user, 3).is_some());
    }

    #[tokio::test]
    async fn close_user_ends_the_streams() {
        let hub = EventHub::new();
        let user = Uuid::new_v4();
        let mut rx = Some(subscribe(&hub.users, user));
        hub.close_user(user);
        assert!(next(&mut rx).await.is_none());
    }
}
