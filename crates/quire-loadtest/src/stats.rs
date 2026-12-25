//! Collected measurements and the summary (text table and JSON).

use std::collections::BTreeMap;

use serde_json::{Value, json};

/// Milliseconds of one kind of operation.
#[derive(Default)]
pub struct Series(pub Vec<f64>);

impl Series {
    pub fn push(&mut self, ms: f64) {
        self.0.push(ms);
    }

    /// count, p50, p95, p99, max (ms); `None` when empty.
    pub fn summary(&self) -> Option<Value> {
        if self.0.is_empty() {
            return None;
        }
        let mut v = self.0.clone();
        v.sort_by(f64::total_cmp);
        let pct = |p: f64| {
            let rank = ((p * v.len() as f64).ceil() as usize).clamp(1, v.len());
            (v[rank - 1] * 10.0).round() / 10.0
        };
        Some(json!({
            "count": v.len(),
            "p50": pct(0.50),
            "p95": pct(0.95),
            "p99": pct(0.99),
            "max": (v[v.len() - 1] * 10.0).round() / 10.0,
        }))
    }
}

#[derive(Default)]
pub struct Stats {
    /// Edit sent by one client until another client of the same file has it.
    pub edit_latency: Series,
    /// Login (`POST /auth/login`, Argon2 on the server).
    pub login: Series,
    /// WebSocket upgrade per room.
    pub ws_upgrade: Series,
    /// File room: connect until the server's sync step 2 arrived.
    pub file_sync: Series,
    /// Other HTTP requests by kind.
    pub http: BTreeMap<&'static str, Series>,
    pub http_errors: BTreeMap<&'static str, u64>,
    pub edits_sent: u64,
    pub edits_seen: u64,
    /// Markers that came with the initial sync of a (re)connecting client (no latency).
    pub edits_seen_at_sync: u64,
    /// Sum over edits of (clients of that file - 1): how many sightings were possible.
    pub edits_expected: u64,
    /// Never seen, and the marker was broken apart by a later insert (artifact).
    pub missing_broken: u64,
    /// Never seen although the marker is intact at its author (lost update).
    pub missing_intact: u64,
    pub comments: u64,
    pub chats: u64,
    pub chat_events: u64,
    pub ws_connect_errors: u64,
    pub disconnects: u64,
    pub client_errors: Vec<String>,
}

impl Stats {
    pub fn http(&mut self, kind: &'static str, ms: f64, ok: bool) {
        self.http.entry(kind).or_default().push(ms);
        if !ok {
            *self.http_errors.entry(kind).or_default() += 1;
        }
    }

    pub fn to_json(&self) -> Value {
        let http: serde_json::Map<String, Value> = self
            .http
            .iter()
            .filter_map(|(k, s)| Some(((*k).to_owned(), s.summary()?)))
            .collect();
        let mut errors = self.client_errors.clone();
        errors.sort();
        errors.dedup();
        errors.truncate(10);
        json!({
            "editLatencyMs": self.edit_latency.summary(),
            "loginMs": self.login.summary(),
            "wsUpgradeMs": self.ws_upgrade.summary(),
            "fileSyncMs": self.file_sync.summary(),
            "httpMs": http,
            "httpErrors": self.http_errors,
            "editsSent": self.edits_sent,
            "editsSeen": self.edits_seen,
            "editsSeenAtSync": self.edits_seen_at_sync,
            "editsExpected": self.edits_expected,
            "editsMissing": self
                .edits_expected
                .saturating_sub(self.edits_seen + self.edits_seen_at_sync),
            "editsMissingBrokenMarker": self.missing_broken,
            "editsMissingIntactMarker": self.missing_intact,
            "comments": self.comments,
            "chats": self.chats,
            "chatEventsReceived": self.chat_events,
            "wsConnectErrors": self.ws_connect_errors,
            "disconnects": self.disconnects,
            "clientErrors": self.client_errors.len(),
            "clientErrorSamples": errors,
        })
    }
}

/// One line per series: `name  count  p50  p95  p99  max`.
pub fn print_table(summary: &Value) {
    let row = |name: &str, v: &Value| {
        if v.is_null() {
            return;
        }
        let n = |k: &str| v[k].as_f64().unwrap_or(f64::NAN);
        println!(
            "{name:<22} {:>7} {:>9.1} {:>9.1} {:>9.1} {:>9.1}",
            n("count"),
            n("p50"),
            n("p95"),
            n("p99"),
            n("max")
        );
    };
    println!(
        "{:<22} {:>7} {:>9} {:>9} {:>9} {:>9}",
        "latency (ms)", "count", "p50", "p95", "p99", "max"
    );
    row("edit propagation", &summary["editLatencyMs"]);
    row("login", &summary["loginMs"]);
    row("ws upgrade", &summary["wsUpgradeMs"]);
    row("file sync", &summary["fileSyncMs"]);
    if let Some(http) = summary["httpMs"].as_object() {
        for (k, v) in http {
            row(&format!("http {k}"), v);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_use_nearest_rank() {
        let s = Series((1..=100).map(f64::from).collect());
        let v = s.summary().unwrap();
        assert_eq!(v["p50"], 50.0);
        assert_eq!(v["p95"], 95.0);
        assert_eq!(v["p99"], 99.0);
        assert_eq!(v["max"], 100.0);
        assert!(Series::default().summary().is_none());
    }
}
