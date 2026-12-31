//! How far each OpenCode Go plan goes with each model, drawn as bars to compare.
//!
//! OpenCode's estimated requests per 5 hours already weigh a model's price against its limit on the
//! plan, so one length compares models without showing either.

use opencode_i18n::t;
use opencode_ui::palette::Pal;
use rune::{Color, El, el, row, text};

use super::check::{GO, Starter};
use crate::ui::BODY;

/// The longest bar.
const TRACK: f32 = 200.0;
const BAR_H: f32 = 6.0;
/// Between Go's part and Go Plus's.
const GAP: f32 = 2.0;

/// Estimated requests per 5 hours, typical use of this model alone.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Reach {
    go: f32,
    plus: f32,
}

/// From <https://opencode.ai/console/go#limits> (read December 2026). No API reports these; a model
/// that isn't here shows no bar.
const REACH: [(&str, Reach); 4] = [
    ("muse-ember-1.1", Reach { go: 41_200.0, plus: 165_000.0 }),
    ("deepseek-v4.1-flash", Reach { go: 43_300.0, plus: 86_700.0 }),
    ("hy4-flash", Reach { go: 60_700.0, plus: 121_000.0 }),
    ("mimo-v2.6-flash", Reach { go: 30_100.0, plus: 60_200.0 }),
];

fn reach(m: &Starter) -> Option<Reach> {
    if m.provider != GO {
        return None;
    }
    REACH.iter().find(|(id, _)| *id == m.id).map(|(_, reach)| *reach)
}

/// What the longest bar stands for among `models`; `None` when none of them has a bar.
pub(super) fn scale(models: &[Starter]) -> Option<f32> {
    models.iter().filter_map(reach).map(|r| r.plus).reduce(f32::max)
}

fn go_ink(p: &Pal) -> Color { p.text }

fn plus_ink(p: &Pal) -> Color { p.icon_faint }

/// One model's bar: Go's part, then what Go Plus adds.
pub(super) fn bar(p: &Pal, m: &Starter, scale: f32) -> Option<El> {
    let Reach { go, plus } = reach(m)?;
    let end = |amount: f32| (TRACK * amount / scale).round();
    let part = |width: f32, ink: Color| el().w(width).h(BAR_H).radius(2.0).fill(ink);
    Some(
        row()
            .w(TRACK)
            .gap(GAP)
            .center_y()
            .a11y_hidden()
            .child(part(end(go), go_ink(p)))
            .child(part(end(plus) - end(go) - GAP, plus_ink(p))),
    )
}

/// The bar in words, for the row's accessible name.
pub(super) fn words(m: &Starter, scale: f32) -> Option<String> {
    let Reach { go, plus } = reach(m)?;
    let percent = |amount: f32| opencode_i18n::percent(f64::from(amount / scale));
    Some(t!("rune.connect.setup.model.usageWords", model = m.name, go = percent(go), plus = percent(plus)))
}

/// Which ink is which plan.
pub(super) fn legend(p: &Pal) -> El {
    let entry = |ink: Color, name: &'static str| {
        row()
            .gap(6.0)
            .center_y()
            .child(el().size(8.0, BAR_H).radius(2.0).fill(ink).a11y_hidden())
            .child(text(name).font(BODY).color(p.muted))
    };
    row().w(TRACK).gap(12.0).center_y().child(entry(go_ink(p), "Go")).child(entry(plus_ink(p), "Go Plus"))
}
