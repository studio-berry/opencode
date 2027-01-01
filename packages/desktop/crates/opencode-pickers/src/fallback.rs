//! The model a chat starts on when nobody picked one for it.
//!
//! Selecting a cloud model is the consent to use it, so nothing here picks one nobody selected: the
//! order is the configured model, the one picked last, then a local one. The server applies the same
//! rule (`Model.default` in `packages/core/src/model.ts`).

use crate::{Model, ModelRef, Pickers};
use opencode_kit::model::runs_locally;

impl Pickers {
    /// The model `agent` names, while the catalog lists it. A local one that is gone, such as when
    /// its app is closed, is kept: the chat then fails by name instead of moving to another model.
    pub fn agent_model(&self, agent: &str) -> Option<&ModelRef> {
        self.catalog
            .agent_models
            .get(agent)
            .filter(|m| !self.models_loaded() || self.is_model_available(m) || runs_locally(&m.provider, &m.id))
    }

    /// The model when neither the session nor its agent names one: the configured model, else the
    /// most recent pick, else a local model, each only while a connected provider lists it, with its
    /// remembered speed applied. `None` asks the user to select one.
    pub fn fallback_model(&self) -> Option<ModelRef> {
        self.fallback_model_ref().map(|(provider, id, variant)| ModelRef {
            id: id.to_owned(),
            provider: provider.to_owned(),
            variant: variant.to_owned(),
        })
    }

    /// Borrowed `(provider, id, variant)` form of [`Self::fallback_model`] (zero-allocation when
    /// `"{provider}:{id}"` is `<= 128` bytes; falls back to a heap `String` via `with_model_key`
    /// for longer keys).
    pub fn fallback_model_ref(&self) -> Option<(&str, &str, &str)> {
        let (provider, id, variant) = self.selected_before().or_else(|| {
            let m = self.catalog.models.iter().find(|m| self.offers(m.provider()) && !m.is_speed() && runs_locally(m.provider(), m.id()))?;
            Some((m.provider(), m.id(), ""))
        })?;
        let (provider, id) = self.remembered_speed_parts(provider, id);
        Some((provider, id, variant))
    }

    /// The configured model or the most recent pick that is still listed. A local one that is gone
    /// ends the search, so an older cloud pick never takes its place.
    fn selected_before(&self) -> Option<(&str, &str, &str)> {
        let cat = &*self.catalog;
        if let Some(c) = cat.configured.as_ref() {
            if self.offers(&c.provider) && cat.models.find_first_ref(&c.provider, &c.id).is_some() {
                return Some((&c.provider, &c.id, &c.variant));
            }
            if runs_locally(&c.provider, &c.id) {
                return None;
            }
        }
        for key in &self.prefs.recent {
            let listed: Option<&Model> = cat.models.find_key(self.standard_key_ref(key)).filter(|m| self.offers(m.provider()));
            if let Some(m) = listed {
                return Some((m.provider(), m.id(), ""));
            }
            if key.split_once(':').is_some_and(|(provider, id)| runs_locally(provider, id)) {
                return None;
            }
        }
        None
    }

    /// Whether `provider` is connected, or nothing says which are.
    fn offers(&self, provider: &str) -> bool {
        let order = &self.catalog.provider_order;
        order.is_empty() || order.iter().any(|p| p == provider)
    }
}
