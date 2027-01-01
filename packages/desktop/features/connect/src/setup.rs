//! First-run setup: choose local models or a cloud provider, then bring an API key.
//!
//! Provider, key and starting model are three steps after the choice. A key is checked with one
//! small request before the last step, and a key that fails the check is not kept. Providers that
//! sign in another way, and the full provider list, hand over to the Connect dialog.

mod bars;
pub mod check;
mod other;
mod published;
mod view;

use rune::machine::Effects;
use rune::{Key, KeyEvent, TextEdit, Tx};
use opencode_kit::model::runs_locally;
use opencode_kit::servers::ServerKey;

use crate::run::{ConnectJob, ConnectReply, ConnectRequest};
use crate::{Connect, ConnectHost, Modal, ModalEvent, catalog};
use check::{CheckReply, CheckRequest, KeyError, Starter};

pub use view::layer;

/// Overlay stack identifier for the first-run setup (`opencode_kernel::OverlayStack`).
pub const OVERLAY_ID: &str = "dialog.connect.setup";

/// Where a provider's key is made: the site mid-sentence, the site on its button, and the page.
struct Site {
    from: &'static str,
    button: &'static str,
    url: &'static str,
}

/// Providers whose key this setup asks for itself.
static KEYED: [(&str, Site); 4] = [
    ("opencode", Site { from: "the OpenCode Console", button: "Console", url: "https://opencode.ai/console?utm_source=opencode-desktop&utm_medium=app&utm_campaign=setup" }),
    ("openai", Site { from: "the OpenAI Platform", button: "OpenAI Platform", url: "https://platform.openai.com/api-keys" }),
    ("anthropic", Site { from: "the Claude Console", button: "Claude Console", url: "https://console.anthropic.com/settings/keys" }),
    ("google", Site { from: "Google AI Studio", button: "Google AI Studio", url: "https://aistudio.google.com/apikey" }),
];

/// Local model apps the server finds by itself, and where to get them.
const LOCAL: [(&str, &str, &str); 2] = [
    ("lmstudio", "LM Studio", "https://lmstudio.ai/download"),
    ("ollama", "Ollama", "https://ollama.com/download"),
];

/// The provider whose key is being set up.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Provider {
    pub id: String,
    pub name: String,
}

pub enum KeyPhase {
    Editing,
    Failed(KeyError),
    /// Waiting for the reply to the latest attempt; replies to earlier ones are stale.
    Checking,
}

pub enum Step {
    Choose,
    Provider,
    Key { provider: Provider, entry: Box<TextEdit>, phase: KeyPhase },
    /// The key works. `credential` is the one this setup saved, when the server listed a new one.
    /// `selected` counts through `models`, then `other`: a model picked from the rest of the catalog.
    Model {
        provider: Provider,
        group: String,
        models: Vec<Starter>,
        other: Option<Starter>,
        selected: usize,
        credential: Option<String>,
    },
}

pub struct Setup {
    pub server: ServerKey,
    pub dir: Option<String>,
    /// Attempts started so far.
    pub attempts: u32,
    pub step: Step,
}

pub enum Event {
    UseKey,
    Picked(Provider),
    Back,
    Submitted,
    Checked(CheckReply),
    Selected(usize),
    PickedOther(Starter),
    Started,
}

pub enum Effect {
    Check { attempt: u32, provider: String, key: String },
    /// Remove a saved credential nobody is using.
    Forget(String),
    /// Read the catalogs again so the pickers list the new models.
    Sync,
    Start(Starter),
    Focus(&'static str),
}

impl Setup {
    pub fn new(server: ServerKey, dir: Option<String>) -> Self {
        Self { server, dir, attempts: 0, step: Step::Choose }
    }

    pub fn step(&mut self, event: Event) -> Effects<Effect> {
        match (&mut self.step, event) {
            (Step::Choose, Event::UseKey) => {
                self.step = Step::Provider;
                Effects::one(Effect::Focus("setup-provider-opencode"))
            }
            (Step::Provider, Event::Picked(provider)) => self.enter_key(provider),
            (Step::Provider, Event::Back) => {
                self.step = Step::Choose;
                Effects::one(Effect::Focus("setup-use-key"))
            }
            (Step::Key { .. }, Event::Back) => {
                self.step = Step::Provider;
                Effects::one(Effect::Focus("setup-provider-opencode"))
            }
            (Step::Key { phase: KeyPhase::Checking, .. }, Event::Submitted) => Effects::none(),
            (Step::Key { provider, entry, phase }, Event::Submitted) => {
                let key = entry.text.trim().to_owned();
                if key.is_empty() {
                    *phase = KeyPhase::Failed(KeyError::Required);
                    return Effects::one(Effect::Focus("setup-key"));
                }
                self.attempts += 1;
                *phase = KeyPhase::Checking;
                Effects::one(Effect::Check { attempt: self.attempts, provider: provider.id.clone(), key })
            }
            (Step::Key { provider, phase: phase @ KeyPhase::Checking, .. }, Event::Checked(reply))
                if reply.attempt == self.attempts =>
            {
                match reply.result {
                    Ok(ready) => {
                        self.step = Step::Model {
                            provider: provider.clone(),
                            group: ready.group,
                            models: ready.models,
                            other: None,
                            selected: 0,
                            credential: ready.credential,
                        };
                        Effects::two(Effect::Sync, Effect::Focus("setup-start"))
                    }
                    Err(error) => {
                        *phase = KeyPhase::Failed(error);
                        Effects::one(Effect::Focus("setup-key"))
                    }
                }
            }
            // The check was left before it finished: don't keep a key nobody confirmed.
            (_, Event::Checked(reply)) => reply.forget(),
            (Step::Model { provider, credential, .. }, Event::Back) => {
                let (provider, credential) = (provider.clone(), credential.take());
                let mut effects = self.enter_key(provider);
                if let Some(id) = credential {
                    effects.push(Effect::Forget(id));
                }
                effects
            }
            (Step::Model { models, other, selected, .. }, Event::Selected(index))
                if index < models.len() + usize::from(other.is_some()) =>
            {
                *selected = index;
                Effects::none()
            }
            (Step::Model { models, other, selected, .. }, Event::PickedOther(model)) => {
                *selected = models.len();
                *other = Some(model);
                Effects::none()
            }
            (Step::Model { models, other, selected, .. }, Event::Started) => {
                chosen(models, other.as_ref(), *selected).cloned().map_or_else(Effects::none, |m| Effects::one(Effect::Start(m)))
            }
            _ => Effects::none(),
        }
    }

    fn enter_key(&mut self, provider: Provider) -> Effects<Effect> {
        self.step = Step::Key { provider, entry: Box::new(crate::focused("")), phase: KeyPhase::Editing };
        Effects::one(Effect::Focus("setup-key"))
    }
}

/// The model the last step starts with.
fn chosen<'a>(models: &'a [Starter], other: Option<&'a Starter>, selected: usize) -> Option<&'a Starter> {
    models.get(selected).or(other)
}

impl CheckReply {
    fn forget(self) -> Effects<Effect> {
        match self.result.ok().and_then(|ready| ready.credential) {
            Some(id) => Effects::one(Effect::Forget(id)),
            None => Effects::none(),
        }
    }
}

impl Connect {
    /// The first-run setup while it is open.
    pub fn setup(&self) -> Option<&Setup> {
        match &self.modal {
            Modal::Setup(setup) => Some(setup),
            _ => None,
        }
    }

    pub fn setup_mut(&mut self) -> Option<&mut Setup> {
        match &mut self.modal {
            Modal::Setup(setup) => Some(setup),
            _ => None,
        }
    }

    pub(crate) fn setup_entry_mut(&mut self) -> Option<&mut TextEdit> {
        match self.setup_mut().map(|s| &mut s.step) {
            Some(Step::Key { entry, phase: KeyPhase::Editing | KeyPhase::Failed(_), .. }) => Some(entry),
            _ => None,
        }
    }
}

/// Opens the setup on its first choice.
pub fn open(host: &mut dyn ConnectHost, tx: &mut Tx) {
    tx.instant();
    host.before_dialog_open();
    let (server, dir) = (host.server_key(), host.agent_directory().filter(|d| !d.is_empty()));
    catalog::sync_catalogs_on(host, &server, dir.clone());
    crate::apply_modal(host, ModalEvent::OpenSetup(Box::new(Setup::new(server, dir))), tx);
}

/// Closes the setup, keeping a key that passed its check.
pub fn close(host: &mut dyn ConnectHost, tx: &mut Tx) {
    if host.connect().setup().is_none() {
        return;
    }
    tx.instant();
    crate::apply_modal(host, ModalEvent::CloseSetup, tx);
}

/// Runs one event through the setup and its effects.
pub fn event(host: &mut dyn ConnectHost, event: Event, tx: &mut Tx) {
    let Some(setup) = host.connect_mut().setup_mut() else { return };
    let (server, dir) = (setup.server.clone(), setup.dir.clone());
    let effects = setup.step(event);
    tx.instant();
    run(host, &server, dir, effects, tx);
}

/// A finished check, for the open setup or, once it is closed, only to drop the unconfirmed key.
pub(crate) fn checked(host: &mut dyn ConnectHost, server: &ServerKey, reply: CheckReply, tx: &mut Tx) {
    let open = host.connect().setup().is_some_and(|s| host.same_peer_key(&s.server, server));
    if open {
        event(host, Event::Checked(reply), tx);
    } else {
        run(host, server, None, reply.forget(), tx);
    }
}

fn run(host: &mut dyn ConnectHost, server: &ServerKey, dir: Option<String>, effects: Effects<Effect>, tx: &mut Tx) {
    for effect in effects {
        match effect {
            Effect::Check { attempt, provider, key } => {
                let job = if host.can_write() {
                    let request = CheckRequest { attempt, provider, dir: dir.clone(), key };
                    ConnectJob::Server { delay: std::time::Duration::ZERO, request: ConnectRequest::CheckKey(Box::new(request)) }
                } else {
                    let result = Err(KeyError::Unchecked(crate::run::read_only()));
                    ConnectJob::Defer { reply: ConnectReply::KeyChecked(Box::new(CheckReply { attempt, result })) }
                };
                host.spawn_job_on(server, job);
            }
            Effect::Forget(account) => {
                host.spawn_job_on(server, ConnectJob::Server {
                    delay: std::time::Duration::ZERO,
                    request: ConnectRequest::CredentialRemove { account },
                });
            }
            Effect::Sync => catalog::sync_catalogs_on(host, server, dir.clone()),
            Effect::Start(model) => {
                host.reveal_models(&[format!("{}:{}", model.provider, model.id)]);
                host.select_composer_model(&model.provider, &model.id, tx);
                close(host, tx);
            }
            Effect::Focus(key) => tx.focus(key, false),
        }
    }
}

/// Picks `id`: a provider with a plain key goes to the key step, any other to the Connect dialog.
fn pick(host: &mut dyn ConnectHost, id: &str, name: &str, tx: &mut Tx) {
    if keyed(id).is_some() {
        event(host, Event::Picked(Provider { id: id.to_owned(), name: name.to_owned() }), tx);
    } else {
        crate::open(host, Some(id), false, tx);
    }
}

fn keyed(id: &str) -> Option<&'static Site> {
    KEYED.iter().find(|(provider, _)| *provider == id).map(|(_, site)| site)
}

/// The first local app with models, and its first model's id.
fn local_model(host: &dyn ConnectHost) -> Option<(&'static str, &'static str, String)> {
    LOCAL.iter().find_map(|&(id, name, _)| {
        host.models().iter().find(|m| m.provider() == id && runs_locally(id, m.id())).map(|m| (id, name, m.id().to_owned()))
    })
}

fn use_local(host: &mut dyn ConnectHost, tx: &mut Tx) {
    let Some((provider, _, id)) = local_model(host) else { return };
    let chosen = host.current_model_key().is_some_and(|key| key.split_once(':').is_some_and(|(provider, id)| runs_locally(provider, id)));
    if !chosen {
        host.select_composer_model(provider, &id, tx);
    }
    close(host, tx);
}

/// Escape skips the setup; on the last step the arrows move the choice.
pub fn key(host: &mut dyn ConnectHost, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let Some(setup) = host.connect().setup() else { return false };
    let (count, selected) = match &setup.step {
        Step::Model { models, other, selected, .. } => (models.len() + usize::from(other.is_some()), *selected),
        _ => (0, 0),
    };
    let listed = count - usize::from(matches!(&setup.step, Step::Model { other: Some(_), .. }));
    if ev.key == Key::Escape {
        close(host, tx);
        return true;
    }
    if count > 0
        && let Some(step) = opencode_ui::popover::nav_step_tx(ev, false, tx)
    {
        let next = if step > 0 { (selected + 1) % count } else { (selected + count - 1) % count };
        event(host, Event::Selected(next), tx);
        tx.focus(if next < listed { format!("setup-model-{next}") } else { other::ROW.to_owned() }, true);
        return true;
    }
    false
}
