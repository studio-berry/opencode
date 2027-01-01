//! Refresh models: the server fetches its model list again, then this window reads it.

use opencode_feature_connect::ConnectHost as _;

use crate::{App, connect::picker_reads, status_toast};

pub(super) fn start(s: &mut App) {
    if !s.composer_ext.pickers.catalog.start_refresh() { return; }
    let dir = s.agent_directory_ref().map(std::borrow::Cow::into_owned);
    s.job_async(move |srv| async move {
        let result = srv.refresh_models(dir.as_deref(), opencode_pickers::refresh::TIMEOUT).await;
        Box::new(move |s: &mut App, _tx: &mut rune::Tx| {
            s.composer_ext.pickers.catalog.finish_refresh();
            match result {
                Ok(()) => {
                    picker_reads::refresh(s);
                    status_toast::succeed(s, opencode_i18n::t!("rune.model.refresh.done"), "");
                }
                Err(_) => status_toast::say(
                    s,
                    opencode_i18n::t!("rune.model.refresh.failed"),
                    opencode_i18n::t!("rune.model.refresh.failed.description"),
                ),
            }
        }) as crate::jobs::Apply
    });
}
