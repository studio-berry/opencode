//! What another session wrote to this one (`NoticeKind::Message`): "From" and the sender's title,
//! the message as Markdown, and a link that opens the sender. It is open until the reader folds it,
//! because it is part of the conversation and not a report about work.

use opencode_kit::model::SessionMessage;
use crate::focus::FocusExt;
use opencode_ui::style::SESSION;
use rune::{El, Transition, Tx, col, icon, row, text};

use super::event_row::hoverable;
use crate::TimelineHost;
use crate::palette::Pal;
use crate::style::{UI, UI_MED, arrow};

const GAP: f32 = 8.0;

fn sender(m: &SessionMessage) -> String {
    let title = m.title.trim();
    if !title.is_empty() {
        return title.to_owned();
    }
    super::events::agent_name(Some(&*m.agent)).unwrap_or_else(|| opencode_i18n::t!("rune.session.untitled").to_owned())
}

#[inline(never)]
fn header(p: &Pal, title: &str, open: bool) -> El {
    let from = opencode_i18n::t!("rune.thread.from");
    hoverable(
        p,
        row().key("trigger").gap(6.0).center_y().min_h(16.0).shrink().min_w(0.0).my(-4.0).py(4.0).transition(Transition::none()),
    )
    .role("button")
    .label([from, " ", title].concat())
    .expanded(open)
    .child(text(from).key("from").font(UI).color(p.faint))
    .child(icon(&SESSION, 14.0).key("icon").color(p.muted).a11y_hidden())
    .child(text(title).key("title").dir(rune::Direction::Auto).font(UI_MED).color(p.text).truncate_fade().shrink().min_w(0.0))
    .child(arrow(p, open).a11y_hidden())
}

/// The orchestrator's messages lead back to the chat, everyone else's to a thread.
#[inline(never)]
fn link(p: &Pal, m: &SessionMessage) -> El {
    let label = if &*m.agent == "orchestrator" { opencode_i18n::t!("rune.thread.viewChat") } else { opencode_i18n::t!("rune.thread.view") };
    row()
        .key("open")
        .self_start()
        .radius(4.0)
        .role("link")
        .label_static(label)
        .focus_default(p)
        .hover_group_focus()
        .child(
            col().key("words").child(text(label).key("label").font(UI).color(p.accent)).child(
                rune::el().key("underline").pin(Some(0.0), None, Some(0.0), Some(0.0)).h(1.0).fill(p.accent).group_opacity(0.0, 1.0),
            ),
        )
}

pub(crate) fn view<S: TimelineHost>(s: &S, p: &Pal, row_key: &str, id: &str, m: &SessionMessage) -> El {
    let key = ["ev-", id].concat();
    let open = crate::disclosure::is_open(s, &key, true);
    let shutting = !open && crate::disclosure::is_shutting(s, &key);
    let hold = [row_key, "/trigger"].concat();
    let trigger = header(p, &sender(m), open)
        .on_press(crate::disclosure::set_in_row::<S>(key, true, row_key.to_owned(), hold, 0.0));
    let head = row().key("head").w_full().min_w(0.0).child(trigger);
    let out = col().w_full().min_w(0.0).child(head);
    if !open && !shutting {
        return out;
    }
    let (width, _) = crate::timeline::group_hash::markdown_width(s, &m.body);
    let words = crate::style::markdown_styled::<S>(
        p, &m.body, 0.0, false, crate::style::markdown_style(p, p.text, width), &[], Vec::new(), None, &[], None, None,
    );
    let mut body = col().key("body").w_full().min_w(0.0).pt(GAP).gap(GAP).child(words);
    if s.can_open_session() {
        let session = m.session.to_string();
        body = body.child(link(p, m).on_press(move |s: &mut S, tx: &mut Tx| {
            if crate::plain_click(tx) {
                tx.instant();
                s.open_session(&session, tx);
            }
        }));
    }
    out.child(crate::disclosure::body_slot(crate::disclosure::reveal(s.knobs(), body), shutting))
}
