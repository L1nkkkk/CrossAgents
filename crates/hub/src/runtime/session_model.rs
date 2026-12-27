//! A launch preference can be cleared or changed while the driver continues
//! a turn. Keep its actual target with the live session and snapshot it at
//! dispatch. Only the built-in node owns the hub's local refusal table.
use super::*;
use crossagents_core::driver::VERIFIED_MODEL;
use serde_json::{Value, json};

pub(super) enum CodexDefault<'a> {
    Saved,
    Launch,
    Live(&'a Live),
}

#[derive(Clone)]
pub(super) struct SessionModel {
    pub plugin: String,
    pub remote: bool,
    pub login: Option<String>,
    pub id: Option<String>,
    pub image: bool,
    // Persisted only on switches. An adopter can then finish the previous
    // turn on its original model. Message IDs prevent stale matches.
    started: Option<(MessageId, Option<String>, bool)>,
}

pub(super) fn verified(agent: &Agent) -> bool {
    let marker = &agent.config[VERIFIED_MODEL];
    marker.is_object() && marker["session_only"] != true
}

impl Runtime {
    /// Recover the login before replacing the empty preference. A reset
    /// awaiting its first launch has no thread yet. Older session-only
    /// markers are meaningful only while resuming their original thread.
    pub(super) async fn bind_codex_reset(&self, agent: &mut Agent) -> Result<bool, CoreError> {
        let marker = &agent.config[VERIFIED_MODEL];
        if agent.model.is_some()
            || is_remote_agent(agent)
            || !(marker["reset"] == true
                || (marker["session_only"] == true && marker["id"].is_string()))
            || self.driver_kind(agent).await != Some(crossagents_core::DriverKind::CODEX_NATIVE)
        {
            return Ok(false);
        }
        if let Some(thread) = marker["session"].as_str() {
            if agent.context_lost().is_some()
                || agent.config.get(NEW_SESSION).is_some()
                || self.store().last_session_id(agent.id).await?.as_deref() != Some(thread)
            {
                return Ok(false);
            }
        } else if marker["reset"] != true {
            return Ok(false);
        }
        if let Some(account) = marker["account"].as_str() {
            if agent.config["account"]
                .as_str()
                .is_some_and(|id| id != account)
            {
                return Err(CoreError::Conflict(
                    "登录已变化，请重新选择账号和模型".into(),
                ));
            }
            agent.config["account"] = account.to_owned().into();
        }
        Ok(true)
    }

    /// Keep the saved preference empty. Only the launch copy gets a real ID.
    pub(super) async fn select_launch_model(
        &self,
        agent: &mut Agent,
        effort: Option<&str>,
    ) -> Result<Option<bool>, CoreError> {
        if self.bind_codex_reset(agent).await? {
            let thread = agent.config[VERIFIED_MODEL]["session"]
                .as_str()
                .map(str::to_owned);
            return self
                .select_codex_default(agent, effort, CodexDefault::Launch, thread.as_deref())
                .await
                .map(Some);
        }
        self.select_model(agent, effort, ModelInput::Saved).await
    }

    /// Resolve without mutating the driver, then authorize this exact ID on
    /// the same login and immutable publication before any switch or resume.
    pub(super) async fn select_codex_default(
        &self,
        agent: &mut Agent,
        effort: Option<&str>,
        source: CodexDefault<'_>,
        thread: Option<&str>,
    ) -> Result<bool, CoreError> {
        let (Some((accounts, choice)), Some(snapshot)) =
            (&self.catalog, self.plugins.model_snapshot(&agent.plugin))
        else {
            return Err(CoreError::Conflict(
                "无法确认默认模型，请重新选择账号和模型".into(),
            ));
        };
        let login = accounts
            .model_login(agent)
            .await
            .map_err(|err| CoreError::Conflict(format!("{err} · 请重新选择账号和模型")))?;
        if let Some(reason) = login.as_ref().and_then(|a| accounts.model_block(a)) {
            return Err(CoreError::Conflict(format!(
                "{reason} · 请重新选择账号和模型"
            )));
        }
        if !agent.config.is_object() {
            agent.config = json!({});
        }
        let account = login.as_ref().map(|a| a.id.clone());
        if let Some(id) = &account {
            agent.config["account"] = id.clone().into();
        }
        crate::version_gate::check(agent, &self.plugins).await?;
        let driver = self
            .plugins
            .local_driver(&agent.plugin, agent.driver.as_deref())?;
        let id = match source {
            // Passive reads must not spawn an app-server to query the default.
            // Revalidate its last confirmed ID against today's account/catalog.
            CodexDefault::Saved => agent.config[VERIFIED_MODEL]["id"]
                .as_str()
                .ok_or_else(|| CoreError::Conflict("无法确认默认模型".into()))?
                .to_owned(),
            CodexDefault::Live(live) => {
                if live.model.lock().await.login != account {
                    return Err(CoreError::Conflict(
                        "当前会话的登录已变化，请重新选择账号".into(),
                    ));
                }
                live.session.default_model().await?
            }
            CodexDefault::Launch => {
                let env = match &self.setup {
                    Some(setup) => setup.environment(agent).await?,
                    None => Vec::new(),
                };
                let policy = crossagents_core::EgressPolicy::from_env(&env)
                    .unwrap_or_else(|| accounts.default_egress_for(&agent.plugin));
                crossagents_drivers::process::check_proxy(&env, None, policy).await?;
                driver
                    .launch_default_model(command_of(agent), &env, &agent.cwd)
                    .await?
            }
        };
        let catalog = crate::models::Catalog {
            accounts,
            choice,
            snapshot: &snapshot,
            driver: driver.as_ref(),
        };
        let selected = catalog.real_target(login.as_ref(), &id, effort).await?;
        let legacy = snapshot.data.is_none();
        let image = selected
            .as_ref()
            .and_then(|s| s.model.image)
            .unwrap_or(legacy);
        agent.config[VERIFIED_MODEL] = json!({
            "reset": true, "session": thread, "session_only": legacy,
            "id": id, "account": account, "image": image,
            "efforts": selected.and_then(|s| s.model.info.efforts),
        });
        agent.model = Some(id);
        Ok(image)
    }
}

impl SessionModel {
    pub fn new(agent: &Agent, login: Option<String>, image: bool) -> Self {
        Self {
            plugin: agent.plugin.clone(),
            remote: is_remote_agent(agent),
            login: login.or_else(|| crate::accounts::account_of(agent)),
            id: agent.model.clone(),
            image,
            started: None,
        }
    }

    pub fn start_turn(&mut self, message: MessageId) -> Self {
        if self.started.as_ref().is_none_or(|(id, ..)| *id != message) {
            self.started = Some((message, self.id.clone(), self.image));
        }
        let mut turn = self.clone();
        (_, turn.id, turn.image) = turn.started.take().unwrap();
        turn
    }

    pub fn image_for(&self, running: Option<MessageId>) -> bool {
        match &self.started {
            Some((id, _, image)) if Some(*id) == running => *image,
            _ => self.image,
        }
    }

    pub fn needs_adoption_marker(&self) -> bool {
        self.started.is_some()
    }

    pub fn retain_turn(&mut self, running: Option<MessageId>) {
        if self.started.as_ref().map(|(id, ..)| *id) != running {
            self.started = None;
        }
    }

    pub fn marker(&self, agent: &Agent, session: &str) -> Value {
        let mut marker = if verified(agent) || agent.config[VERIFIED_MODEL]["reset"] == true {
            agent.config[VERIFIED_MODEL].clone()
        } else {
            // Binding information alone must never enable exact ACP or
            // managed catalog validation for an ordinary direct ID.
            json!({"session_only":true})
        };
        marker["session"] = session.into();
        marker["account"] = json!(self.login);
        marker["id"] = json!(self.id);
        marker["image"] = self.image.into();
        if let Some(started) = &self.started {
            marker["turn"] = json!(started);
        }
        marker
    }

    pub fn adopt(agent: &mut Agent, session: &str) -> Self {
        let marker = &agent.config[VERIFIED_MODEL];
        let mut model = Self::new(agent, None, marker.is_null());
        if marker["session"].as_str() == Some(session) {
            model.image = marker["image"] == true;
            if let Some(id) = marker.get("id") {
                model.id = id.as_str().map(str::to_owned);
            }
            if let Some(login) = marker.get("account") {
                model.login = login.as_str().map(str::to_owned);
            }
            // Older switch markers only recorded the ID. Keep that target for
            // error attribution, but never grant it the next model's permissions.
            model.started = serde_json::from_value(marker["turn"].clone())
                .ok()
                .or_else(|| {
                    let (message, id) = serde_json::from_value(marker["turn"].clone()).ok()?;
                    Some((message, id, false))
                });
            // Only the adoption spec changes. Keep the saved preference implicit.
            agent.model = model.id.clone();
            agent.config["account"] = json!(model.login);
        }
        model
    }
}
