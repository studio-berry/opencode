//! The storybook's Task checklist story (Composer › Task checklist): the server's checklist as a
//! card over the composer. N finishes the step in hand, W has the chat wait on background work,
//! S stops it, F finishes the list (the card folds to its title), R replays.

use rune::Play;
use serde_json::json;

use crate::App;
use crate::stories::composer::todo::PLAN;
use crate::stories::{Trigger, replay, sid};

pub const KEYS: &[Trigger] = &[
    replay(open),
    Trigger { key: 'n', label: "Finish the step in hand", run: |s, _| { let at = at(s); show(s, at + 1, "running"); } },
    Trigger { key: 'w', label: "Wait on background work", run: |s, _| { let at = at(s); show(s, at, "background"); } },
    Trigger { key: 's', label: "Stop", run: |s, _| { let at = at(s); show(s, at, "stopped"); } },
    Trigger { key: 'f', label: "Finish the list", run: |s, _| show(s, PLAN.len(), "stopped") },
];

fn open(s: &mut App, _: &mut Play<App>) {
    s.finish_stream();
    let id = sid(s);
    s.running.insert(id);
    show(s, 2, "running");
}

fn at(s: &App) -> usize {
    crate::session::checklist::done(s, &sid(s))
}

/// The first `step` steps done, the next one in hand for just under three minutes.
fn show(s: &mut App, step: usize, phase: &str) {
    let started = *s.now_ms - 177_000;
    let steps: Vec<_> = PLAN
        .iter()
        .enumerate()
        .map(|(k, content)| match k.cmp(&step) {
            std::cmp::Ordering::Less => json!({ "content": content, "status": "completed", "ended": started }),
            std::cmp::Ordering::Equal => json!({ "content": content, "status": "in_progress", "started": started }),
            std::cmp::Ordering::Greater => json!({ "content": content, "status": "pending" }),
        })
        .collect();
    let activity = match phase {
        "running" => json!({ "tool": "shell", "detail": "Run the loader tests against the current code", "described": true, "started": started }),
        "background" => json!({ "tool": "subagent", "detail": "Check the migration on old files", "described": true, "started": started }),
        _ => json!(null),
    };
    let checklist = json!({
        "title": "I will move the settings to the new schema, keep old files working, and test both shapes.",
        "steps": steps,
        "updated": started,
        "phase": phase,
        "activity": activity,
    });
    crate::session::checklist::show(s, &sid(s), &checklist);
}

rune_register::register!(crate::stories::STORY_LIST: crate::stories::Story = [
    crate::stories::Story::session("Composer/Task checklist", KEYS),
]);
