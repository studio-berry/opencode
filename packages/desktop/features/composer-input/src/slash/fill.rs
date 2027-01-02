//! What picking a command writes in the composer.

use rune::{Mark, MarkRange, TextEdit};

/// Writes `/name ` in the composer, before the draft it holds when `keep`, else in its place.
pub fn fill_command(composer: &mut TextEdit, name: &str, keep: bool) {
    let len = composer.text.len();
    let trimmed_start = composer.text.trim_start();
    let trim_start = len - trimmed_start.len();
    let trimmed = trimmed_start.trim_end();
    let trim_end = trim_start + trimmed.len();
    let prefix = format!("/{name} ");
    let (text, shifted_marks) = if keep && trim_start < trim_end {
        let marks: Vec<MarkRange> = composer
            .pills()
            .filter(|(r, _)| r.start >= trim_start && r.end <= trim_end)
            .map(|(r, id)| {
                let start = prefix.len() + (r.start - trim_start);
                let end = prefix.len() + (r.end - trim_start);
                MarkRange::new(start..end, Mark::Pill(id.to_owned()))
            })
            .collect();
        (format!("{prefix}{trimmed}"), marks)
    } else {
        (prefix, Vec::new())
    };
    composer.undo_group(|c| {
        c.set_selection(0, len);
        c.insert(&text);
        if !shifted_marks.is_empty() {
            c.set_marks(shifted_marks);
        }
    });
}

/// The words that make `/loop <word>` a control of a running loop.
const LOOP_CONTROLS: [&str; 12] =
    ["status", "tree", "runs", "logs", "prune", "pause", "resume", "clear", "budget", "adopt", "reject", "watch"];

/// `text` for `/loop` that always reads as a goal, for one that starts with a control's word
/// ("watch the loss fall").
pub fn loop_goal(text: &str) -> String {
    let text = text.trim();
    let first = text.split_whitespace().next().unwrap_or_default().to_lowercase();
    if LOOP_CONTROLS.contains(&first.as_str()) { format!("Goal: {text}") } else { text.to_owned() }
}
