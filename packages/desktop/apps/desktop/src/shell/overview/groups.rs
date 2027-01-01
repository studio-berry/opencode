//! A project's sessions by state, the ones that need you first.

use std::rc::Rc;

use opencode_i18n::t;
use rustc_hash::FxHashMap;

use super::Overview;
use crate::App;
use crate::shell::navigation::model::{NavSession, Status, ViewInput};
use crate::view::status_icon::StateIcon;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Group {
    Waiting,
    Ready,
    Failed,
    Working,
    Idle,
}

impl Group {
    pub(super) const ALL: [Self; 5] = [Self::Waiting, Self::Ready, Self::Failed, Self::Working, Self::Idle];

    /// The group `n`'s own state puts it in.
    pub(super) fn of(n: &NavSession) -> Self {
        match n.status {
            Status::Approval | Status::Question => Self::Waiting,
            Status::Working => Self::Working,
            _ if n.running_children > 0 => Self::Working,
            Status::Unread => Self::Ready,
            Status::Failed => Self::Failed,
            Status::Idle => Self::Idle,
        }
    }

    pub(super) const fn bit(self) -> u8 {
        1 << self as u8
    }

    pub(super) fn icon(self) -> StateIcon {
        match self {
            Self::Waiting => StateIcon::Waiting,
            Self::Ready => StateIcon::Ready,
            Self::Failed => StateIcon::Failed,
            Self::Working => StateIcon::Working,
            Self::Idle => StateIcon::Idle,
        }
    }

    pub(super) fn title(self) -> &'static str {
        match self {
            Self::Waiting => t!("plugin.browser.prompt.tab"),
            Self::Ready => t!("rune.overview.review"),
            Self::Failed => t!("navigation.status.failed"),
            Self::Working => t!("sidebar.inbox.section.working"),
            Self::Idle => t!("rune.navigation.section.idle"),
        }
    }
}

/// A top-level session of the project, with what its subagents ask of you counted as its own.
pub(super) struct Entry {
    pub session: Rc<NavSession>,
    pub group: Group,
    /// Who asks, when the session waits: itself or one of its subagents.
    pub asks: Option<Rc<NavSession>>,
    /// Its threads, most recent first.
    pub threads: Vec<Rc<NavSession>>,
}

fn asks(status: Status) -> bool {
    matches!(status, Status::Approval | Status::Question)
}

/// The project's sessions, most recent first, less the archived and hidden ones.
pub(super) fn entries(input: &ViewInput, o: &Overview) -> Vec<Entry> {
    let of_server = || input.sessions.iter().filter(|n| n.server == o.server);
    let by_id: FxHashMap<&str, &Rc<NavSession>> = of_server().map(|n| (&*n.id, n)).collect();
    let mut asking: FxHashMap<&str, &Rc<NavSession>> = FxHashMap::default();
    for child in of_server().filter(|n| n.parent_id.is_some() && asks(n.status)) {
        let mut root = child;
        // Bounded by the list's length, so a cycle in bad data ends.
        for _ in 0..by_id.len() {
            match root.parent_id.as_deref().and_then(|id| by_id.get(id)) {
                Some(parent) => root = parent,
                None => break,
            }
        }
        asking.entry(&root.id).or_insert(child);
    }
    let mut threads: FxHashMap<&str, Vec<Rc<NavSession>>> = FxHashMap::default();
    for n in of_server().filter(|n| n.thread.is_some() && !n.archived && !n.hidden) {
        if let Some(chat) = n.parent_id.as_deref() {
            threads.entry(chat).or_default().push(Rc::clone(n));
        }
    }
    let mut out: Vec<Entry> = of_server()
        .filter(|n| n.parent_id.is_none() && !n.archived && !n.hidden && n.project_id.as_deref() == Some(&*o.project))
        .map(|n| {
            let asks = if asks(n.status) { Some(Rc::clone(n)) } else { asking.get(&*n.id).map(|c| Rc::clone(c)) };
            let group = if asks.is_some() { Group::Waiting } else { Group::of(n) };
            let mut threads = threads.remove(&*n.id).unwrap_or_default();
            threads.sort_by(|a, b| b.activity.cmp(&a.activity).then_with(|| a.key.cmp(&b.key)));
            Entry { session: Rc::clone(n), group, asks, threads }
        })
        .collect();
    out.sort_by(|a, b| b.session.activity.cmp(&a.session.activity).then_with(|| a.session.key.cmp(&b.session.key)));
    out
}

/// What the session does or wants, on one line; an idle one says nothing.
pub(super) fn line(s: &App, entry: &Entry) -> Option<String> {
    match entry.group {
        Group::Waiting => {
            let asks = entry.asks.as_ref()?;
            let fallback = if asks.status == Status::Approval {
                t!("session.timeline.status.waitingApproval")
            } else {
                t!("session.timeline.status.waitingAnswer")
            };
            // Only the active server's requests are read in full.
            let request = (asks.server == *crate::servers::runtime::active(s))
                .then(|| s.pending.iter().find(|r| r.session() == &*asks.id))
                .flatten()
                .and_then(request_text);
            Some(request.unwrap_or(fallback).to_owned())
        }
        Group::Ready => Some(t!("rune.overview.finished").to_owned()),
        Group::Failed | Group::Idle => None,
        Group::Working => {
            use crate::shell::navigation::row::AgeBucket;
            let bucket = entry.session.run_since.map(|since| AgeBucket::of(s.now_minute_ms(), since));
            Some(match bucket {
                None | Some(AgeBucket::Now) => t!("sidebar.inbox.status.working").to_owned(),
                Some(for_) => t!("sidebar.inbox.status.workingFor", duration = for_.format()),
            })
        }
    }
}

fn request_text(request: &opencode_kit::model::Pending) -> Option<&str> {
    use opencode_kit::model::Pending;
    let text = match request {
        Pending::Permission { message, .. } => message,
        Pending::Form { title, fields, .. } => {
            let first = fields.first();
            first
                .map(|f| &f.description)
                .filter(|d| !d.trim().is_empty())
                .or_else(|| first.map(|f| &f.title).filter(|t| !t.trim().is_empty()))
                .unwrap_or(title)
        }
    };
    let text = text.trim();
    (!text.is_empty()).then_some(text)
}
