//! The last step's row for every model it doesn't list, picked from a searchable menu.

use opencode_i18n::t;
use opencode_kit::model::Model;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use opencode_ui::popup::{self, Align, Item, Menu, MenuButton, PopupHost};
use rune::{El, Tx, icon, row, spacer, text};
use rune_theme_opencode::icons as ic;

use super::bars::Scale;
use super::check::Starter;
use super::view::radio_mark;
use super::{Event, Step, event};
use crate::ConnectHost;
use crate::ui::BODY_MED;

/// The row's key, which its menu opens at.
pub(super) const ROW: &str = "setup-model-other";
const MENU_W: f32 = 320.0;

/// The models the step doesn't list as `(provider name, models)`: the new key's provider first, each
/// in the catalog's order. Models hidden from the selector are here too; starting on one shows it.
fn groups<'a>(host: &'a dyn ConnectHost, query: &str) -> Vec<(&'a str, Vec<&'a Model>)> {
    let Some(setup) = host.connect().setup() else { return Vec::new() };
    let Step::Model { provider, models: listed, .. } = &setup.step else { return Vec::new() };
    let words: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    let mut groups: Vec<(&str, &str, Vec<&Model>)> = Vec::new();
    for m in host.models_for(&setup.server) {
        let shown = listed.iter().any(|l| l.provider == m.provider() && l.id == m.id());
        if shown || m.is_speed() {
            continue;
        }
        let group: &str = &m.group;
        let about = format!("{} {} {group}", m.name, m.id()).to_lowercase();
        if !words.iter().all(|word| about.contains(word.as_str())) {
            continue;
        }
        match groups.iter_mut().find(|(id, ..)| *id == m.provider()) {
            Some((.., models)) => models.push(m),
            None => groups.push((m.provider(), group, vec![m])),
        }
    }
    let first = listed.first().map(|m| m.provider.as_str());
    groups.sort_by_key(|(id, ..)| if Some(*id) == first { 0 } else if *id == provider.id { 1 } else { 2 });
    groups.into_iter().map(|(_, name, models)| (name, models)).collect()
}

fn menu(host: &dyn ConnectHost, query: &str) -> Menu {
    let chosen = match host.connect().setup().map(|s| &s.step) {
        Some(Step::Model { other: Some(m), .. }) => format!("{}:{}", m.provider, m.id),
        _ => String::new(),
    };
    let menu = Menu::new(t!("rune.connect.setup.model.other")).width(MENU_W).align(Align::Start).rows_before_scroll(8.5);
    let groups = groups(host, query);
    if groups.is_empty() {
        return menu.item(Item::new("", t!("dialog.model.empty")).enabled(false));
    }
    groups.into_iter().fold(menu, |menu, (name, models)| {
        menu.group(name).items(models.into_iter().map(|m| Item::new(&*m.key, &*m.name).checked(*m.key == *chosen)))
    })
}

fn picked(host: &mut dyn ConnectHost, key: &str, tx: &mut Tx) {
    let Some(setup) = host.connect().setup() else { return };
    let model = host.models_for(&setup.server).iter().find(|m| *m.key == *key).map(|m| Starter {
        provider: m.provider().to_owned(),
        id: m.id().to_owned(),
        name: m.name.to_string(),
    });
    if let Some(model) = model {
        event(host, Event::PickedOther(model), tx);
    }
}

/// The row: `chosen` once a model was picked, `on` while it is the one to start with. `None` when
/// the step already lists every model.
pub(super) fn view<H: ConnectHost + PopupHost + 'static>(s: &H, p: &Pal, chosen: Option<&Starter>, on: bool, scale: Scale) -> Option<El> {
    if chosen.is_none() && groups(s, "").is_empty() {
        return None;
    }
    let ask = t!("rune.connect.setup.model.other");
    let open = s.popup().open_at(ROW);
    let label = chosen.map_or_else(|| ask.to_owned(), |m| format!("{ask}: {}", scale.words(m)));
    let face = row()
        .key(ROW)
        .role("button")
        .label(label)
        .expanded(open)
        .focus_inset(p)
        .w_full()
        .h(40.0)
        .px(12.0)
        .gap(10.0)
        .center_y()
        .radius(6.0)
        .fill(if on { p.layer2 } else if open { p.hover } else { rune::Color::TRANSPARENT })
        .hover(if on { p.layer2 } else { p.hover })
        .child(radio_mark(p, on))
        .child(text(chosen.map_or_else(|| ask.to_owned(), |m| m.name.clone())).font(BODY_MED).color(p.text).shrink().min_w(0.0).truncate())
        .child(icon(&ic::CHEVRON_DOWN, 16.0).color(p.icon_muted))
        .child(spacer())
        .children(chosen.and_then(|m| scale.bars(p, m)));
    Some(face.menu_button(ROW, |s: &mut H, tx: &mut Tx| {
        tx.instant();
        popup::open_searchable(
            s,
            t!("dialog.model.search.placeholder"),
            |s: &H, query: &str| menu(s, query),
            ROW,
            tx,
            |s: &mut H, key, tx| {
                if let Some(key) = key {
                    picked(s, key, tx);
                }
            },
        );
    }))
}
