//! Settings › General › Command-line tool: whether the `opencode` command is installed, and the
//! button that installs it. The host looks for the command and installs it off the UI thread
//! ([`SettingsJob::InspectCli`], [`SettingsJob::InstallCli`]); the row follows its replies.

use opencode_i18n::t;
use opencode_ui::palette::{Pal, kit};
use opencode_ui::widgets::button;
use rune::{El, Tx};
use rune_kit::ButtonVariant;

use crate::host::SettingsHost;
use crate::jobs::SettingsJob;
use crate::setting;

pub(super) const TARGET: &str = "settings-cli";

/// The `opencode` command, as far as this window knows.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub enum Cli {
    /// This build can't install the command: no row.
    #[default]
    Unavailable,
    /// Looking for it for the first time.
    Checking,
    Missing,
    Installed { path: String },
    Installing,
    /// Installing over the command at `path`.
    Reinstalling { path: String },
}

#[derive(Clone, Debug)]
pub enum Event {
    /// General opened, so look again.
    Opened,
    InstallStarted,
    Found { path: String },
    NotFound,
}

impl Cli {
    /// What a later look found replaces the row without blanking it first.
    fn next(self, event: Event) -> Self {
        match (self, event) {
            (Self::Unavailable, Event::Opened) => Self::Checking,
            (state, Event::Opened) => state,
            (Self::Installed { path } | Self::Reinstalling { path }, Event::InstallStarted) => Self::Reinstalling { path },
            (_, Event::InstallStarted) => Self::Installing,
            (_, Event::Found { path }) => Self::Installed { path },
            (_, Event::NotFound) => Self::Missing,
        }
    }
}

pub fn step(s: &mut dyn SettingsHost, event: Event) {
    let cli = &mut s.settings_pages_mut().cli;
    *cli = std::mem::take(cli).next(event);
}

/// Looks for the command as General opens.
#[cfg(target_os = "macos")]
pub(in crate::pages) fn load(s: &mut dyn SettingsHost) {
    step(s, Event::Opened);
    s.spawn_job(SettingsJob::InspectCli);
}

fn install(s: &mut dyn SettingsHost, tx: &mut Tx) {
    tx.instant();
    s.spawn_job(SettingsJob::InstallCli);
}

pub(super) fn row<H: SettingsHost + 'static>(s: &H, p: &Pal) -> Option<El> {
    let missing = || t!("rune.settings.general.row.cli.missing").to_owned();
    let installed = |path: &str| t!("rune.settings.general.row.cli.installed", path = path);
    let (description, action, ready) = match &s.settings_pages().cli {
        Cli::Unavailable => return None,
        Cli::Checking => (missing(), t!("tips.browse.install"), false),
        Cli::Missing => (missing(), t!("tips.browse.install"), true),
        Cli::Installed { path } => (installed(path), t!("rune.settings.general.row.cli.reinstall"), true),
        Cli::Installing => (missing(), t!("plugin.updater.action.installing"), false),
        Cli::Reinstalling { path } => (installed(path), t!("plugin.updater.action.installing"), false),
    };
    let control = button(action, ButtonVariant::Neutral)
        .disabled(!ready)
        .on_press(|s: &mut H, tx: &mut Tx| install(s, tx))
        .build(&kit(p))
        .key("settings-cli-install");
    Some(setting(p, TARGET, t!("rune.settings.general.row.cli.title"), &description, control))
}
