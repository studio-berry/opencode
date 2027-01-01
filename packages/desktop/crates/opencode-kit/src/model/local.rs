/// The apps whose models run on the user's own machine, by provider id.
const LOCAL_APPS: [&str; 2] = ["lmstudio", "ollama"];

/// Whether `provider`'s model `id` runs on the user's own machine. Ollama also lists models it runs
/// in its own cloud, which end in `-cloud` or `:cloud`.
pub fn runs_locally(provider: &str, id: &str) -> bool {
    LOCAL_APPS.contains(&provider) && !(provider == "ollama" && (id.ends_with("-cloud") || id.ends_with(":cloud")))
}
