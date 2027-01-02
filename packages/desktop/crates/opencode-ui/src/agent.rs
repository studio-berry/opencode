//! What the app calls an agent.

/// `build` (its id, or `Build` in a notice, which carries the name) is a thread's Work type; any
/// other agent goes by its own name.
pub fn label(agent: &str) -> String {
    if agent.eq_ignore_ascii_case("build") {
        return opencode_i18n::t!("rune.thread.work").to_owned();
    }
    opencode_kit::model::capitalize(agent)
}
