//! Pinned projects: their sections, under the pinned sessions in the Recent sidebar.

use std::rc::Rc;

use opencode_kit::servers::ServerKey;
use rustc_hash::FxHashMap;

use super::{NavProject, SectionHeading, ViewInput};
use crate::App;
use crate::tabs::pins;

/// A project's section id, shared with the dragged order of Group by Project.
pub(crate) fn section_id(server: &str, project_id: &str) -> String {
    format!("project:{server}\0{project_id}")
}

/// The pinned projects to show, by section id: the open ones among `projects`, which leaves out
/// hidden servers.
pub(crate) fn pinned(s: &App, projects: &[NavProject]) -> Rc<[String]> {
    let here = crate::servers::runtime::active(s);
    let is_closed = |server: &ServerKey, id: &str| {
        if server == here {
            return rune::Tracked::untracked(&s.project_state.closed).iter().any(|c| c == id);
        }
        s.checkout.with_parked_nav(server, |_, closed, _, _, _| closed.iter().any(|c| c == id)).unwrap_or(false)
    };
    pins::state(s)
        .doc
        .projects
        .iter()
        .filter(|pin| projects.iter().any(|p| p.server == pin.server && *p.id == *pin.project_id))
        .filter(|pin| !is_closed(&pin.server, &pin.project_id))
        .map(|pin| section_id(pin.server.as_str(), &pin.project_id))
        .collect()
}

/// Whether section `id` is a pinned project's.
pub(crate) fn is_pinned(input: &ViewInput, id: &str) -> bool {
    input.pinned_projects.iter().any(|p| p == id)
}

/// Takes the pinned projects' sessions out of `body`: each project's section id, heading and
/// sessions, in the pins' order. A project with no sessions keeps its section.
pub(super) fn take_pinned(input: &ViewInput, body: &mut Vec<usize>) -> Vec<(String, SectionHeading, Vec<usize>)> {
    if input.pinned_projects.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<(String, SectionHeading, Vec<usize>)> = Vec::with_capacity(input.pinned_projects.len());
    let mut at: FxHashMap<(&str, &str), usize> = FxHashMap::default();
    for id in input.pinned_projects.iter() {
        let Some(p) = input.projects.iter().find(|p| section_id(p.server.as_str(), &p.id) == *id) else { continue };
        at.insert((p.server.as_str(), &*p.id), out.len());
        let heading = SectionHeading::Project {
            server: Some(p.server.clone()),
            project_id: Some(p.id.to_string()),
            name: p.name.to_string(),
            shelf: None,
        };
        out.push((id.clone(), heading, Vec::new()));
    }
    body.retain(|&idx| {
        let s = &input.sessions[idx];
        let slot = s.project_id.as_deref().and_then(|pid| at.get(&(s.server.as_str(), pid)));
        match slot {
            Some(&i) => {
                out[i].2.push(idx);
                false
            }
            None => true,
        }
    });
    out
}
