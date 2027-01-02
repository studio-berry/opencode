//! The order a person gives the provider groups on Settings › Models, which the model list follows.
//! The providers of one Console connection show as a single block: others move past the whole block,
//! and its own move only inside it.

use opencode_kit::model::Model;

use super::ConsoleIds;
use crate::host::SettingsHost;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Step {
    Up,
    Down,
}

/// `groups` in the saved order. Providers it does not name keep their usual order, after the rest.
pub(super) fn apply(s: &dyn SettingsHost, groups: &mut [(String, Vec<&Model>)]) {
    let saved = s.provider_order();
    if !saved.is_empty() {
        groups.sort_by_key(|(id, _)| saved.iter().position(|x| x == id).unwrap_or(usize::MAX));
    }
}

/// The order after `provider` takes one step, or none when it is already at that end.
/// `shown` holds every provider on the page, in the order it shows them.
pub(super) fn moved(shown: &[String], console: Option<&ConsoleIds>, saved: &[String], provider: &str, step: Step) -> Option<Vec<String>> {
    let managed = |id: &str| console.is_some_and(|cg| cg.contains(id));
    let mut blocks: Vec<Vec<&String>> = Vec::new();
    let mut block = None;
    for id in shown {
        match block {
            Some(at) if managed(id) => {
                let inside: &mut Vec<&String> = &mut blocks[at];
                inside.push(id);
            }
            _ => {
                if managed(id) {
                    block = Some(blocks.len());
                }
                blocks.push(vec![id]);
            }
        }
    }
    let to = |at: usize, len: usize| match step {
        Step::Up => at.checked_sub(1),
        Step::Down => Some(at + 1).filter(|next| *next < len),
    };
    let at = blocks.iter().position(|ids| ids.iter().any(|id| *id == provider))?;
    if managed(provider) {
        let inside = &mut blocks[at];
        let from = inside.iter().position(|id| *id == provider)?;
        let next = to(from, inside.len())?;
        inside.swap(from, next);
    } else {
        let next = to(at, blocks.len())?;
        blocks.swap(at, next);
    }
    let mut next: Vec<String> = blocks.into_iter().flatten().cloned().collect();
    // A provider that is not connected now keeps its place for when it is back.
    for (place, id) in saved.iter().enumerate() {
        if !shown.contains(id) {
            next.insert(place.min(next.len()), id.clone());
        }
    }
    Some(next)
}
