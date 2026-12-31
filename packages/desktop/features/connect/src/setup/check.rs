//! Checks an API key: save it, send one small request, and drop it again if the provider refuses.
//!
//! The server can only use a key it has stored, so the key is saved before the request. It is kept
//! only when the provider accepted it, which includes a request it throttled or ran out of quota on.

use std::time::Duration;

use opencode_kit::async_task::sleep_async;
use opencode_kit::client::Server;
use opencode_kit::integration::location_query;
use serde_json::{Value, json};

/// The most models the last step lists.
const LISTED: usize = 4;
/// How often the new provider's models are looked for, [`SETTLE`] apart, after the key is saved. That
/// outlasts the 5 s the server gives OpenCode to say what the key's workspace has.
const TRIES: u32 = 13;
const SETTLE: Duration = Duration::from_millis(500);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const OPENCODE: &str = "opencode";
const GO: &str = "opencode-go";

#[derive(Clone)]
pub struct CheckRequest {
    pub attempt: u32,
    pub provider: String,
    pub dir: Option<String>,
    pub key: String,
}

// Written out so a log line never holds the key.
impl std::fmt::Debug for CheckRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CheckRequest").field("attempt", &self.attempt).field("provider", &self.provider).finish_non_exhaustive()
    }
}

#[derive(Clone, Debug)]
pub struct CheckReply {
    pub attempt: u32,
    pub result: Result<Ready, KeyError>,
}

/// The key works: the models to start on, the preselected one first.
#[derive(Clone, Debug)]
pub struct Ready {
    /// The provider the models are listed under.
    pub group: String,
    pub models: Vec<Starter>,
    /// The credential this check saved, when the server listed a new one.
    pub credential: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Starter {
    pub provider: String,
    pub id: String,
    pub name: String,
    /// USD per million tokens, in and out, when the catalog has a price.
    pub price: Option<(f64, f64)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum KeyError {
    /// Nothing was typed.
    Required,
    /// The provider refused the key.
    Refused,
    /// The provider knows the key but its account can't pay for the request; its own words.
    Unpaid(String),
    /// The check couldn't finish, so the key is neither good nor bad; why.
    Unchecked(String),
}

struct Group {
    name: String,
    models: Vec<Starter>,
}

pub async fn check(srv: &Server, request: CheckRequest) -> CheckReply {
    let CheckRequest { attempt, provider, dir, key } = request;
    CheckReply { attempt, result: Box::pin(save_and_probe(srv, &provider, dir.as_deref(), &key)).await }
}

async fn save_and_probe(srv: &Server, provider: &str, dir: Option<&str>, key: &str) -> Result<Ready, KeyError> {
    let before = credentials(srv, provider, dir).await.map_err(KeyError::Unchecked)?;
    srv.connect_key(provider, dir, key, None).await.map_err(KeyError::Unchecked)?;
    let credential = credentials(srv, provider, dir).await.ok().and_then(|now| now.into_iter().find(|id| !before.contains(id)));
    match probe(srv, provider, dir).await {
        Ok(group) => Ok(Ready { group: group.name, models: group.models, credential }),
        Err(error) => {
            if let Some(id) = credential {
                drop(srv.credential_remove(&id).await);
            }
            Err(error)
        }
    }
}

async fn credentials(srv: &Server, provider: &str, dir: Option<&str>) -> Result<Vec<String>, String> {
    let found = srv.integration(provider, dir).await?;
    Ok(found.connections.into_iter().filter(|c| c.credential).map(|c| c.id).collect())
}

/// Sends one request to the first model of each provider the key brings, until one accepts it. An
/// OpenCode key without a Go plan is refused by Go's models and still works for the others.
async fn probe(srv: &Server, provider: &str, dir: Option<&str>) -> Result<Group, KeyError> {
    let mut groups = groups(srv, provider, dir).await.map_err(KeyError::Unchecked)?;
    for _ in 1..TRIES {
        if settled(provider, &groups) {
            break;
        }
        sleep_async(SETTLE).await;
        groups = self::groups(srv, provider, dir).await.map_err(KeyError::Unchecked)?;
    }
    let mut error = KeyError::Unchecked(opencode_i18n::t!("rune.connect.setup.key.noModels").to_owned());
    for group in groups {
        match ask(srv, &group.models[0]).await {
            Ok(()) => return Ok(group),
            Err(e @ KeyError::Unchecked(_)) => return Err(e),
            // An unpaid account says more than a refusal, whichever of them came first.
            Err(e) => {
                if !matches!(error, KeyError::Unpaid(_)) {
                    error = e;
                }
            }
        }
    }
    Err(error)
}

/// Whether every provider the key brings is listed. OpenCode's own models show up at once and Go's
/// only after OpenCode names the workspace's plan, so a key without one waits out every try.
fn settled(provider: &str, groups: &[Group]) -> bool {
    match provider {
        OPENCODE => groups.iter().any(|g| g.models.iter().any(|m| m.provider == GO)),
        _ => !groups.is_empty(),
    }
}

/// The providers a key for `provider` brings and the models to start on, OpenCode Go's first.
async fn groups(srv: &Server, provider: &str, dir: Option<&str>) -> Result<Vec<Group>, String> {
    let query = location_query(dir);
    let providers = srv.call("GET", &format!("/api/provider{query}"), None).await?;
    let models = srv.call("GET", &format!("/api/model{query}"), None).await?;
    let default = srv.call("GET", &format!("/api/model/default{query}"), None).await.unwrap_or_default();
    let mut brought: Vec<(&str, &str)> = rows(&providers)
        .iter()
        .filter(|p| p["id"].as_str() == Some(provider) || p["integrationID"].as_str() == Some(provider))
        .filter_map(|p| Some((p["id"].as_str()?, p["name"].as_str().unwrap_or(provider))))
        .collect();
    brought.sort_by_key(|(id, _)| *id != GO);
    Ok(brought
        .into_iter()
        .filter_map(|(id, name)| {
            let mut list: Vec<&Value> = rows(&models).iter().filter(|m| m["providerID"].as_str() == Some(id) && starts(m)).collect();
            list.sort_by_key(|m| default["data"]["providerID"].as_str() != Some(id) || m["id"] != default["data"]["id"]);
            let models: Vec<Starter> = list.into_iter().filter_map(|m| starter(id, m)).take(LISTED).collect();
            (!models.is_empty()).then(|| Group { name: name.to_owned(), models })
        })
        .collect())
}

fn rows(v: &Value) -> &[Value] {
    v["data"].as_array().map_or(&[], Vec::as_slice)
}

/// A chat model that costs money: a free one answers without a valid key, so it proves nothing.
fn starts(m: &Value) -> bool {
    let free = price(m).is_some_and(|(input, output)| input <= 0.0 && output <= 0.0);
    m["type"].as_str().is_none_or(|t| t == "chat") && m["enabled"].as_bool() != Some(false) && m["status"].as_str() != Some("deprecated") && !free
}

fn price(m: &Value) -> Option<(f64, f64)> {
    let cost = m["cost"].as_array()?.iter().find(|c| c["tier"].is_null())?;
    Some((cost["input"].as_f64()?, cost["output"].as_f64()?))
}

fn starter(provider: &str, m: &Value) -> Option<Starter> {
    let id = m["id"].as_str()?;
    Some(Starter {
        provider: provider.to_owned(),
        id: id.to_owned(),
        name: m["name"].as_str().unwrap_or(id).to_owned(),
        price: price(m),
    })
}

/// One short request to `model`. The server may still be loading the new provider's models where
/// it generates, so a model it doesn't know yet is asked for again.
async fn ask(srv: &Server, model: &Starter) -> Result<(), KeyError> {
    let body = json!({ "prompt": "Reply with OK.", "model": { "providerID": model.provider, "id": model.id } });
    let mut tries = 1;
    loop {
        let (status, answer, _) = srv
            .plugin_request("POST", "/api/experimental/generate/text", Some(body.clone()), None, &[], Some(REQUEST_TIMEOUT))
            .await
            .map_err(KeyError::Unchecked)?;
        if (200..300).contains(&status) {
            return Ok(());
        }
        if status == 404 && tries < TRIES {
            tries += 1;
            sleep_async(SETTLE).await;
            continue;
        }
        return verdict(status, answer.unwrap_or_default());
    }
}

/// What a failed request says about the key (`Generate.ProviderRequestError`'s `reason`).
fn verdict(status: u16, answer: Value) -> Result<(), KeyError> {
    let message = answer["message"].as_str().filter(|m| !m.is_empty()).map_or_else(|| format!("HTTP {status}"), str::to_owned);
    match answer["reason"].as_str() {
        // The provider read the key and answered about the request instead.
        Some("rate_limit" | "content_filter" | "invalid_request") => Ok(()),
        Some("authentication") if about_money(&message) => Err(KeyError::Unpaid(message)),
        Some("authentication") => Err(KeyError::Refused),
        _ => Err(KeyError::Unchecked(message)),
    }
}

/// OpenCode answers an empty balance or a missing plan with the same 401 as a wrong key.
fn about_money(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    ["credit", "balance", "billing", "payment", "subscri"].iter().any(|word| lower.contains(word))
}
