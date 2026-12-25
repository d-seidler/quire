//! Checks of document updates in `file:` rooms (security findings S-13 and S-14).
//!
//! An [`Access::Review`] connection may only suggest and comment; an [`Access::Edit`] connection
//! may change the text freely. Both write comments, replies and suggestion items only under their
//! own author: `u:<account>` (the connection's user id) or `ai:*` (the AI working through that
//! connection). Schema: `frontend/ui/src/collab/types.ts`.
//!
//! Each update is applied in a transaction with the connection as origin; the changes it makes
//! are observed and checked. A refused update is undone with an [`UndoManager`] scoped to that
//! origin and the undo is sent to everybody, so all clients converge on the server state.
//!
//! The browser writes a suggestion as two transactions (the text change, then the item that
//! describes it). A text change of a review connection that no item describes yet is therefore
//! held back (not broadcast) until the next update of that connection completes it. If that
//! update does not, or nothing follows within [`HOLD_LIMIT`], the whole batch is undone.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde_json::Value;
use yrs::sync::{Message, SyncMessage};
use yrs::types::map::MapEvent;
use yrs::types::text::TextEvent;
use yrs::types::{Delta, EntryChange};
use yrs::undo::Options as UndoOptions;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{
    Any, Assoc, ClientID, GetString, ID, IndexScope, IndexedSequence, Map, MapRef, Observable,
    Origin, Out, ReadTxn, StickyIndex, TextRef, Transact, TransactionMut, UndoManager, Update,
};

use crate::room::RoomState;

/// How long a review connection's undescribed text change is held back.
pub(crate) const HOLD_LIMIT: Duration = Duration::from_secs(2);

/// What a connection may change in the documents of its room.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Document updates are dropped (awareness is allowed).
    Read,
    /// `review` role: in `file:` rooms only own suggestions, own comments and replies, and
    /// resolving comments; nothing in the `project` room.
    Review,
    /// `edit`/`owner` role: free text and accept/reject in `file:` rooms, but comments, replies
    /// and suggestion items only under the connection's author; free writes in the `project` room.
    Edit,
    /// Unchecked writes (a single trusted user, tests).
    Write,
}

/// Who wrote the comment threads and suggestions of a document, as connection user ids
/// ([`crate::ConnInfo::user_id`]) by item id. Only items written through checked connections
/// since the room was loaded are listed.
#[derive(Debug, Clone, Default)]
pub struct Writers {
    /// `review` map: the connection that added the item or last changed it as its author.
    pub items: HashMap<String, String>,
    /// `replies` map, likewise.
    pub replies: HashMap<String, String>,
    /// The connection that resolved a comment (while it is resolved).
    pub resolved: HashMap<String, String>,
}

/// Updates of one connection that are applied but not yet accepted.
pub(crate) struct Pending {
    undo: UndoManager,
    /// Applied updates not yet sent to the other connections.
    held: Vec<Vec<u8>>,
    batch: Batch,
    pub since: Instant,
}

/// What became of a checked update.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Applied {
    Nothing,
    Accepted,
    Held,
    Reverted,
}

enum Op {
    Retain(u32),
    Insert(String),
    Delete(u32),
}

type Change = (String, Option<Value>, Option<Value>);

/// Changes observed in one transaction.
#[derive(Default)]
struct Seen {
    delta: Vec<Op>,
    /// Embeds or formatting in the text.
    odd: bool,
    review: Vec<Change>,
    replies: Vec<Change>,
}

/// The text before an update of a review connection.
struct Before {
    text: Vec<u16>,
    /// Ranges of the connection's own pending insert suggestions.
    own: Vec<(u32, u32)>,
}

/// The changes of the pending updates of one connection.
#[derive(Default)]
struct Batch {
    /// Inserted text: position of its first character and the text (review connections).
    inserted: Vec<(StickyIndex, Vec<u16>)>,
    /// Removed text outside the connection's own pending insertions, per removed range.
    removed: Vec<Vec<u16>>,
    odd: bool,
    /// Key → (value before the batch, value now); only keys whose value differs.
    review: BTreeMap<String, (Option<Value>, Option<Value>)>,
    replies: BTreeMap<String, (Option<Value>, Option<Value>)>,
}

enum Verdict {
    Ok,
    /// Text changes not described yet (wait for the connection's next update).
    Incomplete,
    Refused,
}

fn json(out: &Out) -> Value {
    match out {
        Out::Any(a) => serde_json::to_value(a).unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

fn author(v: &Value) -> Option<&str> {
    v.get("author")?.get("id")?.as_str()
}

fn kind(v: &Value) -> &str {
    v.get("kind").and_then(Value::as_str).unwrap_or("")
}

fn text16(v: &Value) -> Vec<u16> {
    v.get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .encode_utf16()
        .collect()
}

fn find(hay: &[u16], needle: &[u16]) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

/// A `Y.relativePositionToJSON` value (numbers arrive as floats).
fn sticky(v: &Value) -> Option<StickyIndex> {
    let num = |v: Option<&Value>| v?.as_f64().filter(|f| f.fract() == 0.0 && *f >= 0.0);
    let id = |v: &Value| {
        Some(ID::new(
            ClientID::new(num(v.get("client"))? as u64),
            num(v.get("clock"))? as u32,
        ))
    };
    let assoc = match v.get("assoc").and_then(Value::as_f64) {
        Some(a) if a < 0.0 => Assoc::Before,
        _ => Assoc::After,
    };
    let scope = if let Some(item) = v.get("item").filter(|x| x.is_object()) {
        IndexScope::Relative(id(item)?)
    } else if let Some(name) = v.get("tname").and_then(Value::as_str) {
        IndexScope::Root(name.into())
    } else {
        IndexScope::Nested(id(v.get("type").filter(|x| x.is_object())?)?)
    };
    Some(StickyIndex::new(scope, assoc))
}

fn map_changes(txn: &TransactionMut, e: &MapEvent) -> Vec<Change> {
    e.keys(txn)
        .iter()
        .map(|(key, change)| {
            let (old, new) = match change {
                EntryChange::Inserted(new) => (None, Some(json(new))),
                EntryChange::Updated(old, new) => (Some(json(old)), Some(json(new))),
                EntryChange::Removed(old) => (Some(json(old)), None),
            };
            (key.to_string(), old, new)
        })
        .collect()
}

fn merge(into: &mut BTreeMap<String, (Option<Value>, Option<Value>)>, changes: Vec<Change>) {
    for (key, old, new) in changes {
        let first = into.remove(&key).map_or(old, |(first, _)| first);
        if first != new {
            into.insert(key, (first, new));
        }
    }
}

impl Batch {
    fn add(&mut self, seen: Seen, before: Option<&Before>, text: &TextRef, txn: &impl ReadTxn) {
        self.odd |= seen.odd;
        if let Some(before) = before {
            let (mut old, mut new) = (0u32, 0u32);
            for op in seen.delta {
                match op {
                    Op::Retain(n) => {
                        old += n;
                        new += n;
                    }
                    Op::Insert(s) => {
                        let s: Vec<u16> = s.encode_utf16().collect();
                        match text.sticky_index(txn, new, Assoc::After) {
                            Some(at) => self.inserted.push((at, s.clone())),
                            None => self.odd = true,
                        }
                        new += s.len() as u32;
                    }
                    Op::Delete(n) => {
                        let run: Vec<u16> = (old..old + n)
                            .filter(|i| !before.own.iter().any(|&(a, b)| a <= *i && *i < b))
                            .filter_map(|i| before.text.get(i as usize).copied())
                            .collect();
                        if !run.is_empty() {
                            self.removed.push(run);
                        }
                        old += n;
                    }
                }
            }
        }
        merge(&mut self.review, seen.review);
        merge(&mut self.replies, seen.replies);
    }
}

/// The rules for one connection, read against the document after the batch.
struct Check<'a, T: ReadTxn> {
    txn: &'a T,
    me: &'a str,
    review: bool,
}

impl<T: ReadTxn> Check<'_, T> {
    fn own_id(&self, id: Option<&str>) -> bool {
        id.is_some_and(|id| id == self.me || id.starts_with("ai:"))
    }

    fn own(&self, v: &Value) -> bool {
        self.own_id(author(v))
    }

    fn pos(&self, v: &Value, key: &str) -> Option<u32> {
        Some(sticky(v.get(key)?)?.get_offset(self.txn)?.index)
    }

    fn range(&self, v: &Value) -> Option<(u32, u32)> {
        Some((self.pos(v, "start")?, self.pos(v, "end")?))
    }

    /// Like `placeItem` of the client: false for items without text or position.
    fn placeable(&self, v: &Value) -> bool {
        match kind(v) {
            "insert" => self.range(v).is_some_and(|(a, b)| a < b),
            "delete" => self.pos(v, "at").is_some() && !text16(v).is_empty(),
            "comment" => self.range(v).is_some(),
            _ => true,
        }
    }

    /// `resolvedBy`, when set or changed, names this connection (or its AI).
    fn resolved_by_ok(&self, old: Option<&Value>, v: &Value) -> bool {
        match v.get("resolvedBy") {
            None => true,
            Some(by) if old.and_then(|o| o.get("resolvedBy")) == Some(by) => true,
            Some(by) => self.own_id(by.get("id").and_then(Value::as_str)),
        }
    }

    fn verdict(&self, batch: &Batch, text: &TextRef, review_map: &MapRef) -> Verdict {
        if self.review && batch.odd {
            return Verdict::Refused;
        }
        // Ranges own insert items cover anew, text added to own delete items, own delete items
        // removed (rejected: their text must come back), own comments removed.
        let mut covered: Vec<(u32, u32)> = Vec::new();
        let mut growth: Vec<Vec<u16>> = Vec::new();
        let mut rejected: Vec<(u32, Vec<u16>)> = Vec::new();
        let mut gone: BTreeSet<&str> = BTreeSet::new();
        for (key, (old, new)) in &batch.review {
            let ok = match (old, new) {
                (None, None) => true,
                (None, Some(v)) => self.added_ok(v, &mut covered, &mut growth),
                (Some(o), None) => self.removed_ok(key, o, &mut rejected, &mut gone),
                (Some(o), Some(v)) => self.changed_ok(o, v, &mut covered, &mut growth),
            };
            if !ok {
                return Verdict::Refused;
            }
        }
        for (old, new) in batch.replies.values() {
            let ok = match (old, new) {
                (None, None) => true,
                (None, Some(v)) => self.own(v),
                // Edit+ moderate; reviewers delete their own, and the replies of a thread
                // they delete.
                (Some(o), None) => {
                    self.own(o)
                        || !self.review
                        || o.get("parent")
                            .and_then(Value::as_str)
                            .is_some_and(|p| gone.contains(p))
                }
                (Some(o), Some(v)) => self.own(o) && author(o) == author(v),
            };
            if !ok {
                return Verdict::Refused;
            }
        }
        if !self.review {
            return Verdict::Ok;
        }
        let described = !batch.review.is_empty() || !batch.replies.is_empty();
        self.text_verdict(
            batch, text, review_map, covered, growth, rejected, described,
        )
    }

    fn added_ok(
        &self,
        v: &Value,
        covered: &mut Vec<(u32, u32)>,
        growth: &mut Vec<Vec<u16>>,
    ) -> bool {
        if !self.own(v) || !self.resolved_by_ok(None, v) {
            return false;
        }
        match kind(v) {
            "insert" => {
                if self.review
                    && let Some(range) = self.range(v)
                {
                    covered.push(range);
                }
                true
            }
            "delete" => {
                if self.review {
                    growth.push(text16(v));
                }
                true
            }
            "comment" => true,
            _ => false,
        }
    }

    fn removed_ok<'k>(
        &self,
        key: &'k str,
        o: &Value,
        rejected: &mut Vec<(u32, Vec<u16>)>,
        gone: &mut BTreeSet<&'k str>,
    ) -> bool {
        if kind(o) == "comment" && self.own(o) {
            gone.insert(key);
        }
        // Items without text or position (the client prunes them).
        if !self.placeable(o) {
            return true;
        }
        if !self.review {
            return true;
        }
        match kind(o) {
            "comment" => self.own(o),
            // Rejecting an own deletion puts its text back (checked with the text).
            "delete" if self.own(o) => match self.pos(o, "at") {
                Some(at) => {
                    rejected.push((at, text16(o)));
                    true
                }
                None => false,
            },
            // An insert item whose text is still there would be accepted.
            _ => false,
        }
    }

    fn changed_ok(
        &self,
        o: &Value,
        v: &Value,
        covered: &mut Vec<(u32, u32)>,
        growth: &mut Vec<Vec<u16>>,
    ) -> bool {
        if self.own(o) && author(o) == author(v) && kind(o) == kind(v) {
            if !self.resolved_by_ok(Some(o), v) {
                return false;
            }
            if !self.review {
                return true;
            }
            match kind(v) {
                "insert" => {
                    if let Some((a, b)) = self.range(v) {
                        match self.range(o) {
                            Some((oa, ob)) if oa < ob => {
                                if a < oa {
                                    covered.push((a, oa.min(b)));
                                }
                                if b > ob {
                                    covered.push((ob.max(a), b));
                                }
                            }
                            _ => covered.push((a, b)),
                        }
                    }
                }
                "delete" => {
                    let (was, now) = (text16(o), text16(v));
                    let Some(i) = find(&now, &was) else {
                        return false;
                    };
                    growth.push([&now[..i], &now[i + was.len()..]].concat());
                }
                _ => {}
            }
            return true;
        }
        // Another author's item: resolve/reopen a comment; edit+ also keep suggestion
        // positions up to date (plain edits next to them).
        let keys: BTreeSet<&str> = match (o.as_object(), v.as_object()) {
            (Some(a), Some(b)) => a
                .keys()
                .chain(b.keys())
                .filter(|k| a.get(*k) != b.get(*k))
                .map(String::as_str)
                .collect(),
            _ => return false,
        };
        let only = |allowed: &[&str]| keys.iter().all(|k| allowed.contains(k));
        if kind(o) == "comment" && only(&["resolved", "resolvedBy", "resolvedAt"]) {
            return self.resolved_by_ok(Some(o), v);
        }
        !self.review && matches!(kind(o), "insert" | "delete") && only(&["start", "end", "at"])
    }

    #[allow(clippy::too_many_arguments)]
    fn text_verdict(
        &self,
        batch: &Batch,
        text: &TextRef,
        review_map: &MapRef,
        covered: Vec<(u32, u32)>,
        mut growth: Vec<Vec<u16>>,
        rejected: Vec<(u32, Vec<u16>)>,
        described: bool,
    ) -> Verdict {
        let mut inserted: BTreeSet<u32> = BTreeSet::new();
        for (at, s) in &batch.inserted {
            if let Some(offset) = at.get_offset(self.txn) {
                inserted.extend(offset.index..offset.index + s.len() as u32);
            }
        }
        // Own insert items may only grow over text inserted now.
        if covered
            .iter()
            .any(|&(a, b)| (a..b).any(|p| !inserted.contains(&p)))
        {
            return Verdict::Refused;
        }
        let own: Vec<(u32, u32)> = review_map
            .iter(self.txn)
            .filter_map(|(_, out)| {
                let v = json(&out);
                (kind(&v) == "insert" && self.own(&v))
                    .then(|| self.range(&v))
                    .flatten()
            })
            .collect();
        let mut loose: BTreeSet<u32> = inserted
            .into_iter()
            .filter(|p| !own.iter().any(|&(a, b)| a <= *p && *p < b))
            .collect();
        if !rejected.is_empty() {
            let after: Vec<u16> = text.get_string(self.txn).encode_utf16().collect();
            for (at, t) in rejected {
                if t.is_empty() {
                    continue;
                }
                // Texts put back at the same place lie next to each other.
                let mut start = at;
                let found = loop {
                    let end = start + t.len() as u32;
                    if (start..end).all(|p| loose.contains(&p))
                        && after.get(start as usize..end as usize) == Some(&t[..])
                    {
                        break Some(start..end);
                    }
                    if !loose.contains(&start) {
                        break None;
                    }
                    start += 1;
                };
                let Some(range) = found else {
                    return Verdict::Refused;
                };
                for p in range {
                    loose.remove(&p);
                }
            }
        }
        let mut missing = false;
        for run in &batch.removed {
            let hit = growth.iter_mut().find_map(|g| find(g, run).map(|i| (g, i)));
            match hit {
                Some((g, i)) => {
                    g.drain(i..i + run.len());
                }
                None => missing = true,
            }
        }
        // Text in delete items that was not removed.
        if growth.iter().any(|g| !g.is_empty()) {
            return Verdict::Refused;
        }
        if missing || !loose.is_empty() {
            return if described {
                Verdict::Refused
            } else {
                Verdict::Incomplete
            };
        }
        Verdict::Ok
    }
}

fn update_msg(update: Vec<u8>) -> Vec<u8> {
    Message::Sync(SyncMessage::Update(update)).encode_v1()
}

impl Writers {
    fn record(&mut self, batch: &Batch, me: &str) {
        let own = |v: &Value| author(v).is_some_and(|id| id == me || id.starts_with("ai:"));
        for (key, (old, new)) in &batch.review {
            let Some(v) = new else {
                self.items.remove(key);
                self.resolved.remove(key);
                continue;
            };
            if own(v) && old.as_ref().is_none_or(|o| author(o) == author(v)) {
                self.items.insert(key.clone(), me.to_string());
            }
            let resolved = |v: Option<&Value>| {
                v.and_then(|v| v.get("resolved"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
            };
            let by = |v: Option<&Value>| v.and_then(|v| v.get("resolvedBy")).cloned();
            if !resolved(Some(v)) {
                self.resolved.remove(key);
            } else if !resolved(old.as_ref()) || by(old.as_ref()) != by(Some(v)) {
                self.resolved.insert(key.clone(), me.to_string());
            }
        }
        for (key, (_, new)) in &batch.replies {
            match new {
                None => {
                    self.replies.remove(key);
                }
                Some(v) if own(v) => {
                    self.replies.insert(key.clone(), me.to_string());
                }
                Some(_) => {}
            }
        }
    }
}

impl RoomState {
    /// Applies a document update of connection `id` (access Review or Edit, `file:` room),
    /// checks it and broadcasts, holds or reverts it.
    pub(crate) fn apply_checked(&mut self, id: u64, bytes: &[u8]) -> Applied {
        let Ok(update) = Update::decode_v1(bytes) else {
            return Applied::Nothing;
        };
        let Some(conn) = self.conns.get_mut(&id) else {
            return Applied::Nothing;
        };
        let (access, me) = (conn.access, conn.user_id.clone());
        let held = conn.pending.take();
        let doc = self.awareness.doc().clone();
        let text = doc.get_or_insert_text("text");
        let review = doc.get_or_insert_map("review");
        let replies = doc.get_or_insert_map("replies");
        let origin = Origin::from(id);
        let mut pending = held.unwrap_or_else(|| {
            let mut undo = UndoManager::with_options(UndoOptions {
                capture_timeout_millis: u64::MAX,
                ..UndoOptions::default()
            });
            undo.expand_scope(&doc, &text);
            undo.expand_scope(&doc, &review);
            undo.expand_scope(&doc, &replies);
            undo.include_origin(origin.clone());
            Pending {
                undo,
                held: Vec::new(),
                batch: Batch::default(),
                since: Instant::now(),
            }
        });
        let before = (access == Access::Review).then(|| {
            let txn = doc.transact();
            let check = Check {
                txn: &txn,
                me: &me,
                review: true,
            };
            let own = review
                .iter(&txn)
                .filter_map(|(_, out)| {
                    let v = json(&out);
                    (kind(&v) == "insert" && check.own(&v))
                        .then(|| check.range(&v))
                        .flatten()
                })
                .collect();
            Before {
                text: text.get_string(&txn).encode_utf16().collect(),
                own,
            }
        });

        let seen = Arc::new(Mutex::new(Seen::default()));
        {
            let seen = seen.clone();
            text.observe(origin.clone(), move |txn, e: &TextEvent| {
                let mut seen = seen.lock();
                for d in e.delta(txn) {
                    match d {
                        Delta::Retain(n, attrs) => {
                            seen.odd |= attrs.is_some();
                            seen.delta.push(Op::Retain(*n));
                        }
                        Delta::Inserted(Out::Any(Any::String(s)), attrs) => {
                            seen.odd |= attrs.is_some();
                            seen.delta.push(Op::Insert(s.to_string()));
                        }
                        Delta::Inserted(_, _) => {
                            seen.odd = true;
                            seen.delta.push(Op::Insert("\u{fffc}".into()));
                        }
                        Delta::Deleted(n) => seen.delta.push(Op::Delete(*n)),
                    }
                }
            });
        }
        for (map, is_review) in [(&review, true), (&replies, false)] {
            let seen = seen.clone();
            map.observe(origin.clone(), move |txn, e: &MapEvent| {
                let changes = map_changes(txn, e);
                let mut seen = seen.lock();
                if is_review {
                    seen.review.extend(changes);
                } else {
                    seen.replies.extend(changes);
                }
            });
        }
        let changed = {
            let mut txn = doc.transact_mut_with(origin.clone());
            txn.apply_update(update).is_ok() && txn.has_changes()
        };
        text.unobserve(origin.clone());
        review.unobserve(origin.clone());
        replies.unobserve(origin);
        let seen = std::mem::take(&mut *seen.lock());

        if !changed {
            if !pending.held.is_empty()
                && let Some(conn) = self.conns.get_mut(&id)
            {
                conn.pending = Some(pending);
            }
            return Applied::Nothing;
        }
        pending.held.push(bytes.to_vec());
        let verdict = {
            let txn = doc.transact();
            pending.batch.add(seen, before.as_ref(), &text, &txn);
            Check {
                txn: &txn,
                me: &me,
                review: access == Access::Review,
            }
            .verdict(&pending.batch, &text, &review)
        };
        match verdict {
            Verdict::Ok => {
                for update in std::mem::take(&mut pending.held) {
                    self.broadcast(Some(id), &update_msg(update));
                }
                self.writers.record(&pending.batch, &me);
                Applied::Accepted
            }
            Verdict::Incomplete => {
                if let Some(conn) = self.conns.get_mut(&id) {
                    conn.pending = Some(pending);
                }
                Applied::Held
            }
            Verdict::Refused => {
                self.revert(pending);
                Applied::Reverted
            }
        }
    }

    /// Undoes `pending` and sends its updates together with the undo to every connection.
    pub(crate) fn revert(&mut self, mut pending: Pending) {
        let doc = self.awareness.doc().clone();
        let sv = doc.transact().state_vector();
        while pending.undo.undo_blocking() {}
        let undo = doc.transact().encode_state_as_update_v1(&sv);
        pending.held.push(undo);
        if let Ok(update) = yrs::merge_updates_v1(&pending.held) {
            self.broadcast(None, &update_msg(update));
        }
    }

    /// Reverts the held updates of connections that waited longer than `limit`; true if any.
    pub(crate) fn expire_held(&mut self, limit: Duration) -> bool {
        let stale: Vec<Pending> = self
            .conns
            .values_mut()
            .filter(|c| {
                c.pending
                    .as_ref()
                    .is_some_and(|p| p.since.elapsed() >= limit)
            })
            .filter_map(|c| c.pending.take())
            .collect();
        let any = !stale.is_empty();
        for pending in stale {
            self.revert(pending);
        }
        any
    }
}
