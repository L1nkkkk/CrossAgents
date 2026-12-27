//! One immutable publication per operation. Never use the picker union to
//! authorize a request, and never read the default CLI home for a bound login.
use super::ModelChoice;
use crate::accounts::Accounts;
use crossagents_core::{Account, Agent, CoreError, Driver, DriverKind, ModelInfo};
use crossagents_plugins::model_overlay::{
    Discovery, EffectiveCatalog, EffectiveModel, MergeInputs, ModelFacts, ModelScope,
    ModelSnapshot, ResolvedChoice, merge_models, resolve_model, resolve_saved_model,
};
use std::collections::HashSet;

pub(crate) struct Catalog<'a> {
    pub accounts: &'a Accounts,
    pub driver: &'a dyn Driver,
    pub snapshot: &'a ModelSnapshot,
    pub choice: &'a ModelChoice,
}

fn facts(rows: Vec<ModelInfo>) -> Vec<ModelFacts> {
    rows.into_iter()
        .map(|mut info| {
            info.aliases = None;
            if info.name == info.id {
                info.name.clear();
            }
            ModelFacts {
                image: info.image,
                info,
            }
        })
        .collect()
}

fn detail(model: &EffectiveModel) -> ModelInfo {
    let mut info = model.info.clone();
    info.image = model.image;
    info.aliases = (!model.aliases.is_empty()).then(|| model.aliases.clone());
    info
}

fn reselect(err: impl std::fmt::Display) -> CoreError {
    CoreError::Conflict(format!("{err} · 请重新选择账号、模型或推理档位"))
}

impl Catalog<'_> {
    async fn scoped(
        &self,
        login: Option<&Account>,
        for_session: bool,
    ) -> Result<(EffectiveCatalog, bool), CoreError> {
        let plugin = self.driver.name();
        let id = login.map(|a| a.id.as_str());
        let (rows, known) = login.map(|a| self.accounts.evidence(a)).unwrap_or_default();
        let rows = facts(rows);
        let account = if known {
            Discovery::Known(&rows)
        } else if rows.is_empty() {
            Discovery::Unknown
        } else {
            Discovery::Fallback(&rows)
        };
        let kind = self.driver.kind();
        // RPC registration describes the adapter itself. Other drivers' discovery
        // reads the default CLI login, which may be unrelated to this account.
        let listed = if login.is_none() || kind.is_driver_rpc() {
            facts(self.driver.discovered_models())
        } else {
            Vec::new()
        };
        let cli = if listed.is_empty() {
            Discovery::Unknown
        } else {
            Discovery::Known(&listed)
        };
        let local = &self.snapshot.local;
        let config: Vec<_> = local.config.iter().map(ModelFacts::id).collect();
        let directory: Vec<_> = local.directory.iter().map(ModelFacts::id).collect();
        let mut hard = Vec::new();
        let mut seen = HashSet::new();
        for model in rows
            .iter()
            .chain(&listed)
            .chain(&config)
            .chain(&directory)
            .map(|m| &m.info.id)
            .chain(
                self.snapshot
                    .data
                    .iter()
                    .flat_map(|p| p.models())
                    .map(|m| &m.id),
            )
            .chain(
                crossagents_plugins::builtin::config(plugin)
                    .into_iter()
                    .flat_map(|c| &c.models),
            )
        {
            if !seen.insert(model) {
                continue;
            }
            let levels = if kind == DriverKind::CURSOR_NATIVE || kind == DriverKind::GEMINI_NATIVE {
                Some(Vec::new())
            } else if kind.is_driver_rpc() {
                // The adapter's registration is already accounted for in cli.
                // model_efforts() can also return static profile defaults.
                None
            } else if login.is_none() || kind == DriverKind::ANTIGRAVITY_NATIVE {
                self.driver.model_efforts(model)
            } else {
                None
            };
            if let Some(levels) = levels {
                let mut row = ModelFacts::id(model);
                row.info.efforts = Some(levels);
                hard.push(row);
            }
        }
        let denied: Vec<_> = self
            .accounts
            .store()
            .unavailable_models(plugin, id.unwrap_or(""))
            .await?
            .into_iter()
            .map(|id| (id, "previous request reported model unavailable".into()))
            .collect();
        let block = login.and_then(|account| self.accounts.model_block(account));
        let scope = ModelScope {
            node: None,
            plugin: plugin.into(),
            account: id.map(str::to_owned),
            driver: kind.as_str().into(),
            revision: self.snapshot.revision.clone(),
        };
        let inputs = MergeInputs {
            config: &config,
            directory: &directory,
            config_efforts: &local.config_efforts,
            directory_efforts: &local.directory_efforts,
            vendor_efforts: Some(&local.vendor_efforts),
            account,
            cli,
            driver: &hard,
            // ACP negotiates the transport later. Keep the independent model
            // limit for the live session, but never advertise it ahead of negotiation.
            transport_image: self
                .driver
                .capabilities()
                .attachments
                .map(|a| a.image)
                .or_else(|| (for_session && kind.is_acp()).then_some(true)),
            denied: &denied,
            blocked: block.as_deref(),
            ..Default::default()
        };
        let catalog =
            merge_models(self.snapshot.data.as_deref(), scope, &inputs).map_err(reselect)?;
        Ok((catalog, known || !listed.is_empty() || block.is_some()))
    }

    pub(crate) async fn login(
        &self,
        account: &Account,
    ) -> Result<(Vec<ModelInfo>, bool), CoreError> {
        let (catalog, known) = self.scoped(Some(account), false).await?;
        let mut rows: Vec<_> = catalog.models().map(detail).collect();
        self.filter_aliases(&mut rows);
        Ok((
            rows,
            known || !catalog.blocked.is_empty() && catalog.all_models.is_empty(),
        ))
    }

    fn filter_aliases(&self, rows: &mut [ModelInfo]) {
        let shown = self.choice.filter(
            self.driver.name(),
            rows.iter().map(|m| m.id.clone()).collect(),
        );
        for row in rows {
            if !shown.contains(&row.id) {
                row.aliases = None;
            }
        }
    }

    /// All rows for settings (including local pins) and the subset that may
    /// actually be offered. Never return a blocked pin through filter fallback.
    pub(crate) async fn aggregate(&self) -> Result<(Vec<ModelInfo>, Vec<String>), CoreError> {
        let mut usable = HashSet::new();
        let accounts = self.accounts.catalog_accounts(self.driver.name()).await?;
        let mut rows = Vec::new();
        let mut collisions = HashSet::new();
        if accounts.is_empty() {
            let (catalog, _) = self.scoped(None, false).await?;
            usable.extend(catalog.models().map(|m| m.info.id.clone()));
            rows.extend(catalog.all_models.iter().map(detail));
        } else {
            for account in &accounts {
                let (catalog, _) = self.scoped(Some(account), false).await?;
                usable.extend(catalog.models().map(|m| m.info.id.clone()));
                collisions.extend(catalog.disabled_aliases);
                for model in catalog.all_models.iter().map(detail) {
                    if let Some(old) = rows.iter_mut().find(|m| m.id == model.id) {
                        if old.name != model.name {
                            old.name.clear();
                        }
                        if old.description != model.description {
                            old.description = None;
                        }
                        if old.credit_multiplier != model.credit_multiplier {
                            old.credit_multiplier = None;
                        }
                        if old.efforts != model.efforts {
                            old.efforts = None;
                        }
                        if old.context_window != model.context_window {
                            old.context_window = None;
                        }
                        if old.image != model.image {
                            old.image = None;
                        }
                        if old.aliases != model.aliases {
                            old.aliases = None;
                        }
                    } else {
                        rows.push(model);
                    }
                }
            }
        }
        for row in &mut rows {
            if let Some(aliases) = &mut row.aliases {
                aliases.retain(|a| !collisions.contains(a));
                if aliases.is_empty() {
                    row.aliases = None;
                }
            }
        }
        let offered = self.choice.filter(
            self.driver.name(),
            rows.iter()
                .filter(|m| usable.contains(&m.id))
                .map(|m| m.id.clone())
                .collect(),
        );
        for row in &mut rows {
            if !offered.contains(&row.id) {
                row.aliases = None;
            }
        }
        Ok((rows, offered))
    }

    /// Resolve before writing the agent or calling a live session. A persisted
    /// value is always an ID, including if a later release adds a matching alias.
    pub(crate) async fn select(
        &self,
        agent: &Agent,
        requested: &str,
        effort: Option<&str>,
        saved: bool,
    ) -> Result<ResolvedChoice, CoreError> {
        let login = self.accounts.model_login(agent).await.map_err(reselect)?;
        let (catalog, _) = self.scoped(login.as_ref(), true).await?;
        let selected = if saved {
            resolve_saved_model(&catalog, requested, effort)
        } else {
            resolve_model(&catalog, requested, effort)
        }
        .map_err(reselect)?;
        if requested != selected.model.info.id {
            let visible = self.choice.filter(
                &agent.plugin,
                catalog.models().map(|m| m.info.id.clone()).collect(),
            );
            if !visible.contains(&selected.model.info.id) {
                return Err(reselect("alias target is hidden"));
            }
        }
        Ok(selected)
    }

    /// A CLI default or inherited selection is already a real ID. A legacy ID
    /// keeps the old transport behavior, but never overrides a known limit.
    pub(crate) async fn real_target(
        &self,
        login: Option<&Account>,
        id: &str,
        effort: Option<&str>,
    ) -> Result<Option<ResolvedChoice>, CoreError> {
        let (catalog, known) = self.scoped(login, true).await?;
        if self.snapshot.data.is_none()
            && !known
            && catalog.unavailable.is_none()
            && !catalog.blocked.contains_key(id)
            && !catalog.all_models.iter().any(|m| m.info.id == id)
        {
            return Ok(None);
        }
        resolve_saved_model(&catalog, id, effort)
            .map(Some)
            .map_err(reselect)
    }
}
