//! Fork-only. The open session's task checklist, kept by the server (`opencode.checklist`,
//! `packages/core/src/plugin/checklist.ts`) from what the agent really does. It is read when a
//! session opens and after a reconnect; the server's `changed` events carry every later state.
//! A server without the checklist answers with an error, and the todo pill stays in charge.

mod card;

use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::client::Server;
use opencode_kit::servers::ServerKey;
use opencode_search::query::percent_encode;
use rune::Tx;
use serde_json::{Value, json};

pub(crate) use card::view;

use crate::App;
use crate::servers::runtime;

pub(crate) static CHECKLIST: Slot<State> = Slot::new();

/// The event the server sends on every change.
const CHANGED: &str = "rpc.opencode.checklist.changed";

/// Checklists kept for sessions opened lately, so switching back shows one at once.
const KEPT: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    Pending,
    InProgress,
    Completed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Phase {
    Running,
    /// The chat waits on work it left running.
    Background,
    Stopped,
}

#[derive(Debug, PartialEq, Eq)]
struct Step {
    content: Box<str>,
    status: Status,
}

/// What the session is doing now: its call's own description, or what the call works on.
#[derive(Debug, PartialEq, Eq)]
struct Activity {
    tool: Box<str>,
    detail: Option<Box<str>>,
    described: bool,
    started: i64,
}

#[derive(Debug, PartialEq, Eq)]
struct Checklist {
    title: Option<Box<str>>,
    steps: Vec<Step>,
    phase: Phase,
    activity: Option<Activity>,
}

impl Checklist {
    fn parse(v: &Value) -> Option<Self> {
        let steps: Vec<Step> = v["steps"].as_array()?.iter().filter_map(Step::parse).collect();
        if steps.is_empty() {
            return None;
        }
        Some(Self {
            title: v["title"].as_str().map(Box::from),
            steps,
            phase: match v["phase"].as_str() {
                Some("running") => Phase::Running,
                Some("background") => Phase::Background,
                _ => Phase::Stopped,
            },
            activity: Activity::parse(&v["activity"]),
        })
    }

    fn done(&self) -> usize {
        self.steps.iter().filter(|s| s.status == Status::Completed).count()
    }

    fn finished(&self) -> bool {
        self.steps.iter().all(|s| matches!(s.status, Status::Completed | Status::Cancelled))
    }

    #[cfg(feature = "perf-monitor")]
    fn bytes(&self) -> usize {
        let steps = self.steps.iter().map(|s| s.content.len()).sum::<usize>();
        let activity = self.activity.as_ref().map_or(0, |a| a.tool.len() + a.detail.as_ref().map_or(0, |d| d.len()));
        self.steps.capacity() * size_of::<Step>() + steps + activity + self.title.as_ref().map_or(0, |t| t.len())
    }
}

impl Step {
    fn parse(v: &Value) -> Option<Self> {
        Some(Self {
            content: v["content"].as_str().filter(|c| !c.is_empty())?.into(),
            status: match v["status"].as_str() {
                Some("in_progress") => Status::InProgress,
                Some("completed") => Status::Completed,
                Some("cancelled") => Status::Cancelled,
                _ => Status::Pending,
            },
        })
    }
}

impl Activity {
    fn parse(v: &Value) -> Option<Self> {
        Some(Self {
            tool: v["tool"].as_str()?.into(),
            detail: v["detail"].as_str().map(Box::from),
            described: v["described"].as_bool().unwrap_or(false),
            started: v["started"].as_i64()?,
        })
    }
}

struct Key {
    server: ServerKey,
    session: Box<str>,
}

impl Key {
    fn is(&self, server: &ServerKey, session: &str) -> bool {
        runtime::same_peer_key(&self.server, server) && &*self.session == session
    }
}

#[derive(Default)]
enum Reading {
    /// Nothing open, or the open session's checklist has to be read again.
    #[default]
    Idle,
    Asked(Key),
    Known(Key),
}

/// How much of the card shows. A new session starts at `Auto`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Shape {
    /// Every step while work is left, and the title alone once all are done.
    #[default]
    Auto,
    Open,
    Folded,
}

#[derive(Default)]
pub(crate) struct State {
    ticket: u64,
    reading: Reading,
    shape: Shape,
    /// The step in progress that the card last scrolled to.
    followed: Option<usize>,
    /// Latest first.
    kept: Vec<(Key, Checklist)>,
}

enum Event<'a> {
    Show(&'a ServerKey, &'a str),
    Loaded(u64, Option<Checklist>),
    Changed(&'a ServerKey, &'a str, Option<Checklist>),
    /// Events may have been missed.
    Reconnected,
    Leave,
    Shape(Shape),
    Follow(Option<usize>),
}

impl State {
    /// Only `Show` starts a read; it returns the read's ticket.
    fn step(&mut self, event: Event<'_>) -> Option<u64> {
        match event {
            Event::Leave => {
                self.reading = Reading::Idle;
                self.shape = Shape::Auto;
                self.followed = None;
            }
            Event::Reconnected => self.reading = Reading::Idle,
            Event::Shape(shape) => {
                self.shape = shape;
                self.followed = None;
            }
            Event::Follow(step) => self.followed = step,
            Event::Show(server, session) => {
                if self.key().is_some_and(|k| !k.is(server, session)) {
                    self.shape = Shape::Auto;
                    self.followed = None;
                }
                self.ticket = self.ticket.wrapping_add(1);
                self.reading = Reading::Asked(Key { server: server.clone(), session: session.into() });
                return Some(self.ticket);
            }
            Event::Loaded(ticket, checklist) => {
                if ticket != self.ticket {
                    return None;
                }
                match std::mem::take(&mut self.reading) {
                    Reading::Asked(key) => {
                        self.keep(&key.server, &key.session, checklist);
                        self.reading = Reading::Known(key);
                    }
                    // An event answered first, and is at least as new.
                    other => self.reading = other,
                }
            }
            Event::Changed(server, session, checklist) => {
                self.reading = match std::mem::take(&mut self.reading) {
                    Reading::Asked(key) if key.is(server, session) => Reading::Known(key),
                    other => other,
                };
                // Another session's is read when it opens, unless an old one is held.
                if self.key().is_some_and(|k| k.is(server, session)) || self.kept(server, session).is_some() {
                    self.keep(server, session, checklist);
                }
            }
        }
        None
    }

    fn key(&self) -> Option<&Key> {
        match &self.reading {
            Reading::Idle => None,
            Reading::Asked(key) | Reading::Known(key) => Some(key),
        }
    }

    fn kept(&self, server: &ServerKey, session: &str) -> Option<&Checklist> {
        self.kept.iter().find(|(k, _)| k.is(server, session)).map(|(_, c)| c)
    }

    fn keep(&mut self, server: &ServerKey, session: &str, checklist: Option<Checklist>) {
        self.kept.retain(|(k, _)| !k.is(server, session));
        if let Some(checklist) = checklist {
            self.kept.truncate(KEPT - 1);
            self.kept.insert(0, (Key { server: server.clone(), session: session.into() }, checklist));
        }
        self.kept.shrink_to(KEPT / 4);
    }

    /// Whether every step shows.
    fn open(&self, checklist: &Checklist) -> bool {
        match self.shape {
            Shape::Auto => !(checklist.finished() && checklist.phase == Phase::Stopped),
            Shape::Open => true,
            Shape::Folded => false,
        }
    }
}

/// Heap bytes held, for the memory breakdown.
#[cfg(feature = "perf-monitor")]
pub(crate) fn estimated_bytes(app: &App) -> usize {
    app.kernel.slots.try_untracked(&CHECKLIST).map_or(0, |state| {
        state.kept.capacity() * size_of::<(Key, Checklist)>()
            + state.kept.iter().map(|(k, c)| k.session.len() + c.bytes()).sum::<usize>()
    })
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&CHECKLIST);
    builder.schedule(crate::tick::stage::DERIVE_TIMELINE, "checklist.poll", |s, _, tx| {
        poll(s);
        follow(s, tx);
        false
    });
}

/// Whether session `id` has a checklist, which takes the todo pill's place.
pub(crate) fn shows(s: &App, id: &str) -> bool {
    of(s, id).is_some()
}

fn of<'a>(s: &'a App, id: &str) -> Option<&'a Checklist> {
    s.kernel.slots.get(&CHECKLIST).kept(runtime::active(s), id)
}

/// Takes the active server's `changed` event. True when the open session's card changed.
pub(crate) fn on_event(s: &mut App, ty: &str, data: &Value) -> bool {
    if ty != CHANGED {
        return false;
    }
    let Some(session) = data["sessionID"].as_str() else { return false };
    let server = runtime::active(s).clone();
    let next = Checklist::parse(&data["checklist"]);
    let shown = s.active_session_id() == Some(session);
    let state = s.kernel.slots.untracked(&CHECKLIST);
    if matches!(state.reading, Reading::Known(_)) && state.kept(&server, session) == next.as_ref() {
        return false;
    }
    s.kernel.slots.get_mut(&CHECKLIST).step(Event::Changed(&server, session, next));
    shown
}

/// The active server's stream came back.
pub(crate) fn reconnected(s: &mut App) {
    s.kernel.slots.get_mut(&CHECKLIST).step(Event::Reconnected);
}

fn poll(s: &mut App) {
    let state = s.kernel.slots.untracked(&CHECKLIST);
    let shown = s
        .active_session_id()
        .filter(|_| s.live_server_ref().is_some())
        .and_then(|id| s.session_untracked(id))
        .filter(|info| !info.is_helper());
    let Some(info) = shown else {
        if state.key().is_some() {
            s.kernel.slots.get_mut(&CHECKLIST).step(Event::Leave);
        }
        return;
    };
    let server = runtime::active(s);
    if state.key().is_some_and(|k| k.is(server, &info.id)) {
        return;
    }
    let (server, session, directory) = (server.clone(), info.id.to_string(), info.directory.to_string());
    let Some(ticket) = s.kernel.slots.get_mut(&CHECKLIST).step(Event::Show(&server, &session)) else { return };
    s.job_async(move |srv| async move {
        let checklist = load(&srv, &session, &directory).await;
        Box::new(move |s: &mut App, _: &mut Tx| {
            s.kernel.slots.get_mut(&CHECKLIST).step(Event::Loaded(ticket, checklist));
        }) as crate::jobs::Apply
    });
}

/// Keeps the step in progress in view when the steps scroll.
fn follow(s: &mut App, tx: &mut Tx) {
    let state = s.kernel.slots.untracked(&CHECKLIST);
    let Some(key) = state.key() else { return };
    let current = state
        .kept(&key.server, &key.session)
        .filter(|list| state.open(list))
        .and_then(|list| list.steps.iter().position(|step| step.status == Status::InProgress));
    if current == state.followed {
        return;
    }
    let scope = card::key(&key.session);
    s.kernel.slots.get_mut(&CHECKLIST).step(Event::Follow(current));
    if let Some(step) = current {
        tx.scroll_center_unless_visible_in(scope, card::step_key(step));
    }
}

async fn load(server: &Server, session: &str, directory: &str) -> Option<Checklist> {
    let path = format!("/api/rpc/opencode.checklist/get?location%5Bdirectory%5D={}", percent_encode(directory));
    let mut wait = std::time::Duration::from_millis(250);
    // A server that is still loading its plugins answers 503.
    for _ in 0..5 {
        match server.write("POST", &path, Some(json!({ "input": { "sessionID": session } }))).await {
            Ok(answer) => return Checklist::parse(&answer["output"]),
            Err(e) if e.status() == Some(503) => opencode_kit::async_task::sleep_async(wait).await,
            Err(_) => return None,
        }
        wait *= 2;
    }
    None
}

/// Shows `checklist`, as the server sends it, on session `id` (the storybook has no server).
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(crate) fn show(s: &mut App, id: &str, checklist: &Value) {
    let server = runtime::active(s).clone();
    s.kernel.slots.get_mut(&CHECKLIST).keep(&server, id, Checklist::parse(checklist));
}

/// How many of session `id`'s steps are done.
#[cfg(all(not(target_arch = "wasm32"), feature = "stories"))]
pub(crate) fn done(s: &App, id: &str) -> usize {
    of(s, id).map_or(0, Checklist::done)
}
