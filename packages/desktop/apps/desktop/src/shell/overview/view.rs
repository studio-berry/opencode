//! A project's overview: its name, a search field, what it made lately, then its sessions by state.

use opencode_i18n::t;
use opencode_kit::model::Project;
use opencode_ui::focus::FocusExt as _;
use opencode_ui::palette::Pal;
use opencode_ui::style::{UI, UI_MED, UI_SMALL};
use opencode_ui::virtual_key::with_prefixed_key;
use rune::{El, SurfaceFit, TextStyle, Tx, col, el, icon, row, text};

use rune_kit::{ButtonVariant, TextInput};
use rune_theme_opencode::icons as ic;

use super::artifacts::{self, Artifact, Kind};
use super::groups::{self, Entry, Group};
use super::{Event, HOME_SHOWS, HomeShows, Overview};
use crate::App;
use crate::session_menu::{SessionMenuHost as _, Spot, Target};
use crate::shell::navigation::model::NavSession;
use crate::shell::navigation::row::AgeBucket;
use crate::view::status_icon;

const MAX_W: f32 = 768.0;
const PAD: f32 = 24.0;
/// How far a row's hover reaches past its words, so every heading starts on one line.
const OUTSET: f32 = 12.0;
const TITLE: TextStyle = TextStyle::new(20.0, 530.0).lh(28.0);

const CARD_W: f32 = 168.0;
const CARD_H: f32 = 104.0;
const CARD_GAP: f32 = 12.0;
const THUMB_W: f32 = 104.0;
const THUMB_H: f32 = 60.0;
/// Threads listed under a chat; its page has the rest.
const THREADS_SHOWN: usize = 5;
/// Where a row's text starts: its inset, the icon and the gap.
const ROW_INDENT: f32 = OUTSET + 14.0 + 10.0;

/// The overview in the panel, `panel_w` wide. Empty when none is shown. The region reads the state
/// itself, so a change to it draws the region again.
pub(crate) fn region(s: &App, p: &Pal, panel_w: f32) -> El {
    let inputs = (
        (p.theme, p.generation, p.dark, p.forced, p.readable, opencode_ui::readability::stamp()),
        opencode_i18n::locale().id(),
        panel_w.min(MAX_W + 1.0).to_bits(),
        opencode_ui::style::settled_software(),
    );
    rune::region_with("project-overview", inputs, || {
        let page = super::overview(s).map(|o| page(s, p, o, panel_w));
        col().key("project-overview").grow(1.0).w_full().min_h(0.0).children(page)
    })
}

fn page(s: &App, p: &Pal, o: &Overview, panel_w: f32) -> El {
    let (input, _) = crate::shell::navigation::cached_view(s);
    let here = *crate::servers::runtime::active(s) == o.server;
    let parked = if here { None } else { s.checkout.parked_project(&o.server, &o.project) };
    let project = if here { s.project(&o.project) } else { parked.as_ref() };
    let all = groups::entries(&input, o);
    let name = project
        .map(|pr| pr.name.clone())
        .or_else(|| input.projects.iter().find(|n| n.server == o.server && *n.id == *o.project).map(|n| n.name.to_string()))
        .unwrap_or_default();
    let artifacts = artifacts::of(s, &o.server, &o.project);

    let query = o.search.text.trim().to_lowercase();
    let found: Vec<&Entry> = all.iter().filter(|e| query.is_empty() || std::iter::once(&e.session).chain(&e.threads).any(|n| n.title.to_lowercase().contains(&query))).collect();

    let width = (if panel_w > 0.0 { panel_w } else { MAX_W }).min(MAX_W) - 2.0 * PAD;
    let mut body = col()
        .key("overview-body")
        .w_full()
        .max_w(MAX_W)
        .px(PAD - OUTSET)
        .pt(40.0)
        .pb(64.0)
        .gap(20.0)
        .child(header(s, p, o, project, &name).px(OUTSET))
        .child(col().w_full().px(OUTSET).child(search(p, o)));
    if query.is_empty() && !artifacts.is_empty() {
        body = body.child(recent(s, p, o, artifacts, width).px(OUTSET));
    }
    if all.is_empty() {
        body = body.child(note(p, t!("home.sessions.empty").to_owned()));
    } else if found.is_empty() {
        body = body.child(note(p, t!("home.sessions.search.noResults", query = o.search.text.trim())));
    } else {
        body = body.children(Group::ALL.into_iter().filter_map(|g| group(s, p, o, g, &found, artifacts)));
    }
    let viewport = col().w_full().shrink().min_h(0.0).clip_soft(0.0).focusable(true).tab_index(-1).role("region").label(name).no_focus_ring();
    session_view::scroller::scroller("project-overview-scroll")
        .build::<App>(p, viewport, col().w_full().items_center().child(body))
        .grow(1.0)
}

fn header(s: &App, p: &Pal, o: &Overview, project: Option<&Project>, name: &str) -> El {
    let new = project.map(|project| {
        let (server, project) = (o.server.clone(), project.clone());
        crate::widgets::button(t!("command.session.new"), ButtonVariant::Neutral)
            .on_press(move |s: &mut App, tx: &mut Tx| crate::view::sidebar::project_head::new_session(s, &server, &project, tx))
            .build(&crate::palette::kit(p))
            .key("overview-new")
    });
    row()
        .key("overview-header")
        .w_full()
        .gap(10.0)
        .center_y()
        .child(crate::icons::badge_at(s, p, project, name, 24.0))
        .child(text(name).role("heading").level(1).font(TITLE).color(p.text).grow(1.0).shrink().min_w(0.0).truncate().dir(rune::Direction::Auto))
        .children(new)
}

fn search(p: &Pal, o: &Overview) -> El {
    let hint = t!("home.sessions.search.placeholder");
    TextInput::new(&o.search)
        .width(None)
        .placeholder(hint)
        .label(hint)
        .selection_style(p.field_selection)
        .on_edit_opt(|s: &mut App| match s.kernel.slots.get_mut(&HOME_SHOWS) {
            HomeShows::Project(o) => Some(&mut o.search),
            HomeShows::All => None,
        })
        .build(&crate::palette::kit(p))
        .key("overview-search")
}

fn note(p: &Pal, line: String) -> El {
    text(line).key("overview-note").role("status").font(UI).color(p.muted).w_full().align(rune::Align::Center).wrap().pt(32.0)
}

/// Recent artifacts: one line of cards, as many as fit.
fn recent(s: &App, p: &Pal, o: &Overview, artifacts: &[Artifact], width: f32) -> El {
    let fit = (((width + CARD_GAP) / (CARD_W + CARD_GAP)) as usize).max(1);
    // One picture shown in two sessions is one card here.
    let mut shown: Vec<&Artifact> = Vec::with_capacity(fit);
    for a in artifacts {
        if shown.len() < fit && !shown.iter().any(|b| b.source == a.source) {
            shown.push(a);
        }
    }
    col()
        .key("overview-artifacts")
        .w_full()
        .gap(8.0)
        .child(text(t!("rune.overview.artifacts")).role("heading").level(2).font(UI_MED).color(p.muted))
        .child(row().w_full().gap(CARD_GAP).children(shown.into_iter().map(|a| card(s, p, o, a))))
}

fn card(s: &App, p: &Pal, o: &Overview, a: &Artifact) -> El {
    with_prefixed_key("overview-card-", &a.source, |key| tile(s, p, o, a, key, CARD_W, CARD_H))
        .child(text(&*a.name).font(UI_SMALL).color(p.muted).group_color(p.text).w_full().truncate().dir(rune::Direction::Auto))
}

/// The artifact's preview, `w` by `h`: the picture itself, or what kind of file it is.
fn tile(s: &App, p: &Pal, o: &Overview, a: &Artifact, key: &str, w: f32, h: f32) -> El {
    let face = el().key("face").size(w, h).radius(8.0).fill(p.layer2);
    let picture = (a.kind == Kind::Image).then(|| picture(s, a)).flatten();
    let face = match &picture {
        Some(image) => face.pixels_fit(image.pixels(), SurfaceFit::Fill),
        None => face.center().child(emblem(p, a)),
    };
    let (server, a) = (o.server.clone(), a.clone());
    col()
        .key(key)
        .w(w)
        .gap(6.0)
        .radius(8.0)
        .role("button")
        .label(a.name.to_string())
        .focus_default(p)
        .hover_group()
        .on_press(move |s: &mut App, tx: &mut Tx| open(s, &server, &a, tx))
        .child(face.border(1.0, p.border_muted))
}

/// The folder of the session that made `a`, which its server reads the file from.
fn directory<'a>(s: &'a App, a: &Artifact) -> Option<&'a str> {
    s.session_untracked(&a.session).map(|info| info.directory.as_str())
}

/// A picture that is read, or being read; none when it can't be shown.
fn picture(s: &App, a: &Artifact) -> Option<rune::Image> {
    let store = &s.composer_ext.attach.store.markdown;
    // The store isn't tracked by its reads: its version is.
    let _ = store.version();
    store.image(directory(s, a), &a.source)
}

fn emblem(p: &Pal, a: &Artifact) -> El {
    let glyph = match a.kind {
        Kind::Page => &ic::GLOBE,
        Kind::Image | Kind::Document => &ic::FILE_DOCUMENT,
    };
    let extension = match a.kind {
        Kind::Page => None,
        Kind::Image | Kind::Document => a.source.rsplit_once('.').map(|(_, e)| e).filter(|e| e.len() <= 5 && e.is_ascii()),
    };
    col()
        .gap(4.0)
        .center()
        .child(icon(glyph, 20.0).color(p.icon_muted))
        .children(extension.map(|e| text(e.to_ascii_uppercase()).font(UI_SMALL).color(p.faint)))
}

/// A picture opens in the viewer. A page or a document opens the session it is in, and a page then
/// shows in that session's browser pane.
fn open(s: &mut App, server: &opencode_kit::servers::ServerKey, a: &Artifact, tx: &mut Tx) {
    match a.kind {
        Kind::Image => {
            if let Some(image) = picture(s, a) {
                let dir = directory(s, a).map(str::to_owned);
                let id = format!("overview:{}", a.source);
                return session_view::images::viewer::open_markdown_image(s, &id, &a.name, dir.as_deref(), &a.source, image, None, tx);
            }
            s.open_session(server, &a.session, tx);
        }
        Kind::Document => s.open_session(server, &a.session, tx),
        Kind::Page => {
            use crate::surfaces::browser::links::{LinkOpen, LinkSource};
            s.open_session(server, &a.session, tx);
            s.route_web_or_app_link(Some(&a.session), &a.source, LinkSource::Chat, LinkOpen::Click, tx);
        }
    }
}

fn group(s: &App, p: &Pal, o: &Overview, g: Group, found: &[&Entry], artifacts: &[Artifact]) -> Option<El> {
    let members: Vec<&Entry> = found.iter().copied().filter(|e| e.group == g).collect();
    if members.is_empty() {
        return None;
    }
    // A search shows what it found, folded or not.
    let searching = !o.search.text.trim().is_empty();
    let open = searching || o.folded & g.bit() == 0;
    let cap = if g == Group::Idle && !searching { o.idle_shown } else { usize::MAX };
    let title = g.title();
    let head = row()
        .key("head")
        .role("button")
        .label(format!("{title}, {}", members.len()))
        .expanded(open)
        .w_full()
        .h(28.0)
        .px(OUTSET)
        .gap(6.0)
        .center_y()
        .radius(6.0)
        .focus_inset(p)
        .hover_group_focus()
        .hover(p.hover)
        .on_press(move |s: &mut App, _: &mut Tx| s.kernel.slots.get_mut(&HOME_SHOWS).step(Event::Fold(g)))
        .child(text(title).font(UI_MED).color(p.muted))
        .child(text(members.len().to_string()).font(UI).color(p.faint))
        .child(
            icon(&ic::CHEVRON_DOWN, 14.0)
                .color(p.icon_muted)
                .icon_rotation(if open { 0.0 } else { -std::f32::consts::FRAC_PI_2 })
                .mirror_in_rtl()
                .motion(rune::Spring::new(0.15, 0.0)),
        );
    let more = members.len() > cap;
    let rows = open.then(|| {
        col()
            .key("rows")
            .w_full()
            .role("list")
            .children(members.into_iter().take(cap).map(|e| session_row(s, p, o, e, artifacts)))
            .children(more.then(|| {
                row()
                    .key("more")
                    .role("button")
                    .label_static(t!("sidebar.inbox.showMore"))
                    .h(32.0)
                    .pl(ROW_INDENT)
                    .center_y()
                    .radius(6.0)
                    .focus_inset(p)
                    .hover(p.hover)
                    .on_press(|s: &mut App, _: &mut Tx| s.kernel.slots.get_mut(&HOME_SHOWS).step(Event::MoreIdle))
                    .child(text(t!("sidebar.inbox.showMore")).font(UI).color(p.muted))
            }))
    });
    Some(col().key(format!("group-{}", g.bit())).w_full().gap(2.0).child(head).children(rows))
}

fn session_row(s: &App, p: &Pal, o: &Overview, e: &Entry, artifacts: &[Artifact]) -> El {
    let n = &e.session;
    let target = Target::on(&n.server, &n.id, Spot::Row);
    let name = opencode_ui::style::single_line_title(&n.title, t!("rune.session.untitled")).into_owned();
    let rename = crate::session_menu_view::field(s, p, &target, UI_MED);
    let editing = rename.is_some();
    let title = rename.unwrap_or_else(|| text(name.clone()).font(UI_MED).color(p.text).w_full().truncate().dir(rune::Direction::Auto));
    let line = groups::line(s, e);
    let label = match &line {
        Some(line) => format!("{name}, {}, {line}", e.group.title()),
        None => format!("{name}, {}", e.group.title()),
    };
    let words = col()
        .key("words")
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(2.0)
        .child(title)
        .children(line.map(|l| text(opencode_ui::one_line::one_line(&l).into_owned()).key("line").font(UI_SMALL).color(p.muted).w_full().truncate().dir(rune::Direction::Auto)));
    let mut face = row()
        .key("face")
        .w_full()
        .px(OUTSET)
        .py(8.0)
        .gap(10.0)
        .items_start()
        .radius(8.0)
        .child(el().size(14.0, 16.0).center().child(status_icon::view(p, e.group.icon())))
        .child(words)
        .child(text(AgeBucket::of(s.now_minute_ms(), n.activity).format()).font(UI_SMALL).color(p.faint));
    if !editing {
        let (server, id) = (n.server.clone(), n.id.clone());
        face = face
            .role("button")
            .label(label)
            .focus_inset(p)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |s: &mut App, tx: &mut Tx| s.open_session(&server, &id, tx));
    }
    let made: Vec<&Artifact> = artifacts.iter().filter(|a| *a.session == *n.id).take(3).collect();
    let thumbs = (!made.is_empty()).then(|| {
        row().key("made").pl(ROW_INDENT).pb(8.0).gap(8.0).children(made.into_iter().map(|a| {
            with_prefixed_key("made-", &a.source, |key| tile(s, p, o, a, key, THUMB_W, THUMB_H)).help(a.name.to_string())
        }))
    });
    with_prefixed_key("overview-row-", &n.key, |key| {
        col().key(key).role("listitem").w_full().child(crate::session_menu::on_home(face, target))
            .children(e.threads.iter().take(THREADS_SHOWN).map(|t| thread_row(s, p, t)))
            .children(thumbs)
    })
}

/// A thread under its chat: its state, its title and its type.
fn thread_row(s: &App, p: &Pal, n: &NavSession) -> El {
    let group = Group::of(n);
    let kind = opencode_ui::agent::label(n.thread.unwrap_or_default());
    let (server, id) = (n.server.clone(), n.id.clone());
    with_prefixed_key("overview-thread-", &n.key, |key| row().key(key))
        .role("button")
        .label(format!("{}, {kind}, {}", n.title, group.title()))
        .w_full()
        .h(28.0)
        .pl(ROW_INDENT)
        .pr(OUTSET)
        .gap(10.0)
        .center_y()
        .radius(8.0)
        .focus_inset(p)
        .hover(p.hover)
        .press(p.pressed)
        .on_press(move |s: &mut App, tx: &mut Tx| s.open_session(&server, &id, tx))
        .child(el().size(14.0, 16.0).center().child(status_icon::view(p, group.icon())))
        .child(text(&*n.title).font(UI).color(p.text).truncate().shrink().min_w(0.0).dir(rune::Direction::Auto))
        .child(text(kind).font(UI_SMALL).color(p.muted).grow(1.0))
        .child(text(AgeBucket::of(s.now_minute_ms(), n.activity).format()).font(UI_SMALL).color(p.faint))
}
