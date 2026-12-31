//! The last step's two comparisons, drawn as bars beside each model: how far each OpenCode Go plan
//! goes with it, and how well it does research. Neither shows prices or raw figures.

use opencode_i18n::t;
use opencode_ui::palette::Pal;
use rune::{Color, El, el, row, spacer, text};

use super::check::{GO, Starter};
use super::published::{REQUESTS, RESEARCH};
use crate::ui::BODY;

const USAGE_W: f32 = 150.0;
const RESEARCH_W: f32 = 96.0;
const BAR_H: f32 = 6.0;
/// Between Go's part of a usage bar and Go Plus's.
const GAP: f32 = 2.0;
const COLUMN_GAP: f32 = 20.0;

/// Which comparisons the listed models have figures for, and what the longest usage bar stands for.
#[derive(Clone, Copy)]
pub(super) struct Scale {
    usage: Option<f32>,
    research: bool,
}

/// Estimated requests on Go and Go Plus. They already weigh the model's price against its limit.
fn requests(m: &Starter) -> Option<(f32, f32)> {
    if m.provider != GO {
        return None;
    }
    REQUESTS.iter().find(|(id, ..)| *id == m.id).map(|&(_, go, plus)| (go, plus))
}

fn research(m: &Starter) -> Option<f32> {
    RESEARCH.iter().find(|(id, _)| *id == m.id).map(|&(_, score)| score)
}

impl Scale {
    pub(super) fn of(models: &[Starter]) -> Self {
        Self {
            usage: models.iter().filter_map(requests).map(|(_, plus)| plus).reduce(f32::max),
            research: models.iter().any(|m| research(m).is_some()),
        }
    }

    /// The step's description: what a longer bar means and whose figures these are.
    pub(super) fn description(self) -> &'static str {
        match (self.usage.is_some(), self.research) {
            (true, true) => t!("rune.connect.setup.model.compare"),
            (true, false) => t!("rune.connect.setup.model.compareUsage"),
            (false, true) => t!("rune.connect.setup.model.compareResearch"),
            (false, false) => t!("rune.connect.setup.model.description"),
        }
    }

    /// What each column and ink stands for.
    pub(super) fn legend(self, p: &Pal) -> Option<El> {
        let word = |words: &str| text(words.to_owned()).font(BODY).color(p.muted);
        let plan = |ink: Color, name: &str| row().gap(6.0).center_y().child(el().size(8.0, BAR_H).radius(2.0).fill(ink).a11y_hidden()).child(word(name));
        let usage = self.usage.map(|_| row().w(USAGE_W).gap(12.0).center_y().child(plan(p.text, "Go")).child(plan(p.icon_faint, "Go Plus")));
        let research = self.research.then(|| row().w(RESEARCH_W).center_y().child(word(t!("rune.connect.setup.model.research"))));
        self.columns(usage, research)
    }

    /// `m`'s bars, in the legend's columns.
    pub(super) fn bars(self, p: &Pal, m: &Starter) -> Option<El> {
        let part = |width: f32, ink: Color| el().w(width).h(BAR_H).radius(2.0).fill(ink);
        let usage = self.usage.map(|longest| {
            let track = row().w(USAGE_W).gap(GAP).center_y();
            let Some((go, plus)) = requests(m) else { return track };
            let end = |amount: f32| (USAGE_W * (amount / longest).min(1.0)).round();
            // The least-used model still shows a sliver of both plans.
            let first = end(go).max(1.0);
            track.child(part(first, p.text)).child(part((end(plus) - first - GAP).max(1.0), p.icon_faint))
        });
        let research = self.research.then(|| {
            let column = row().w(RESEARCH_W).center_y();
            match research(m) {
                Some(score) => column.child(
                    row().w(RESEARCH_W).h(BAR_H).radius(2.0).fill(p.border_muted).child(part((RESEARCH_W * score / 100.0).round(), p.accent)),
                ),
                None => column.child(text(t!("rune.connect.setup.model.noScore")).font(BODY).color(p.muted)),
            }
        });
        self.columns(usage, research).map(El::a11y_hidden)
    }

    /// `m` and its bars in words, for the row's accessible name.
    pub(super) fn words(self, m: &Starter) -> String {
        let percent = |share: f32| opencode_i18n::percent(f64::from(share));
        let mut words = m.name.clone();
        if let (Some(longest), Some((go, plus))) = (self.usage, requests(m)) {
            words += ", ";
            words += &t!("rune.connect.setup.model.usageWords", go = percent(go / longest), plus = percent(plus / longest));
        }
        if let Some(score) = research(m).filter(|_| self.research) {
            words += ", ";
            words += &t!("rune.connect.setup.model.researchWords", score = percent(score / 100.0));
        }
        words
    }

    fn columns(self, usage: Option<El>, research: Option<El>) -> Option<El> {
        (usage.is_some() || research.is_some()).then(|| row().gap(COLUMN_GAP).center_y().children(usage).children(research))
    }
}

/// A heading row: the provider's name, then the legend.
pub(super) fn heading(p: &Pal, name: El, scale: Scale) -> El {
    row().w_full().px(12.0).center_y().child(name).child(spacer()).children(scale.legend(p))
}
