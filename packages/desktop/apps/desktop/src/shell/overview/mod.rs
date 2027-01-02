//! What Home's page shows: every project's sessions (Home itself), or one project's overview, its
//! sessions grouped by state with what they made. The overview is a page of Home's route, so it
//! opens no tab, and picking a session leaves it as it leaves Home.

mod artifacts;
mod groups;
mod view;

use opencode_kernel::{KernelBuilder, Slot};
use opencode_kit::servers::ServerKey;
use rune::{TextEdit, Tx};

use crate::{App, Route};
#[cfg(feature = "perf-monitor")]
pub(crate) use artifacts::estimated_bytes;
use groups::Group;
pub(crate) use view::region;

static HOME_SHOWS: Slot<HomeShows> = Slot::new();

#[derive(Default)]
enum HomeShows {
    #[default]
    All,
    Project(Box<Overview>),
}

struct Overview {
    server: ServerKey,
    project: Box<str>,
    search: TextEdit,
    /// Which groups are folded, by [`Group::bit`].
    folded: u8,
    /// How many idle sessions are listed; Show more adds a page.
    idle_shown: usize,
}

/// Idle sessions listed at first, and added by each Show more.
const IDLE_PAGE: usize = 30;

/// Chats whose threads are read when the overview opens.
const CHATS_WITH_THREADS: usize = 8;

enum Event<'a> {
    ShowAll,
    ShowProject(&'a ServerKey, &'a str),
    Fold(Group),
    MoreIdle,
}

impl HomeShows {
    fn step(&mut self, event: Event<'_>) {
        match (event, self) {
            (Event::ShowAll, shows) => *shows = Self::All,
            (Event::ShowProject(server, project), shows) => {
                if !matches!(shows, Self::Project(o) if o.is(server, project)) {
                    *shows = Self::Project(Box::new(Overview {
                        server: server.clone(),
                        project: project.into(),
                        search: TextEdit::default(),
                        folded: 0,
                        idle_shown: IDLE_PAGE,
                    }));
                }
            }
            (Event::Fold(group), Self::Project(o)) => o.folded ^= group.bit(),
            (Event::MoreIdle, Self::Project(o)) => o.idle_shown += IDLE_PAGE,
            (Event::Fold(_) | Event::MoreIdle, Self::All) => {}
        }
    }
}

impl Overview {
    fn is(&self, server: &ServerKey, project: &str) -> bool {
        self.server == *server && &*self.project == project
    }
}

pub(crate) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&HOME_SHOWS);
    artifacts::register(builder);
}

fn overview(s: &App) -> Option<&Overview> {
    match s.kernel.slots.get(&HOME_SHOWS) {
        HomeShows::Project(o) if s.home_shown() => Some(o),
        _ => None,
    }
}

/// Whether the window shows a project's overview.
pub(crate) fn shown(s: &App) -> bool {
    overview(s).is_some()
}

/// Whether the window shows `project`'s overview.
pub(crate) fn shows(s: &App, server: &ServerKey, project: &str) -> bool {
    overview(s).is_some_and(|o| o.is(server, project))
}

/// Whether the window shows Home itself, every project's sessions.
pub(crate) fn home_active(s: &App) -> bool {
    s.home_shown() && !shown(s)
}

/// Opens `project`'s overview.
pub(crate) fn open(s: &mut App, server: &ServerKey, project: &str, tx: &mut Tx) {
    s.open_home(tx);
    s.kernel.slots.get_mut(&HOME_SHOWS).step(Event::ShowProject(server, project));
    list_threads(s, server, project);
}

/// Asks for the threads of the project's latest chats: the session list at launch holds chats only.
fn list_threads(s: &mut App, server: &ServerKey, project: &str) {
    let (input, _) = crate::shell::navigation::cached_view(s);
    let mut chats: Vec<_> = input
        .sessions
        .iter()
        .filter(|n| n.server == *server && n.parent_id.is_none() && !n.archived && n.project_id.as_deref() == Some(project))
        .collect();
    chats.sort_by_key(|n| std::cmp::Reverse(n.activity));
    crate::servers::runtime::with_server_no_snap(s, server, |s| {
        for chat in chats.iter().take(CHATS_WITH_THREADS) {
            s.list_children(&chat.id);
        }
    });
}

impl App {
    /// Home: every server's projects and their sessions by day.
    pub(crate) fn open_home(&mut self, tx: &mut Tx) {
        self.go_home(tx);
        *self.gestures.home_open = true;
        self.kernel.slots.get_mut(&HOME_SHOWS).step(Event::ShowAll);
    }

    /// Whether Home's page, Home itself or a project's overview, is what the window shows.
    pub(crate) fn home_shown(&self) -> bool {
        *self.route == Route::Home && *self.gestures.home_open && !self.settings_open()
    }

    /// Home's button and its key: Home, or back to the tab that opened Home if it's still here.
    pub(crate) fn toggle_home(&mut self, tx: &mut Tx) -> bool {
        if home_active(self) {
            if let Some(uid) = self.gestures.home_return_tab.take()
                && self.tabs.iter().any(|tab| tab.uid() == uid && self.tab_visible(tab))
            {
                self.select_tab(&uid, tx);
            } else {
                // Nothing to go back to: let the landing pick the last tab or a new draft.
                crate::start_location::cancel_pending_new_session(self);
                *self.gestures.home_open = false;
                tx.settle();
            }
            return false;
        }
        self.open_home(tx);
        true
    }
}
