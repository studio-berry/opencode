//! Colored Markdown (Settings › Chat › Timeline): a reply's headings, emphasis, inline code,
//! links, quotes and list markers in the active theme's own colours.
//!
//! Each kind of mark names the theme tokens it would like, in order. A token too faint for the
//! page moves toward the body text until it reads, and one too close to a colour already taken
//! gives way to the next, so the marks stay apart in themes that reuse a colour.

use std::cell::Cell;

use rune::Color;
use rune_kit::MarkdownStyle;

use crate::palette::{Pal, flat};

/// The least contrast a mark keeps with the page and with inline code's chip (WCAG AA).
const MIN_CONTRAST: f32 = 4.5;
/// The least OKLab distance between two marks, and between a mark and the body text.
const MIN_APART: f32 = 0.06;
/// How many steps a faint colour takes toward the body text.
const STEPS: u8 = 10;

/// One theme's Markdown colours.
#[derive(Clone, Copy)]
struct Ink {
    link: Color,
    link_hover: Color,
    heading: Color,
    code: Color,
    strong: Color,
    emphasis: Color,
    marker: Color,
    quote: Color,
}

/// What [`Ink`] is worked out from, besides the theme's fixed tokens.
#[derive(Clone, Copy, PartialEq)]
struct Key {
    theme: usize,
    generation: u64,
    dark: bool,
    text: Color,
    page: Color,
    accent: Color,
}

thread_local! {
    static INK: Cell<Option<(Key, Ink)>> = const { Cell::new(None) };
}

fn apart(a: Color, b: Color) -> f32 {
    let (a, b) = (a.to_oklab(), b.to_oklab());
    (0..3).map(|i| (a[i] - b[i]).powi(2)).sum::<f32>().sqrt()
}

/// Colours already given to marks, and the grounds they must read on.
struct Mixer {
    text: Color,
    grounds: [Color; 2],
    spare: [Color; 11],
    taken: Vec<Color>,
}

impl Mixer {
    /// `c`, moved toward the body text only as far as it takes to read on every ground.
    fn readable(&self, c: Color) -> Color {
        let c = flat(c, self.grounds[0]);
        (0..STEPS)
            .map(|i| c.mix(self.text, f32::from(i) / f32::from(STEPS)))
            .find(|m| self.grounds.iter().all(|g| m.contrast(*g) >= MIN_CONTRAST))
            .unwrap_or(self.text)
    }

    /// The first of `wanted`, then of the theme's other colours, that stands apart from the ones
    /// taken; the farthest one when none does.
    fn take(&mut self, wanted: &[Color]) -> Color {
        let mut best = (self.text, -1.0);
        for &token in wanted.iter().chain(&self.spare) {
            let c = self.readable(token);
            let d = self.taken.iter().map(|&t| apart(c, t)).fold(f32::INFINITY, f32::min);
            if d > best.1 {
                best = (c, d);
            }
            if d >= MIN_APART {
                break;
            }
        }
        self.taken.push(best.0);
        best.0
    }
}

fn build(p: &Pal) -> Ink {
    let s = &p.syntax;
    let mut m = Mixer {
        text: p.text,
        grounds: [p.bg_base, flat(p.inline_code_bg, p.bg_base)],
        spare: [s.constant, p.warning, s.primitive, s.ty, s.property, s.info, p.success, s.string, s.keyword, s.comment, p.muted],
        taken: vec![p.text],
    };
    // A link keeps the accent it has everywhere else, so it picks first.
    let link = m.take(&[p.accent]);
    Ink {
        link,
        link_hover: m.readable(p.accent_hover),
        heading: m.take(&[s.keyword, s.primitive]),
        code: m.take(&[s.string]),
        strong: m.take(&[s.property, p.warning]),
        emphasis: m.take(&[s.ty, s.info]),
        marker: m.take(&[s.constant, p.warning]),
        quote: m.take(&[s.info, s.comment, p.muted]),
    }
}

fn ink(p: &Pal) -> Ink {
    let key = Key { theme: p.theme, generation: p.generation, dark: p.dark, text: p.text, page: p.bg_base, accent: p.accent };
    if let Some((k, ink)) = INK.get()
        && k == key
    {
        return ink;
    }
    let ink = build(p);
    INK.set(Some((key, ink)));
    ink
}

/// `md` in the theme's Markdown colours.
pub(super) fn apply(md: MarkdownStyle, p: &Pal) -> MarkdownStyle {
    let i = ink(p);
    md.heading_color(i.heading)
        .strong_color(i.strong)
        .emphasis_color(i.emphasis)
        .inline_code_text(i.code)
        .link(i.link)
        .link_underline(Color::TRANSPARENT)
        .link_hover(i.link_hover)
        .quote(i.quote, 0.5, 8.0, i.quote)
        .list_bullet_color(i.marker)
        .list_number_color(i.marker)
}
