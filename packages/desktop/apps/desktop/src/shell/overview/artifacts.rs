//! What a project's sessions made: the images and documents they show, and the pages they
//! published. Both listings are experimental server routes; one that is off or fails lists
//! nothing, and the overview leaves the space out.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_search::query::percent_encode;
use rustc_hash::FxHashSet;

use super::groups::{self, Group};
use crate::App;
use crate::servers::runtime;
use crate::shell::navigation::view_model::ViewInput;

static ARTIFACTS: Slot<State> = Slot::new();

/// The project's most recent sessions whose files are read, how many files of each are asked for,
/// and how many are kept.
const SESSIONS: usize = 12;
const ASKED: usize = 24;
const KEPT: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    Image,
    Document,
    /// Published: `source` is its address.
    Page,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(super) struct Artifact {
    pub session: Box<str>,
    pub kind: Kind,
    pub name: Box<str>,
    /// Its path on the server's machine, or a page's address.
    pub source: Box<str>,
    /// When it was made or last published, epoch ms.
    pub time: i64,
}

#[derive(Default)]
struct State {
    ticket: u64,
    phase: Phase,
    /// The session list the listing was last checked against: while it stands, a tick has nothing
    /// to compare.
    checked: RefCell<Weak<ViewInput>>,
}

#[derive(Default)]
enum Phase {
    #[default]
    Idle,
    /// Reading `Key`'s, with the same project's last listing still shown.
    Reading(Key, Vec<Artifact>),
    Ready(Key, Vec<Artifact>),
}

struct Key {
    server: ServerKey,
    project: Box<str>,
    /// The sessions read with their last activity, so a finished turn reads again.
    sessions: Vec<(Box<str>, i64)>,
}

enum Event {
    Show(Key),
    Loaded(u64, Vec<Artifact>),
    Leave,
}

impl State {
    /// Only `Show` starts a read; it returns the read's ticket, and an older read's rows are dropped.
    fn step(&mut self, event: Event) -> Option<u64> {
        match event {
            Event::Leave => self.phase = Phase::Idle,
            Event::Show(key) => {
                let shown = match std::mem::take(&mut self.phase) {
                    Phase::Reading(old, rows) | Phase::Ready(old, rows) if old.server == key.server && old.project == key.project => rows,
                    _ => Vec::new(),
                };
                self.ticket = self.ticket.wrapping_add(1);
                self.phase = Phase::Reading(key, shown);
                return Some(self.ticket);
            }
            Event::Loaded(ticket, rows) if ticket == self.ticket => {
                self.phase = match std::mem::take(&mut self.phase) {
                    Phase::Reading(key, _) => Phase::Ready(key, rows),
                    other => other,
                };
            }
            Event::Loaded(..) => {}
        }
        None
    }

    fn key(&self) -> Option<&Key> {
        match &self.phase {
            Phase::Idle => None,
            Phase::Reading(key, _) | Phase::Ready(key, _) => Some(key),
        }
    }
}

/// Heap bytes of the listing, for the memory breakdown.
#[cfg(feature = "perf-monitor")]
pub(crate) fn estimated_bytes(app: &App) -> usize {
    let Some(state) = app.kernel.slots.try_untracked(&ARTIFACTS) else { return 0 };
    let (Phase::Reading(key, rows) | Phase::Ready(key, rows)) = &state.phase else { return 0 };
    let sessions = key.sessions.capacity() * size_of::<(Box<str>, i64)>() + key.sessions.iter().map(|(id, _)| id.len()).sum::<usize>();
    let words = rows.iter().map(|r| r.session.len() + r.name.len() + r.source.len()).sum::<usize>();
    key.project.len() + sessions + rows.capacity() * size_of::<Artifact>() + words
}

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&ARTIFACTS);
    builder.schedule(crate::tick::stage::DERIVE_TIMELINE, "overview.artifacts", |s, _, _| {
        poll(s);
        false
    });
}

/// `project`'s artifacts, newest first.
pub(super) fn of<'a>(s: &'a App, server: &ServerKey, project: &str) -> &'a [Artifact] {
    match &s.kernel.slots.get(&ARTIFACTS).phase {
        Phase::Reading(key, rows) | Phase::Ready(key, rows) if key.server == *server && &*key.project == project => rows,
        _ => &[],
    }
}

fn poll(s: &mut App) {
    // Every tick comes here, so the closed overview costs one look at the route.
    let shown = s.home_shown().then(|| super::overview(s)).flatten();
    let state = s.kernel.slots.untracked(&ARTIFACTS);
    // Only the active server can be asked.
    let Some(o) = shown.filter(|o| o.server == *runtime::active(s) && s.live_server_ref().is_some()) else {
        if state.key().is_some() {
            s.kernel.slots.get_mut(&ARTIFACTS).step(Event::Leave);
        }
        return;
    };
    let held = state.key().filter(|k| o.is(&k.server, &k.project));
    let (input, _) = crate::shell::navigation::cached_view(s);
    if held.is_some() && std::ptr::eq(state.checked.borrow().as_ptr(), Rc::as_ptr(&input)) {
        return;
    }
    let key = wanted(&input, o);
    *state.checked.borrow_mut() = Rc::downgrade(&input);
    if held.is_some_and(|k| k.sessions == key.sessions) {
        return;
    }
    let sessions: Vec<Box<str>> = key.sessions.iter().map(|(id, _)| id.clone()).collect();
    let Some(ticket) = s.kernel.slots.get_mut(&ARTIFACTS).step(Event::Show(key)) else { return };
    s.job_async(move |srv| async move {
        let rows = load(&srv, &sessions).await;
        Box::new(move |s: &mut App, _: &mut rune::Tx| {
            s.kernel.slots.get_mut(&ARTIFACTS).step(Event::Loaded(ticket, rows));
        }) as crate::jobs::Apply
    });
}

fn wanted(input: &ViewInput, o: &super::Overview) -> Key {
    let sessions = groups::entries(input, o)
        .into_iter()
        // A working session's activity moves with every step: it is read once it stops.
        .map(|e| (Box::from(&*e.session.id), if e.group == Group::Working { 0 } else { e.session.activity }))
        .take(SESSIONS)
        .collect();
    Key { server: o.server.clone(), project: o.project.clone(), sessions }
}

async fn load(server: &Server, sessions: &[Box<str>]) -> Vec<Artifact> {
    let mut rows = Vec::new();
    for session in sessions {
        let id = percent_encode(session);
        let url = format!("/api/experimental/session/{id}/asset?type=image&type=document&order=desc&distinct=true&limit={ASKED}");
        // Off for one session is off for all.
        let Ok(page) = server.get(&url).await else { break };
        rows.extend(page["data"].as_array().into_iter().flatten().filter_map(|row| file(session, row)).take(KEPT));
    }
    for session in sessions {
        let Ok(page) = server.get(&format!("/api/experimental/artifacts?sessionID={}", percent_encode(session))).await else { break };
        for row in page["data"].as_array().into_iter().flatten() {
            let (Some(title), Some(url)) = (row["title"].as_str(), row["url"].as_str()) else { continue };
            rows.push(Artifact {
                session: session.clone(),
                kind: Kind::Page,
                name: title.into(),
                source: url.into(),
                time: millis(&row["time"]["updated"]),
            });
        }
    }
    rows.sort_by(|a, b| b.time.cmp(&a.time).then_with(|| a.source.cmp(&b.source)));
    let mut seen = FxHashSet::default();
    rows.retain(|r| seen.insert((r.session.clone(), r.source.clone())));
    rows
}

fn file(session: &str, row: &serde_json::Value) -> Option<Artifact> {
    // A path from another machine must not be read on the active server.
    if row["environmentID"].as_str() != Some("local") {
        return None;
    }
    // What the person attached and what the session only read, it didn't make.
    if row["source"].as_str() == Some("user") || row["id"].as_str().is_some_and(|id| id.contains(":read:")) {
        return None;
    }
    let path = row["path"].as_str().filter(|p| !p.is_empty())?;
    let kind = match row["type"].as_str()? {
        "image" => Kind::Image,
        "document" => Kind::Document,
        _ => return None,
    };
    let name = row["name"].as_str().filter(|n| !n.is_empty()).unwrap_or_else(|| opencode_kit::path::basename(path));
    Some(Artifact { session: session.into(), kind, name: name.into(), source: path.into(), time: millis(&row["time"]["created"]) })
}

fn millis(v: &serde_json::Value) -> i64 {
    v.as_f64().map_or(0, |ms| ms as i64)
}
