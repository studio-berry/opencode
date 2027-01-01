//! The card over the composer: what the agent will do in one sentence, each step with its state,
//! and under it what runs now and for how long. The state icons are the sidebar's; they hold still
//! under Reduce Motion, and every state differs by its shape.

use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Elevate as _, Pal};
use opencode_ui::style::{UI, UI_MED, UI_SMALL, dock_w};
use rune::{El, TextStyle, Tx, col, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::{CHECKLIST, Checklist, Event, Phase, Shape, Status, Step};
use crate::App;
use crate::view::status_icon::{self, StateIcon};

const LINE: f32 = 20.0;
const ROW: TextStyle = TextStyle::new(13.0, 440.0).lh(LINE).tracking(-0.04);
/// Past this the steps scroll, so a long list never takes the conversation's room.
const STEPS_MAX: f32 = 232.0;
/// The share of a short window the steps may take before they scroll, so the composer stays in view.
const STEPS_SHARE: f32 = 0.25;

pub(super) fn key(id: &str) -> String {
    format!("checklist-{id}")
}

pub(super) fn step_key(step: usize) -> String {
    format!("step-{step}")
}

/// Session `id`'s checklist, or nothing. It sits between the conversation and the composer.
pub(crate) fn view(s: &App, p: &Pal, id: &str) -> Option<El> {
    let list = super::of(s, id)?;
    let waiting = s.marks(id).attention;
    let open = s.kernel.slots.get(&CHECKLIST).open(list);
    Some(col().key(key(id)).w_full().center().px(session_view::style::DOCK_SIDE).pb(8.0).child(
        col()
            .w_full()
            .max_w(dock_w())
            .gap(6.0)
            .child(
                col()
                    .key("card")
                    .w_full()
                    .radius(10.0)
                    .fill(p.layer1)
                    .elevate(p.raised)
                    .child(head(p, list, open))
                    .children(open.then(|| steps(p, id, list, waiting))),
            )
            .children(now(s, p, list, waiting)),
    ))
}

fn head(p: &Pal, list: &Checklist, open: bool) -> El {
    let count = opencode_i18n::plural!("session.todo.label", list.steps.len(), done = list.done());
    let title = list.title.as_deref().unwrap_or(&count);
    row()
        .key("head")
        .role("button")
        .label(format!("{title}, {count}"))
        .expanded(open)
        .w_full()
        .px(12.0)
        .py(8.0)
        .gap(10.0)
        .items_start()
        .radius(10.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .on_press(move |s: &mut App, _: &mut Tx| {
            let shape = if open { Shape::Folded } else { Shape::Open };
            s.kernel.slots.get_mut(&CHECKLIST).step(Event::Shape(shape));
        })
        .child(text(title).key("title").font(UI_MED).color(p.text).wrap().grow(1.0).shrink().min_w(0.0).dir(rune::Direction::Auto))
        .child(
            text(format!("{}/{}", list.done(), list.steps.len()))
                .key("count")
                .font(UI_SMALL.lh(LINE).features("\"tnum\""))
                .color(p.faint)
                .dir(rune::Direction::Ltr),
        )
        .child(el().h(LINE).center().child(icon(if open { &ic::CHEVRON_DOWN } else { &ic::CHEVRON_RIGHT }, 14.0).color(p.icon_muted)))
}

fn steps(p: &Pal, id: &str, list: &Checklist, waiting: bool) -> El {
    let rows = col()
        .key("steps")
        .role("list")
        .w_full()
        .px(12.0)
        .pb(10.0)
        .gap(6.0)
        .children(list.steps.iter().enumerate().map(|(k, step)| step_row(p, step, k, list.phase, waiting)));
    let window_h = rune::memo::layout_with("window", |r| r[3]).unwrap_or(800.0);
    let viewport = col().w_full().max_h(STEPS_MAX.min(window_h * STEPS_SHARE)).scroll_edge_fade(12.0);
    session_view::scroller::scroller(format!("checklist-scroll-{id}"))
        .bar(session_view::scroller::Bar::MenuScroll)
        .build::<App>(p, viewport, rows)
}

fn step_row(p: &Pal, step: &Step, k: usize, phase: Phase, waiting: bool) -> El {
    let (state, color) = match step.status {
        Status::Completed => (StateIcon::Ready, p.muted),
        Status::Cancelled => (StateIcon::Idle, p.faint),
        Status::Pending => (StateIcon::Idle, p.muted),
        Status::InProgress if waiting => (StateIcon::Waiting, p.text),
        // Nothing works on it now, so nothing spins.
        Status::InProgress if phase == Phase::Stopped => (StateIcon::Idle, p.text),
        Status::InProgress => (StateIcon::Working, p.text),
    };
    let words = text(&*step.content).font(ROW).color(color).wrap().grow(1.0).shrink().min_w(0.0).dir(rune::Direction::Auto);
    let words = if step.status == Status::Cancelled { words.strike(0, step.content.len(), None) } else { words };
    row()
        .key(step_key(k))
        .role("listitem")
        .w_full()
        .gap(10.0)
        .items_start()
        .child(el().size(14.0, LINE).center().child(status_icon::view(p, state)))
        .child(words)
}

/// What runs now and for how long. A finished or stopped chat has only its state to say.
fn now(s: &App, p: &Pal, list: &Checklist, waiting: bool) -> Option<El> {
    let (words, since) = match (list.phase, &list.activity) {
        _ if waiting => (t!("plugin.browser.prompt.tab").to_owned(), None),
        (Phase::Stopped, _) if list.finished() => return None,
        (Phase::Stopped, _) => (t!("ui.timeline.event.stopped").to_owned(), None),
        (_, Some(a)) => {
            let title = session_view::turns::tool_title(&a.tool);
            let words = match &a.detail {
                Some(detail) if a.described => detail.to_string(),
                Some(detail) => format!("{title} {detail}"),
                None => title.to_owned(),
            };
            (words, Some(a.started))
        }
        (_, None) => (t!("ui.sessionTurn.status.thinking").to_owned(), None),
    };
    Some(
        row()
            .key("now")
            .w_full()
            .px(12.0)
            .gap(8.0)
            .center_y()
            .child(text(words).key("words").font(UI).color(p.muted).truncate().shrink().min_w(0.0).dir(rune::Direction::Auto))
            .children(since.map(|at| session_view::subagent_card::run_time("elapsed", s.now_second_ms() - at, UI, p.faint))),
    )
}
