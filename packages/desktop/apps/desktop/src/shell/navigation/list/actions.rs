//! The Recent sidebar's action rows: New session, Search, Plugins, and More, which folds Home and
//! Automations.

use opencode_feature_settings::pages::{ExtensionsTab, Page};
use opencode_i18n::t;
use opencode_kernel::{KernelBuilder, Slot};
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Color, El, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use crate::view::UI;
use crate::view::sidebar::section_head;
use crate::{App, Route};

static MORE: Slot<More> = Slot::new();

/// Whether More's rows show. Folded, only the one whose page is open stays.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
enum More {
    #[default]
    Folded,
    Open,
}

impl More {
    fn toggled(self) -> Self {
        match self {
            Self::Folded => Self::Open,
            Self::Open => Self::Folded,
        }
    }
}

pub(super) fn register(builder: &mut KernelBuilder<App>) {
    builder.register_slot(&MORE);
}

/// Opens Settings › Extensions › Plugins.
fn open_plugins(s: &mut App, tx: &mut Tx) {
    s.open_settings_page(Page::Extensions, tx);
    s.kernel.slots.get_mut(&crate::settings::SETTINGS_PAGES).tab = ExtensionsTab::Plugins;
}

pub(super) fn view(s: &App, p: &Pal) -> El {
    // Read `auto_active` untracked (covered by `sidebar::region_inputs` and `NavCacheStamp.route`);
    // `home_active` retains the single tracked `s.route` read outside `rune::memo` so
    // `sidebar-list` stays subscribed to `Route::Session` selection changes.
    let auto_active = *rune::Tracked::untracked(&s.route) == Route::Automations && !s.settings_open();
    let home_active = crate::shell::overview::home_active(s);
    let search_label = s.search_label();
    let more = *s.kernel.slots.get(&MORE);
    let version = (
        (p.theme, p.generation, p.dark, p.forced, p.readable, opencode_ui::readability::stamp()),
        opencode_i18n::locale().id(),
        (home_active, auto_active, more),
        search_label,
    );
    rune::memo("nav-sessions-actions", version, || {
        let new_btn = action_btn(p, "nav-new", &ic::EDIT, t!("command.session.new"), false);
        let search = action_btn(p, "nav-search", &ic::MAGNIFYING_GLASS, search_label, false);
        let plugins = action_btn(p, "nav-plugins", &ic::EXTENSIONS, t!("settings.extensions.tab.plugins"), false);
        let open = more == More::Open;
        let chevron = crate::view::sidebar::pinned_area::group_chevron(p, open, "nav-more");
        // The string is a menu row's ("More..."); a disclosure takes no dots.
        let more_label = t!("session.tab.more").trim_end_matches(['.', '…', ' ']);
        let more_btn = action_btn(p, "nav-more", &ic::OUTLINE_DOTS, more_label, false)
            .expanded(open)
            .child(el().grow(1.0))
            .child(chevron);
        let home = (open || home_active)
            .then(|| action_btn(p, "nav-home", &crate::view::sidebar::pinned_area::SESSIONS_STACK, t!("home.title"), home_active));
        let automations = (open || auto_active)
            .then(|| action_btn(p, "nav-automations", &crate::automations::CLOCK, t!("automations.title"), auto_active));
        col()
            .w_full()
            .gap(3.0)
            .child(new_btn.on_press(|s: &mut App, tx: &mut Tx| s.new_session(tx)))
            .child(search.on_press(App::open_session_search))
            .child(plugins.on_press(open_plugins))
            .child(more_btn.on_press(|s: &mut App, _: &mut Tx| {
                let more = s.kernel.slots.get_mut(&MORE);
                *more = more.toggled();
            }))
            .children(home.map(|b| {
                b.on_press(|s: &mut App, tx: &mut Tx| {
                    s.toggle_home(tx);
                })
            }))
            .children(automations.map(|b| b.on_press(|s: &mut App, tx: &mut Tx| crate::automations::toggle(s, tx))))
    })
}

fn action_btn(p: &Pal, key: &'static str, glyph: &'static rune::Icon, label: &'static str, pressed: bool) -> El {
    let ink = if pressed { p.text } else { p.faint };
    row()
        .key(key)
        .role("button")
        .label(label)
        .h(28.0)
        .w_full()
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover_group_focus()
        .fill(if pressed { p.pressed } else { Color::TRANSPARENT })
        .hover(if pressed { Color::TRANSPARENT } else { p.hover })
        .press(if pressed { Color::TRANSPARENT } else { p.pressed })
        .child(icon(glyph, 16.0).color(ink).group_color(p.text))
        .child(section_head::fade(text(label).font(UI).color(ink).group_color(p.text), UI))
}
