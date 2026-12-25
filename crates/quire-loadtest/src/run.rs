//! `run`: simulated browsers. Each client signs in, loads the file tree and chat over REST,
//! opens the SSE stream, the project room and the `main.typ` room (y-websocket), then types a
//! marker like `{12:7} ` at a random position every `edit_interval`. Other clients of the same
//! file look for markers in their text after every applied update; the time from sending to
//! first sighting is the edit propagation latency. Every `comment_every`th client also adds
//! review comments, and every client posts a chat message now and then.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::time::{Instant as TInstant, MissedTickBehavior, interval_at, sleep_until};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use yrs::encoding::read::Cursor;
use yrs::sync::awareness::{AwarenessUpdate, AwarenessUpdateEntry};
use yrs::sync::{Message, MessageReader, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Assoc, Doc, GetString, IndexedSequence, Map, ReadTxn, Text, Transact, Update};

use crate::api::Api;
use crate::stats::{Stats, print_table};

pub struct RunArgs {
    pub origin: String,
    pub accounts: PathBuf,
    pub clients: usize,
    pub duration: Duration,
    pub edit_interval: Duration,
    pub comment_every: usize,
    pub comment_interval: Duration,
    pub chat_interval: Duration,
    pub ramp: Duration,
    pub grace: Duration,
    pub sample_interval: Duration,
    pub summary_out: Option<PathBuf>,
}

struct Shared {
    origin: String,
    password: String,
    edit_interval: Duration,
    comment_every: usize,
    comment_interval: Duration,
    chat_interval: Duration,
    /// Send time of every marker `(client, seq)`.
    sent: Mutex<HashMap<(u32, u32), Instant>>,
    stats: Mutex<Stats>,
    edit_end: TInstant,
    end: TInstant,
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type Sink = SplitSink<WsStream, WsMessage>;
type Source = SplitStream<WsStream>;

/// xorshift64: enough randomness for positions and jitter.
struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Rng {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }

    fn below(&mut self, n: u32) -> u32 {
        (self.next() % u64::from(n.max(1))) as u32
    }

    fn duration(&mut self, max: Duration) -> Duration {
        Duration::from_millis(self.next() % (max.as_millis() as u64).max(1))
    }
}

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64)
}

fn encode(msg: Message) -> WsMessage {
    WsMessage::Binary(msg.encode_v1().into())
}

/// Applies one y-websocket frame to `doc`. Returns the replies and whether the document
/// changed.
fn handle(doc: &Doc, data: &[u8]) -> (Vec<WsMessage>, bool) {
    let messages: Vec<_> = {
        let mut decoder = DecoderV1::new(Cursor::new(data));
        MessageReader::new(&mut decoder).collect()
    };
    let (mut replies, mut changed) = (Vec::new(), false);
    for msg in messages.into_iter().flatten() {
        match msg {
            Message::Sync(SyncMessage::SyncStep1(sv)) => {
                let update = doc.transact().encode_state_as_update_v1(&sv);
                replies.push(encode(Message::Sync(SyncMessage::SyncStep2(update))));
            }
            Message::Sync(SyncMessage::SyncStep2(u)) | Message::Sync(SyncMessage::Update(u)) => {
                if let Ok(update) = Update::decode_v1(&u)
                    && doc.transact_mut().apply_update(update).is_ok()
                {
                    changed = true;
                }
            }
            _ => {}
        }
    }
    (replies, changed)
}

/// True when the frame holds a sync step 2 (the answer to our step 1).
fn has_step2(data: &[u8]) -> bool {
    let mut decoder = DecoderV1::new(Cursor::new(data));
    MessageReader::new(&mut decoder)
        .any(|m| matches!(m, Ok(Message::Sync(SyncMessage::SyncStep2(_)))))
}

/// Markers `{client:seq}` in `text` from other clients that `seen` does not hold yet.
fn new_markers(text: &str, me: u32, seen: &mut HashSet<(u32, u32)>) -> Vec<(u32, u32)> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(open) = rest.find('{') {
        rest = &rest[open + 1..];
        let Some(close) = rest.find('}').filter(|c| *c <= 21) else {
            continue;
        };
        if let Some((c, s)) = rest[..close].split_once(':')
            && let (Ok(c), Ok(s)) = (c.parse::<u32>(), s.parse::<u32>())
            && c != me
            && seen.insert((c, s))
        {
            found.push((c, s));
        }
    }
    found
}

/// The file room's document as browsers create it.
fn new_doc() -> Doc {
    Doc::with_options(yrs::Options {
        offset_kind: yrs::OffsetKind::Utf16,
        ..Default::default()
    })
}

struct Client {
    index: u32,
    project: String,
    api: Api,
    user: Value,
    sh: Arc<Shared>,
    rng: Rng,
    file_doc: Doc,
    project_doc: Doc,
    seen: HashSet<(u32, u32)>,
    seq: u32,
    comments: u32,
    awareness_clock: u32,
    edits_sent: u64,
}

enum Ended {
    Done,
    Disconnected,
}

impl Client {
    async fn connect(&self, room: &str) -> Result<(Sink, Source), String> {
        let ws_origin = self.sh.origin.replacen("http", "ws", 1);
        let url = format!(
            "{ws_origin}/api/v1/projects/{}/ws/{}",
            self.project,
            room.replace(':', "%3A")
        );
        let mut req = url.into_client_request().map_err(|e| e.to_string())?;
        let headers = req.headers_mut();
        let cookie = self.api.cookie.clone().unwrap_or_default();
        headers.insert("Cookie", cookie.parse().map_err(|_| "bad cookie")?);
        headers.insert("Origin", self.sh.origin.parse().map_err(|_| "bad origin")?);
        let start = Instant::now();
        let (ws, _) = tokio_tungstenite::connect_async_with_config(req, None, true)
            .await
            .map_err(|e| format!("ws {room}: {e}"))?;
        self.sh.stats.lock().unwrap().ws_upgrade.push(ms(start));
        Ok(ws.split())
    }

    /// A timed REST call; counts non-2xx answers and transport errors as errors.
    async fn rest(
        &self,
        kind: &'static str,
        method: reqwest::Method,
        path: &str,
        body: Option<Value>,
    ) {
        let start = Instant::now();
        let ok = matches!(self.api.send(method, path, body).await, Ok(r) if r.ok());
        self.sh.stats.lock().unwrap().http(kind, ms(start), ok);
    }

    async fn awareness(&mut self, tx: &mut Sink, doc_id: u64, cursor: u32) -> bool {
        self.awareness_clock += 1;
        let mut clients = HashMap::new();
        clients.insert(
            yrs::ClientID::new(doc_id),
            AwarenessUpdateEntry {
                clock: self.awareness_clock,
                json: json!({ "cursor": { "index": cursor } }).to_string().into(),
            },
        );
        tx.send(encode(Message::Awareness(AwarenessUpdate { clients })))
            .await
            .is_ok()
    }

    /// Types one marker at a random position; false when the socket is gone.
    async fn edit(&mut self, tx: &mut Sink) -> bool {
        self.seq += 1;
        let marker = format!("{{{}:{}}} ", self.index, self.seq);
        let text = self.file_doc.get_or_insert_text("text");
        let (update, pos) = {
            let mut txn = self.file_doc.transact_mut();
            let pos = self.rng.below(text.len(&txn) + 1);
            text.insert(&mut txn, pos, &marker);
            (txn.encode_update_v1(), pos)
        };
        self.sh
            .sent
            .lock()
            .unwrap()
            .insert((self.index, self.seq), Instant::now());
        if tx
            .send(encode(Message::Sync(SyncMessage::Update(update))))
            .await
            .is_err()
        {
            return false;
        }
        self.edits_sent += 1;
        let id = self.file_doc.client_id().get();
        self.awareness(tx, id, pos).await
    }

    /// Adds a review comment over three characters, like the editor writes it.
    async fn comment(&mut self, tx: &mut Sink) -> bool {
        let text = self.file_doc.get_or_insert_text("text");
        let review = self.file_doc.get_or_insert_map("review");
        self.comments += 1;
        let id = format!("lt-{}-{}-{}", self.index, self.comments, now_ms());
        let update = {
            let mut txn = self.file_doc.transact_mut();
            let len = text.len(&txn);
            if len < 4 {
                return true;
            }
            let start = self.rng.below(len - 3);
            let end = start + 3;
            let content = text.get_string(&txn);
            let quote = content
                .get(start as usize..end as usize)
                .unwrap_or_default()
                .to_owned();
            let (Some(a), Some(b)) = (
                text.sticky_index(&txn, start, Assoc::After),
                text.sticky_index(&txn, end, Assoc::Before),
            ) else {
                return true;
            };
            let item = json!({
                "id": id,
                "kind": "comment",
                "author": {
                    "id": format!("u:{}", self.user["id"].as_str().unwrap_or_default()),
                    "name": self.user["name"],
                    "color": self.user["color"],
                },
                "time": now_ms(),
                "start": serde_json::to_value(&a).unwrap_or_default(),
                "end": serde_json::to_value(&b).unwrap_or_default(),
                "text": format!("Load test comment {} of client {}", self.comments, self.index),
                "quote": quote,
                "resolved": false,
            });
            let Ok(any) = serde_json::from_value::<yrs::Any>(item) else {
                return true;
            };
            review.insert(&mut txn, id, any);
            txn.encode_update_v1()
        };
        self.sh.stats.lock().unwrap().comments += 1;
        tx.send(encode(Message::Sync(SyncMessage::Update(update))))
            .await
            .is_ok()
    }

    fn chat(&mut self) {
        let api = self.api.clone();
        let sh = self.sh.clone();
        let path = format!("/projects/{}/chat", self.project);
        let body =
            json!({ "body": format!("Load test message {} from client {}", self.seq, self.index) });
        tokio::spawn(async move {
            let start = Instant::now();
            let ok = matches!(api.post(&path, body).await, Ok(r) if r.ok());
            let mut stats = sh.stats.lock().unwrap();
            stats.http("chat_post", ms(start), ok);
            stats.chats += u64::from(ok);
        });
    }

    /// Looks for new markers after the file document changed. Markers that arrive with the
    /// initial sync (`live` false) were typed before this client joined: not a latency.
    fn scan(&mut self, live: bool) {
        let text = {
            let t = self.file_doc.get_or_insert_text("text");
            t.get_string(&self.file_doc.transact())
        };
        let found = new_markers(&text, self.index, &mut self.seen);
        if found.is_empty() {
            return;
        }
        if !live {
            self.sh.stats.lock().unwrap().edits_seen_at_sync += found.len() as u64;
            return;
        }
        let now = Instant::now();
        let latencies: Vec<f64> = {
            let sent = self.sh.sent.lock().unwrap();
            found
                .iter()
                .filter_map(|m| sent.get(m))
                .map(|t| now.duration_since(*t).as_secs_f64() * 1000.0)
                .collect()
        };
        let mut stats = self.sh.stats.lock().unwrap();
        stats.edits_seen += latencies.len() as u64;
        for l in latencies {
            stats.edit_latency.push(l);
        }
    }

    /// One connection of both rooms, until the end or a disconnect.
    async fn session(&mut self, ticks: &mut Ticks) -> Result<Ended, String> {
        let start = Instant::now();
        let (mut ptx, mut prx) = self.connect("project").await?;
        let (mut ftx, mut frx) = self.connect("file:main.typ").await?;
        for (tx, doc) in [(&mut ptx, &self.project_doc), (&mut ftx, &self.file_doc)] {
            let sv = doc.transact().state_vector();
            tx.send(encode(Message::Sync(SyncMessage::SyncStep1(sv))))
                .await
                .map_err(|e| e.to_string())?;
        }
        let mut synced = false;
        let commenter = self.sh.comment_every > 0
            && (self.index as usize).is_multiple_of(self.sh.comment_every);
        loop {
            let typing = TInstant::now() < self.sh.edit_end;
            tokio::select! {
                m = frx.next() => match m {
                    Some(Ok(WsMessage::Binary(data))) => {
                        let (replies, changed) = handle(&self.file_doc, &data);
                        for r in replies {
                            if ftx.send(r).await.is_err() {
                                return Ok(Ended::Disconnected);
                            }
                        }
                        let live = synced;
                        if !synced && has_step2(&data) {
                            synced = true;
                            self.sh.stats.lock().unwrap().file_sync.push(ms(start));
                        }
                        if changed {
                            self.scan(live);
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => {
                        return Ok(Ended::Disconnected)
                    }
                    Some(Ok(_)) => {}
                },
                m = prx.next() => match m {
                    Some(Ok(WsMessage::Binary(data))) => {
                        let (replies, _) = handle(&self.project_doc, &data);
                        for r in replies {
                            if ptx.send(r).await.is_err() {
                                return Ok(Ended::Disconnected);
                            }
                        }
                    }
                    Some(Ok(WsMessage::Close(_))) | Some(Err(_)) | None => {
                        return Ok(Ended::Disconnected)
                    }
                    Some(Ok(_)) => {}
                },
                _ = ticks.edit.tick(), if synced && typing => {
                    if !self.edit(&mut ftx).await {
                        return Ok(Ended::Disconnected);
                    }
                }
                _ = ticks.comment.tick(), if synced && typing && commenter => {
                    if !self.comment(&mut ftx).await {
                        return Ok(Ended::Disconnected);
                    }
                }
                _ = ticks.chat.tick(), if synced && typing => self.chat(),
                _ = sleep_until(self.sh.end) => {
                    let _ = ftx.send(WsMessage::Close(None)).await;
                    let _ = ptx.send(WsMessage::Close(None)).await;
                    return Ok(Ended::Done);
                }
            }
        }
    }
}

struct Ticks {
    edit: tokio::time::Interval,
    comment: tokio::time::Interval,
    chat: tokio::time::Interval,
}

/// SSE stream of the project tab: drained, `chat` events counted.
async fn sse(api: Api, project: String, sh: Arc<Shared>) {
    let Ok(res) = api
        .request(reqwest::Method::GET, &format!("/events?project={project}"))
        .send()
        .await
    else {
        sh.stats.lock().unwrap().http("events", 0.0, false);
        return;
    };
    if !res.status().is_success() {
        sh.stats.lock().unwrap().http("events", 0.0, false);
        return;
    }
    let mut body = res.bytes_stream();
    while let Some(Ok(chunk)) = body.next().await {
        let n = chunk.windows(11).filter(|w| w == b"event: chat").count() as u64;
        if n > 0 {
            sh.stats.lock().unwrap().chat_events += n;
        }
    }
}

/// One simulated browser. Returns the number of edits it sent.
async fn client(
    index: u32,
    email: String,
    project: String,
    sh: Arc<Shared>,
    delay: Duration,
) -> Result<Finished, String> {
    tokio::time::sleep(delay).await;
    let mut api = Api::new(&sh.origin);
    let start = Instant::now();
    let state = api.login(&email, &sh.password).await;
    let user = {
        let mut stats = sh.stats.lock().unwrap();
        stats.login.push(ms(start));
        match state {
            Ok(s) => s["user"].clone(),
            Err(e) => {
                stats
                    .http_errors
                    .entry("login")
                    .and_modify(|n| *n += 1)
                    .or_insert(1);
                return Err(e);
            }
        }
    };
    let mut c = Client {
        index,
        project: project.clone(),
        api: api.clone(),
        user,
        sh: sh.clone(),
        rng: Rng::new(u64::from(index) + 1),
        file_doc: new_doc(),
        project_doc: new_doc(),
        seen: HashSet::new(),
        seq: 0,
        comments: 0,
        awareness_clock: 0,
        edits_sent: 0,
    };
    // What the project page loads first.
    c.rest(
        "files",
        reqwest::Method::GET,
        &format!("/projects/{project}/files"),
        None,
    )
    .await;
    c.rest(
        "file_get",
        reqwest::Method::GET,
        &format!("/projects/{project}/file?path=main.typ"),
        None,
    )
    .await;
    c.rest(
        "chat_list",
        reqwest::Method::GET,
        &format!("/projects/{project}/chat?limit=50"),
        None,
    )
    .await;
    let events = tokio::spawn(sse(api, project, sh.clone()));

    let now = TInstant::now();
    let mut ticks = Ticks {
        edit: interval_at(now + c.rng.duration(sh.edit_interval), sh.edit_interval),
        comment: interval_at(
            now + sh.comment_interval / 2 + c.rng.duration(sh.comment_interval),
            sh.comment_interval,
        ),
        chat: interval_at(now + c.rng.duration(sh.chat_interval * 2), sh.chat_interval),
    };
    for t in [&mut ticks.edit, &mut ticks.comment, &mut ticks.chat] {
        t.set_missed_tick_behavior(MissedTickBehavior::Delay);
    }
    let mut result = Ok(());
    while TInstant::now() < sh.end {
        match c.session(&mut ticks).await {
            Ok(Ended::Done) => break,
            Ok(Ended::Disconnected) => sh.stats.lock().unwrap().disconnects += 1,
            Err(e) => {
                sh.stats.lock().unwrap().ws_connect_errors += 1;
                result = Err(e);
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
        }
    }
    events.abort();
    // A client that reconnected and finished counts as fine.
    if TInstant::now() >= sh.end {
        result = Ok(());
    }
    let text = {
        let t = c.file_doc.get_or_insert_text("text");
        t.get_string(&c.file_doc.transact())
    };
    result.map(|()| Finished {
        index,
        edits_sent: c.edits_sent,
        seq: c.seq,
        seen: c.seen,
        text,
    })
}

/// What a client knows at the end, for the delivery check.
struct Finished {
    index: u32,
    edits_sent: u64,
    /// Markers `1..=seq` were typed (the last one may not have been sent).
    seq: u32,
    seen: HashSet<(u32, u32)>,
    text: String,
}

/// Sightings that never happened, split into markers that a later insert broke apart (no
/// longer intact in the final text of their author: a measurement artifact) and intact ones
/// (an update that did not arrive).
fn missing_sightings(per_project: &HashMap<usize, Vec<Finished>>) -> (u64, u64) {
    let (mut broken, mut intact) = (0, 0);
    for clients in per_project.values() {
        for author in clients {
            for seq in 1..=author.seq.min(author.edits_sent as u32) {
                let marker = (author.index, seq);
                let missed = clients
                    .iter()
                    .filter(|c| c.index != author.index && !c.seen.contains(&marker))
                    .count() as u64;
                if missed == 0 {
                    continue;
                }
                if author
                    .text
                    .contains(&format!("{{{}:{}}}", author.index, seq))
                {
                    intact += missed;
                } else {
                    broken += missed;
                }
            }
        }
    }
    (broken, intact)
}

/// Gauges and counters of the server's `/metrics`, scraped every `every` until `end`.
async fn sampler(
    origin: String,
    every: Duration,
    end: TInstant,
) -> Vec<(f64, HashMap<String, f64>)> {
    let http = reqwest::Client::new();
    let url = format!("{origin}/api/v1/metrics");
    let start = Instant::now();
    let mut samples = Vec::new();
    let mut tick = tokio::time::interval(every);
    let mut last_print = -10.0;
    while TInstant::now() < end {
        tick.tick().await;
        let Ok(res) = http.get(&url).send().await else {
            continue;
        };
        if !res.status().is_success() {
            eprintln!("metrics: {}", res.status());
            continue;
        }
        let Ok(text) = res.text().await else { continue };
        let values: HashMap<String, f64> = text
            .lines()
            .filter(|l| !l.starts_with('#'))
            .filter_map(|l| {
                let (name, value) = l.rsplit_once(' ')?;
                Some((name.to_owned(), value.parse().ok()?))
            })
            .collect();
        let t = start.elapsed().as_secs_f64();
        if t - last_print >= 10.0 {
            last_print = t;
            let g = |k: &str| values.get(k).copied().unwrap_or(f64::NAN);
            eprintln!(
                "[{t:>5.0}s] ws={} sse={} projects={} db={}/{} idle 2xx={} 4xx={} 5xx={}",
                g("quire_ws_connections"),
                g("quire_sse_streams"),
                g("quire_projects_loaded"),
                g("quire_db_pool_size"),
                g("quire_db_pool_idle"),
                g("quire_http_requests_total{class=\"2xx\"}"),
                g("quire_http_requests_total{class=\"4xx\"}"),
                g("quire_http_requests_total{class=\"5xx\"}"),
            );
        }
        samples.push((t, values));
    }
    samples
}

fn server_summary(samples: &[(f64, HashMap<String, f64>)]) -> Value {
    let peak = |k: &str| {
        samples
            .iter()
            .filter_map(|(_, v)| v.get(k).copied())
            .fold(None, |m: Option<f64>, x| Some(m.map_or(x, |m| m.max(x))))
    };
    let delta = |k: &str| match (samples.first(), samples.last()) {
        (Some((_, a)), Some((_, b))) => Some(b.get(k)? - a.get(k)?),
        _ => None,
    };
    let count = delta("quire_http_request_duration_seconds_count");
    let sum = delta("quire_http_request_duration_seconds_sum");
    let mean_ms = match (count, sum) {
        (Some(c), Some(s)) if c > 0.0 => Some((s / c * 1e4).round() / 10.0),
        _ => None,
    };
    json!({
        "samples": samples.len(),
        "peakWsConnections": peak("quire_ws_connections"),
        "peakSseStreams": peak("quire_sse_streams"),
        "peakProjectsLoaded": peak("quire_projects_loaded"),
        "peakDbPoolSize": peak("quire_db_pool_size"),
        "peakResidentBytes": peak("quire_process_resident_bytes"),
        "requests2xx": delta("quire_http_requests_total{class=\"2xx\"}"),
        "requests4xx": delta("quire_http_requests_total{class=\"4xx\"}"),
        "requests5xx": delta("quire_http_requests_total{class=\"5xx\"}"),
        "meanRequestMs": mean_ms,
    })
}

pub async fn run(args: RunArgs) -> Result<(), String> {
    let text = std::fs::read_to_string(&args.accounts)
        .map_err(|e| format!("{}: {e}", args.accounts.display()))?;
    let file: Value = serde_json::from_str(&text).map_err(|e| format!("accounts: {e}"))?;
    let users: Vec<String> = file["users"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|u| u["email"].as_str().map(str::to_owned))
        .collect();
    let projects: Vec<String> = file["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["id"].as_str().map(str::to_owned))
        .collect();
    if users.is_empty() || projects.is_empty() {
        return Err("accounts file without users or projects (run setup)".into());
    }
    let origin = args.origin.trim_end_matches('/').to_owned();
    let start = TInstant::now();
    let edit_end = start + args.ramp + args.duration;
    let end = edit_end + args.grace;
    let sh = Arc::new(Shared {
        origin: origin.clone(),
        password: file["password"]
            .as_str()
            .unwrap_or(crate::setup::PASSWORD)
            .to_owned(),
        edit_interval: args.edit_interval,
        comment_every: args.comment_every,
        comment_interval: args.comment_interval,
        chat_interval: args.chat_interval,
        sent: Mutex::new(HashMap::new()),
        stats: Mutex::new(Stats::default()),
        edit_end,
        end,
    });
    eprintln!(
        "run: {} clients, {} projects, {} s typing (+{} s ramp-up), one edit per {} ms",
        args.clients,
        projects.len().min(args.clients),
        args.duration.as_secs(),
        args.ramp.as_secs(),
        args.edit_interval.as_millis()
    );
    let sampler = tokio::spawn(sampler(
        origin.clone(),
        args.sample_interval,
        end + Duration::from_secs(1),
    ));

    let mut tasks = tokio::task::JoinSet::new();
    for i in 0..args.clients {
        let user = i % users.len();
        let project = user % projects.len();
        let delay = args.ramp.mul_f64(i as f64 / args.clients as f64);
        let fut = client(
            i as u32,
            users[user].clone(),
            projects[project].clone(),
            sh.clone(),
            delay,
        );
        tasks.spawn(async move { (project, fut.await) });
    }
    let mut per_project: HashMap<usize, Vec<Finished>> = HashMap::new();
    while let Some(joined) = tasks.join_next().await {
        match joined {
            Ok((project, Ok(f))) => per_project.entry(project).or_default().push(f),
            Ok((_, Err(e))) => sh.stats.lock().unwrap().client_errors.push(e),
            Err(e) => sh.stats.lock().unwrap().client_errors.push(e.to_string()),
        }
    }
    let samples = sampler.await.unwrap_or_default();
    let wall = start.elapsed().as_secs_f64();

    let mut stats = sh.stats.lock().unwrap();
    for clients in per_project.values() {
        let others = clients.len().saturating_sub(1) as u64;
        let sent: u64 = clients.iter().map(|c| c.edits_sent).sum();
        stats.edits_sent += sent;
        stats.edits_expected += sent * others;
    }
    (stats.missing_broken, stats.missing_intact) = missing_sightings(&per_project);
    let summary = json!({
        "config": {
            "clients": args.clients,
            "projects": projects.len().min(args.clients),
            "durationS": args.duration.as_secs(),
            "rampS": args.ramp.as_secs(),
            "editIntervalMs": args.edit_interval.as_millis() as u64,
            "commentEvery": args.comment_every,
            "chatIntervalS": args.chat_interval.as_secs(),
        },
        "wallS": (wall * 10.0).round() / 10.0,
        "clientsCompleted": per_project.values().map(Vec::len).sum::<usize>(),
        "client": stats.to_json(),
        "server": server_summary(&samples),
    });
    println!();
    print_table(&summary["client"]);
    let c = &summary["client"];
    println!(
        "edits sent {}; sightings live {} + at sync {} of {} possible (missing {}: marker \
         broken by a later insert {}, intact {}); comments {}; chat posts {} (SSE chat events {})",
        c["editsSent"],
        c["editsSeen"],
        c["editsSeenAtSync"],
        c["editsExpected"],
        c["editsMissing"],
        c["editsMissingBrokenMarker"],
        c["editsMissingIntactMarker"],
        c["comments"],
        c["chats"],
        c["chatEventsReceived"]
    );
    println!(
        "errors: http {} ws connect {} disconnects {} failed clients {}",
        c["httpErrors"], c["wsConnectErrors"], c["disconnects"], c["clientErrors"]
    );
    println!("server: {}", summary["server"]);
    println!("SUMMARY_JSON {summary}");
    if let Some(path) = &args.summary_out {
        std::fs::write(path, serde_json::to_vec_pretty(&summary).unwrap())
            .map_err(|e| format!("{}: {e}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn markers_are_found_once_and_not_own() {
        let mut seen = HashSet::new();
        let found = new_markers("= Doc {1:2} x{3:4} {5:x} {7:1", 7, &mut seen);
        assert_eq!(found, [(1, 2), (3, 4)]);
        assert!(new_markers("{1:2} {9:9}", 9, &mut seen).is_empty());
    }
}
