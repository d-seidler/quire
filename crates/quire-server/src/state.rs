//! Shared state of all handlers (CONTRACT; wave 2 adds `rooms` and `events`).

use std::sync::Arc;

use sqlx::PgPool;

use crate::config::Config;
use crate::events::EventHub;
use crate::metrics::Metrics;
use crate::rooms::Rooms;
use crate::storage::BlobStore;

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub config: Arc<Config>,
    pub blobs: Arc<dyn BlobStore>,
    pub rooms: Arc<Rooms>,
    pub events: Arc<EventHub>,
    /// wave 3: request counters for `GET /metrics`.
    pub metrics: Arc<Metrics>,
}
