//! Refresh models: a press asks the server to fetch its model list again, and the button waits in
//! place while it does. The list stays open and keeps its rows until the new ones arrive.

use std::time::Duration;

use opencode_ui::palette::Pal;
use opencode_ui::popover as pop;
use rune::time::Instant;
use rune::{El, Tx, row};
use rune_theme_opencode::icons as ic;

use super::{ModelAction, PickerCatalog, PickerHost};

/// How long the server gets to answer.
pub const TIMEOUT: Duration = Duration::from_secs(30);
/// A request that never reported back (its connection was replaced) stops holding the button.
const ABANDONED: Duration = Duration::from_secs(35);

/// Refresh models on one server: `Idle -> Running -> Idle`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Refresh {
    #[default]
    Idle,
    Running { since: Instant },
}

impl Refresh {
    fn running(self, now: Instant) -> bool {
        match self {
            Self::Idle => false,
            Self::Running { since } => now.saturating_duration_since(since) < ABANDONED,
        }
    }
}

impl PickerCatalog {
    pub fn refreshing(&self) -> bool { self.refresh.running(Instant::now()) }

    /// Starts a refresh; `false` while one is running.
    pub fn start_refresh(&mut self) -> bool {
        let now = Instant::now();
        if self.refresh.running(now) { return false; }
        self.refresh = Refresh::Running { since: now };
        true
    }

    pub fn finish_refresh(&mut self) { self.refresh = Refresh::Idle; }
}

/// The button beside a model search field.
pub(crate) fn button<S: PickerHost>(s: &S, p: &Pal, key: &'static str) -> El {
    if s.pickers().catalog.refreshing() {
        return row()
            .key(key)
            .role("button")
            .label_static(opencode_i18n::t!("rune.model.refreshing"))
            .disabled(true)
            .size(24.0, 24.0)
            .center()
            .child(loader(p));
    }
    pop::search_button::<S>(p, key, &ic::REFRESH, ModelAction::Refresh.label(), |s: &mut S, tx: &mut Tx| {
        tx.instant();
        s.picker_model_action(ModelAction::Refresh, tx);
    })
    .preserve_focus_on_press(true)
    .help_above()
}

pub(crate) fn loader(p: &Pal) -> El {
    opencode_ui::widgets::loader().size(14.0).color(p.icon_muted).build(&opencode_ui::palette::kit(p))
}
