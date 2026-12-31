//! The first-run setup's screens.

use opencode_i18n::t;
use opencode_ui::dialog::DialogSize;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::{Pal, kit};
use rune::{Cx, El, TextStyle, Tx, col, el, row, spacer, text};
use rune_kit::{Button, ButtonVariant, TextInput};

use super::check::{KeyError, Starter};
use super::usage;
use super::{Event, KeyPhase, LOCAL, Provider, Step, close, event, keyed, local_model, pick, use_local};
use crate::ui::{self, BODY, BODY_MED, Fit, LABEL};
use crate::{ConnectHost, unpaid};

const TITLE: TextStyle = TextStyle::new(18.0, 530.0).lh(24.0).tracking(-0.2);
const HEADING: TextStyle = TextStyle::new(14.0, 530.0).lh(20.0).tracking(-0.08);

/// The setup's modal layer (`DialogSize::Large`, content fit).
pub fn layer<H: ConnectHost + 'static>(s: &H, p: &Pal, cx: &Cx<H>) -> Vec<El> {
    let Some(setup) = s.connect().setup() else { return Vec::new() };
    let screen = match &setup.step {
        Step::Choose => choose(s, p),
        Step::Provider => provider(s, p),
        Step::Key { provider, phase, .. } => key(s, p, provider, phase),
        Step::Model { group, models, selected, .. } => model::<H>(p, group, models, *selected),
    };
    let card = opencode_ui::widgets::dialog_card(p, opencode_ui::widgets::DialogKind::Form)
        .key("setup")
        .label(screen.title.clone())
        .padding(24.0)
        .gap(20.0)
        .child(heading(p, screen.step, screen.title, screen.description))
        .child(screen.body)
        .child(row().w_full().center_y().gap(8.0).children(screen.back).child(spacer()).children(screen.actions))
        .modal_tx(true, |s: &mut H, tx: &mut Tx| close(s, tx));
    ui::sized_modal("setup", p, DialogSize::Large, Fit::Content, ui::dialog_window(s, cx), card)
}

struct Screen {
    step: Option<u8>,
    title: String,
    description: String,
    body: El,
    back: Option<El>,
    actions: Vec<El>,
}

fn heading(p: &Pal, step: Option<u8>, title: String, description: String) -> El {
    col()
        .w_full()
        .gap(4.0)
        .children(step.map(|n| text(t!("rune.connect.setup.step", current = n)).font(BODY).color(p.muted)))
        .child(text(title).font(TITLE).color(p.text).wrap())
        .child(text(description).font(BODY).color(p.muted).wrap())
}

/// `button-v2` at size large: 32 tall.
#[allow(deprecated)]
fn button(label: impl Into<String>, variant: ButtonVariant) -> Button {
    ui::button(label, variant).size(rune_kit::ButtonSize::Large)
}

fn back<H: ConnectHost + 'static>(p: &Pal) -> El {
    button(t!("rune.connect.setup.back"), ButtonVariant::GhostMuted)
        .on_press(|s: &mut H, tx: &mut Tx| event(s, Event::Back, tx))
        .build(&kit(p))
        .key("setup-back")
}

fn choose<H: ConnectHost + 'static>(s: &H, p: &Pal) -> Screen {
    let (status, local) = match local_model(s) {
        Some((_, app, _)) => {
            let use_it = button(t!("rune.connect.setup.local.use"), ButtonVariant::Submit)
                .on_press(|s: &mut H, tx: &mut Tx| use_local(s, tx))
                .build(&kit(p))
                .key("setup-use-local")
                .autofocus();
            (t!("rune.connect.setup.local.found", app = app), vec![use_it])
        }
        None => {
            let get = LOCAL.map(|(id, app, url)| {
                button(t!("rune.connect.setup.local.get", app = app), ButtonVariant::Neutral)
                    .on_press(move |s: &mut H, tx: &mut Tx| {
                        let _ = s.open_external(url, tx);
                    })
                    .build(&kit(p))
                    .key(format!("setup-get-{id}"))
            });
            (t!("rune.connect.setup.local.missing").to_owned(), get.into())
        }
    };
    let own_key = button(t!("rune.connect.setup.cloud.use"), ButtonVariant::Neutral)
        .on_press(|s: &mut H, tx: &mut Tx| event(s, Event::UseKey, tx))
        .build(&kit(p))
        .key("setup-use-key");
    let skip = button(t!("rune.connect.setup.skip"), ButtonVariant::GhostMuted)
        .on_press(|s: &mut H, tx: &mut Tx| close(s, tx))
        .build(&kit(p))
        .key("setup-skip");
    Screen {
        step: None,
        title: t!("rune.connect.setup.choose.title").to_owned(),
        description: t!("rune.connect.setup.choose.description").to_owned(),
        body: col()
            .w_full()
            .gap(12.0)
            .child(place(p, t!("rune.connect.setup.local.title"), t!("rune.connect.setup.local.description"), status, local))
            .child(place(
                p,
                t!("rune.connect.setup.cloud.title"),
                t!("rune.connect.setup.cloud.description"),
                t!("rune.connect.setup.cloud.providers").to_owned(),
                vec![own_key],
            )),
        back: Some(skip),
        actions: Vec::new(),
    }
}

/// One place models run: what it means, its state, and what to do about it.
fn place(p: &Pal, title: &'static str, description: &'static str, status: String, actions: Vec<El>) -> El {
    surface(p, col())
        .gap(12.0)
        .padding(16.0)
        .child(
            col()
                .w_full()
                .gap(2.0)
                .child(text(title).font(HEADING).color(p.text).wrap())
                .child(text(description).font(BODY).color(p.muted).wrap()),
        )
        .child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(text(status).font(BODY).color(p.muted).wrap().grow(1.0).shrink().min_w(0.0))
                .children(actions),
        )
}

fn surface(p: &Pal, card: El) -> El {
    card.w_full().radius(8.0).fill(p.bg_base).border(1.0, p.border)
}

fn provider<H: ConnectHost + 'static>(s: &H, p: &Pal) -> Screen {
    let card = |id: &str, name: &str| {
        let (pick_id, pick_name) = (id.to_owned(), name.to_owned());
        surface(p, col())
            .key(format!("setup-provider-{id}"))
            .role("button")
            .label(name.to_owned())
            .min_h(48.0)
            .px(16.0)
            .py(10.0)
            .justify_center()
            .hover(p.hover)
            .press(p.pressed)
            .focus_inset(p)
            .child(text(name.to_owned()).font(BODY_MED).color(p.text).truncate())
            .children((id == "opencode").then(|| text(t!("rune.connect.setup.provider.opencodeNote")).font(BODY).color(p.muted).wrap()))
            .on_press(move |s: &mut H, tx: &mut Tx| pick(s, &pick_id, &pick_name, tx))
    };
    let featured = unpaid::featured_providers(s);
    let (wide, rest): (Vec<_>, Vec<_>) = featured.iter().partition(|(id, _)| id == "opencode");
    let mut grid = col().w_full().gap(8.0).children(wide.into_iter().map(|(id, name)| card(id, name)));
    for pair in rest.chunks(2) {
        let cells = pair.iter().map(|(id, name)| el().grow(1.0).shrink().min_w(0.0).child(card(id, name)));
        grid = grid.child(row().w_full().gap(8.0).children(cells));
    }
    let all = button(t!("rune.connect.setup.provider.all"), ButtonVariant::GhostMuted)
        .on_press(|s: &mut H, tx: &mut Tx| crate::open(s, None, false, tx))
        .build(&kit(p))
        .key("setup-all-providers");
    Screen {
        step: Some(1),
        title: t!("rune.connect.setup.provider.title").to_owned(),
        description: t!("rune.connect.setup.provider.description").to_owned(),
        body: grid,
        back: Some(back::<H>(p)),
        actions: vec![all],
    }
}

fn key_error(provider: &str, site: &str, error: &KeyError) -> String {
    match error {
        KeyError::Required => t!("rune.connect.setup.key.required").to_owned(),
        KeyError::Refused => t!("rune.connect.setup.key.refused", provider = provider, site = site),
        KeyError::Unpaid(message) => t!("rune.connect.setup.key.unpaid", provider = provider, message = message),
        KeyError::Unchecked(message) => t!("rune.connect.setup.key.unchecked", message = message),
    }
}

fn key<H: ConnectHost + 'static>(s: &H, p: &Pal, provider: &Provider, phase: &KeyPhase) -> Screen {
    let name = provider.name.as_str();
    let site = keyed(&provider.id);
    let from = site.map_or(name, |site| site.from);
    let checking = matches!(phase, KeyPhase::Checking);
    let error = match phase {
        KeyPhase::Failed(error) => Some(key_error(name, from, error)),
        KeyPhase::Editing | KeyPhase::Checking => None,
    };
    let label = t!("rune.connect.setup.key.label", provider = name);
    let input = s.connect().setup().and_then(|setup| match &setup.step {
        Step::Key { entry, .. } => Some(entry),
        _ => None,
    });
    let note = error.clone().unwrap_or_else(|| t!("rune.connect.setup.key.hint").to_owned());
    let field = input.map(|entry| {
        TextInput::new(entry)
            .large()
            .secure()
            .spellcheck(false)
            .disabled(checking)
            .placeholder(t!("rune.connect.setup.key.placeholder"))
            .label(label.clone())
            .width(None)
            .selection_style(p.field_selection)
            .invalid(error.is_some())
            .description(&note)
            .on_edit_opt(|s: &mut H| s.connect_mut().setup_entry_mut())
            .on_submit(|s: &mut H, tx: &mut Tx| event(s, Event::Submitted, tx))
            .build(&kit(p))
            .key("setup-key")
            .described_by("setup-key-note")
    });
    let mut words = text(note).key("setup-key-note").font(BODY).color(if error.is_some() { p.danger } else { p.muted }).wrap();
    if error.is_some() {
        words = words.role("alert");
    }
    let open_site = site.map(|site| {
        button(t!("rune.connect.setup.key.open", site = site.button), ButtonVariant::Neutral)
            .on_press(|s: &mut H, tx: &mut Tx| {
                let _ = s.open_external(site.url, tx);
            })
            .build(&kit(p))
            .key("setup-open-site")
    });
    let check = button(if checking { t!("rune.connect.setup.key.checking") } else { t!("rune.connect.setup.key.check") }, ButtonVariant::Submit)
        .disabled(checking)
        .on_press(|s: &mut H, tx: &mut Tx| event(s, Event::Submitted, tx))
        .build(&kit(p))
        .key("setup-check")
        .busy(checking);
    Screen {
        step: Some(2),
        title: t!("rune.connect.setup.key.title", provider = name),
        description: t!("rune.connect.setup.key.description", site = from),
        body: col().w_full().gap(8.0).child(text(label).font(LABEL).color(p.text)).children(field).child(words),
        back: Some(back::<H>(p)),
        actions: open_site.into_iter().chain([check]).collect(),
    }
}

fn model<H: ConnectHost + 'static>(p: &Pal, group: &str, models: &[Starter], selected: usize) -> Screen {
    let scale = usage::scale(models);
    let rows = models.iter().enumerate().map(|(index, m)| {
        model_row(p, index, m, index == selected, scale).on_press(move |s: &mut H, tx: &mut Tx| event(s, Event::Selected(index), tx))
    });
    let start = button(t!("rune.connect.setup.model.start"), ButtonVariant::Submit)
        .on_press(|s: &mut H, tx: &mut Tx| event(s, Event::Started, tx))
        .build(&kit(p))
        .key("setup-start");
    Screen {
        step: Some(3),
        title: t!("rune.connect.setup.model.title", model = models.get(selected).map_or("", |m| m.name.as_str())),
        description: match scale {
            Some(_) => t!("rune.connect.setup.model.usage").to_owned(),
            None => t!("rune.connect.setup.model.description").to_owned(),
        },
        body: col()
            .w_full()
            .gap(4.0)
            .child(
                row()
                    .w_full()
                    .px(12.0)
                    .center_y()
                    .child(text(group.to_owned()).key("setup-models-label").font(BODY).color(p.muted))
                    .child(spacer())
                    .children(scale.map(|_| usage::legend(p))),
            )
            .child(col().key("setup-models").role("radiogroup").labelled_by("setup-models-label").focus_group().w_full().gap(2.0).children(rows)),
        back: Some(back::<H>(p)),
        actions: vec![start],
    }
}

fn model_row(p: &Pal, index: usize, m: &Starter, on: bool, scale: Option<f32>) -> El {
    let mark = el().size(14.0, 14.0).radius(7.0).center().border(1.0, if on { p.text } else { p.q.border_strong });
    let mark = if on { mark.child(el().size(6.0, 6.0).radius(3.0).fill(p.text)) } else { mark };
    let words = scale.and_then(|scale| usage::words(m, scale)).unwrap_or_else(|| m.name.clone());
    row()
        .key(format!("setup-model-{index}"))
        .role("radio")
        .label(words)
        .checked(on)
        .focus_selected(on)
        .focus_inset(p)
        .w_full()
        .h(40.0)
        .px(12.0)
        .gap(10.0)
        .center_y()
        .radius(6.0)
        .fill(if on { p.layer2 } else { rune::Color::TRANSPARENT })
        .hover(if on { p.layer2 } else { p.hover })
        .child(mark)
        .child(text(m.name.clone()).font(BODY_MED).color(p.text).shrink().min_w(0.0).truncate())
        .children((index == 0).then(|| ui::badge(p, t!("rune.connect.setup.model.preselected"))))
        .child(spacer())
        .children(scale.and_then(|scale| usage::bar(p, m, scale)))
}
