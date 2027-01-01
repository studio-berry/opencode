//! A session's state as an icon: a spinning ring while it works, a half-filled circle that pulses
//! while it waits for you, a check that pops in once it is ready for review, a mark when it failed,
//! and a dotted ring at rest. The sidebar and a project's overview draw the same ones.
//!
//! No loop here is `essential`, so Reduce Motion holds every icon still. Each state differs by its
//! shape, not only by its colour.

use opencode_ui::palette::Pal;
use rune::{AnimRate, El, Icon, LoopSpec, Spring, SpringPair, Transition, el, icon};

const SIZE: f32 = 14.0;

static RING: Icon = Icon {
    name: "session-state-ring",
    view: 14.0,
    body: r#"<circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" stroke-width="1.5"/>"#,
};
static ARC: Icon = Icon {
    name: "session-state-arc",
    view: 14.0,
    body: r#"<path d="M7 1.75A5.25 5.25 0 0 1 12.25 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};
static HALF: Icon = Icon {
    name: "session-state-waiting",
    view: 14.0,
    body: r#"<circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 4A3 3 0 0 1 7 10Z" fill="currentColor"/>"#,
};
static CHECK: Icon = Icon {
    name: "session-state-ready",
    view: 14.0,
    body: r#"<circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M4.75 7.1L6.3 8.65L9.25 5.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>"#,
};
static FAILED: Icon = Icon {
    name: "session-state-failed",
    view: 14.0,
    body: r#"<circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 4.25V7.25M7 9.5V9.55" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#,
};
static IDLE: Icon = Icon {
    name: "session-state-idle",
    view: 14.0,
    body: r#"<circle cx="7" cy="7" r="5.25" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="0.01 2.7389"/>"#,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum StateIcon {
    Working,
    Waiting,
    Ready,
    Failed,
    Idle,
}

/// `state`'s icon, 14 square. Decorative: the row beside it says the state in words.
pub(crate) fn view(p: &Pal, state: StateIcon) -> El {
    // Settled software tiers draw no ambient loops.
    let moves = !opencode_ui::style::settled_software();
    let fps = AnimRate::DEFAULT_ICON_FPS;
    let (key, glyph) = match state {
        StateIcon::Working => {
            let arc = icon(&ARC, SIZE).key("arc").absolute(0.0, 0.0).color(p.icon);
            let arc = if moves { arc.looping(LoopSpec::rotation(0.9).fps(fps)) } else { arc };
            let ring = icon(&RING, SIZE).key("track").absolute(0.0, 0.0).color(p.icon).opacity(0.28);
            ("working", el().size(SIZE, SIZE).child(ring).child(arc))
        }
        StateIcon::Waiting => {
            let half = icon(&HALF, SIZE).color(p.warning);
            ("waiting", if moves { half.looping(LoopSpec::opacity(1.8, 0.0, 0.45, 1.0).fps(fps)) } else { half })
        }
        StateIcon::Ready => ("ready", icon(&CHECK, SIZE).color(p.success)),
        StateIcon::Failed => ("failed", icon(&FAILED, SIZE).color(p.danger)),
        StateIcon::Idle => ("idle", icon(&IDLE, SIZE).color(p.icon_faint)),
    };
    let enter = match state {
        StateIcon::Ready => Transition::scale(0.6).allow_small_scale(),
        _ => Transition::opacity(),
    };
    el().key(key)
        .size(SIZE, SIZE)
        .transition(enter.springs(SpringPair::new(Spring::new(0.28, 0.25), Spring::new(0.12, 0.0))))
        .a11y_hidden()
        .child(glyph)
}
