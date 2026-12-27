//! Per-login discovery, request coalescing and plugin picker aggregation.
use super::*;

// Serialize receipt registration with Accounts::on_event. The bus may wake
// subscribers before publish() returns the assigned sequence number.
async fn notify_models(
    bus: &EventBus,
    notices: &Mutex<HashSet<u64>>,
    name: String,
) -> Result<(), CoreError> {
    let mut notices = notices.lock().await;
    let event = bus.publish(EventKind::PluginChanged { name }).await?;
    notices.insert(event.seq);
    Ok(())
}

impl ModelReads {
    /// A CLI can replace credentials without touching the Account or sending a
    /// login event. Revoke the ticket and evidence together, even when paused.
    fn invalidate_login(
        &mut self,
        account: &Account,
        provider: &dyn AccountProvider,
        login: LoginStamp,
        bus: &Arc<EventBus>,
    ) {
        if login.is_ok()
            && self
                .entries
                .get(&account.id)
                .is_some_and(|r| r.identity.login != login)
        {
            self.entries.remove(&account.id);
            provider.forget_status(account);
            let bus = bus.clone();
            let id = account.id.clone();
            tokio::spawn(async move {
                let _ = bus.publish(EventKind::AccountQuotaUpdated { id }).await;
            });
        }
    }
}

#[derive(Clone, Copy)]
enum ReadMode {
    Cached,
    Explicit,
    Publication(u64),
}

impl Accounts {
    /// Picker edits change visibility only. Do not signal adapter replacement.
    pub(crate) async fn notify_picker_change(&self, name: String) -> Result<(), CoreError> {
        notify_models(&self.bus, &self.model_notices, name).await
    }

    /// Invalidate pending work in the same critical section as publication.
    /// Retain discovery evidence for this login until a fresh read completes.
    pub(crate) fn publish_model_change(&self, plugin: &str, publish: impl FnOnce()) -> u64 {
        let mut reads = self.model_reads.lock().unwrap();
        reads.next += 1;
        let generation = reads.next;
        reads.publications.insert(plugin.to_owned(), generation);
        for read in reads.entries.values_mut().filter(|r| r.plugin == plugin) {
            read.ticket = 0;
            read.loading = None;
            read.at = Instant::now() - STATUS_TTL;
        }
        publish();
        generation
    }

    /// Only re-read existing logins via the normal risk/egress checked path.
    /// The completion handle belongs to this publication alone.
    pub(crate) async fn refresh_published_models(
        self: &Arc<Self>,
        plugin: &str,
        generation: u64,
        refresh: crate::vendor_source::models::Refresh,
        cli: Option<crossagents_core::driver::ModelDiscovery>,
    ) {
        use crossagents_api_types::ModelRefresh;
        let mut pending = Vec::new();
        let mut failure = None;
        match self.store().list_accounts().await {
            Err(_) => failure = Some("Cannot read the list of accounts"),
            Ok(accounts) => {
                for account in accounts.into_iter().filter(|a| a.provider == plugin) {
                    let Some(provider) = self.get_provider(plugin) else {
                        failure = Some("Account provider unavailable");
                        continue;
                    };
                    let (_, loading, ticket) = self.read_models(
                        account.clone(),
                        provider.clone(),
                        ReadMode::Publication(generation),
                    );
                    match loading {
                        Some(rx) => pending.push((account, provider, ticket, rx)),
                        None => {
                            failure = Some("Login unavailable or policy blocked account discovery")
                        }
                    }
                }
            }
        }
        let bus = self.bus.clone();
        let notices = self.model_notices.clone();
        let name = plugin.to_owned();
        // A default CLI may use a registered login (e.g. agy uses the
        // machine keyring). Never bypass a pause via the driver's own probe.
        let cli = cli.filter(|_| failure.is_none());
        let waiting = cli.is_some() || !pending.is_empty();
        if waiting {
            let _ = notify_models(&bus, &notices, name.clone()).await;
        }
        let accounts = self.clone();
        let finish = async move {
            if let Some(cli) = cli
                && !cli.await
            {
                failure = Some("CLI model discovery failed or was superseded");
            }
            for (account, provider, ticket, rx) in &mut pending {
                if rx.changed().await.is_err() {
                    failure = Some("Account discovery was superseded");
                    continue;
                }
                let result = rx.borrow().clone();
                match result {
                    Err(reason) => failure = Some(reason),
                    Ok(models) => {
                        if accounts
                            .clear_rediscovered(account, provider.as_ref(), *ticket, &models)
                            .await
                            .is_err()
                        {
                            failure = Some("Could not update model availability");
                        }
                    }
                }
            }
            // An earlier login may have been superseded while another was
            // still running. Validate every ticket together at publication.
            {
                let reads = accounts.model_reads.lock().unwrap();
                if reads.publications.get(&name) != Some(&generation)
                    || pending.iter().any(|(account, provider, ticket, _)| {
                        reads.entries.get(&account.id).is_none_or(|r| {
                            r.ticket != *ticket
                                || r.identity.login != login_stamp(account, provider.as_ref())
                        })
                    })
                {
                    failure = Some("Account discovery was superseded");
                }
                *refresh.lock().unwrap_or_else(|p| p.into_inner()) = match failure {
                    Some(reason) => (ModelRefresh::Failed, Some(reason.to_owned())),
                    None => (ModelRefresh::Ready, None),
                };
            }
            let _ = notify_models(&bus, &notices, name).await;
        };
        if waiting {
            tokio::spawn(finish);
        } else {
            finish.await;
        }
    }

    /// Start one read per login. The picker uses the previous snapshot immediately.
    /// Explicit account reads join the same request, including when a client disconnects.
    fn read_models(
        &self,
        mut account: Account,
        provider: Arc<dyn AccountProvider>,
        mode: ReadMode,
    ) -> (Vec<ModelInfo>, Option<ModelCompletion>, u64) {
        let identity = model_identity(&account, provider.as_ref());
        let blocked = identity.login.is_err()
            || self.is_at_risk(&account.id)
            || self.egress_block(&account.id).is_some();
        let local = provider.local_login(&account);
        let mut reads = self.model_reads.lock().unwrap();
        // Enumeration can run after a newer publication. Check the generation
        // while holding the same lock that installs the ticket.
        if let ReadMode::Publication(generation) = mode
            && reads.publications.get(&account.provider) != Some(&generation)
        {
            return (Vec::new(), None, 0);
        }
        reads.invalidate_login(&account, provider.as_ref(), identity.login, &self.bus);
        let mut previous = Vec::new();
        let mut known = false;
        let mut signed_out = local == Some(false);
        if let Some(read) = reads.entries.get(&account.id)
            && identity.can_reuse(&read.identity)
        {
            previous = read.models.clone();
            known = read.known;
            signed_out = local.map_or(read.signed_out, |login| !login);
            if blocked {
                return (previous, None, 0);
            }
            // Only the publication task calls refresh_models. A picker that
            // raced ahead of enumeration may still be serving a provider TTL.
            if (read.loading.is_some() && !matches!(mode, ReadMode::Publication(_)))
                || (matches!(mode, ReadMode::Cached) && read.at.elapsed() < STATUS_TTL)
            {
                return (previous, read.loading.clone(), read.ticket);
            }
        }
        if blocked {
            return (previous, None, 0);
        }
        let (tx, rx) = watch::channel(Err("Account discovery pending"));
        reads.next += 1;
        let ticket = reads.next;
        reads.entries.insert(
            account.id.clone(),
            ModelRead {
                plugin: account.provider.clone(),
                identity,
                ticket,
                probe_started: None,
                at: Instant::now(),
                known,
                signed_out,
                loading: Some(rx.clone()),
                models: previous.clone(),
            },
        );
        drop(reads);

        account.egress = Some(self.egress_for(&account));
        let cache = self.model_reads.clone();
        let statuses = self.statuses.clone();
        let bus = self.bus.clone();
        tokio::spawn(async move {
            // A publication queued on the runtime may already have been
            // superseded. Do not evict a newer provider cache in that case.
            if cache
                .lock()
                .unwrap()
                .entries
                .get(&account.id)
                .is_none_or(|r| r.ticket != ticket)
            {
                return;
            }
            let result = tokio::time::timeout(Duration::from_secs(30), async {
                match mode {
                    ReadMode::Publication(_) => provider.refresh_models(&account).await,
                    _ => provider.discover_models(&account).await,
                }
            })
            .await;
            let login = login_stamp(&account, provider.as_ref());
            let changed = {
                let mut reads = cache.lock().unwrap();
                if !reads
                    .entries
                    .get(&account.id)
                    .is_some_and(|r| r.ticket == ticket)
                {
                    return;
                }
                reads.invalidate_login(&account, provider.as_ref(), login, &bus);
                let Some(read) = reads.entries.get_mut(&account.id) else {
                    // Removed account, changed login or plugin reload. Do not publish stale data.
                    return;
                };
                read.loading = None;
                read.at = Instant::now();
                let Ok(crossagents_core::AccountModels {
                    mut models,
                    known,
                    logged_in,
                    probe_started,
                }) = result
                else {
                    let _ = tx.send(Err("Account model discovery timed out"));
                    return;
                };
                if login.is_err() {
                    let _ = tx.send(Err("Could not verify the account login"));
                    return;
                }
                // A sign-in challenge is evidence even though no picker was
                // returned. A timeout cannot undo it. Only the winning ticket
                // may invalidate a contradictory cached quota.
                let login_changed = if let Some(logged_in) = logged_in {
                    let was_signed_out = read.signed_out;
                    read.signed_out = !logged_in;
                    if logged_in {
                        let mut statuses = statuses.lock().unwrap();
                        if statuses.get(&account.id).is_some_and(|(_, s)| !s.logged_in) {
                            statuses.remove(&account.id);
                        }
                    }
                    was_signed_out != read.signed_out
                } else {
                    false
                };
                // Only verified packages may supply aliases. An account adapter
                // can describe its own models, never redirect a request.
                for model in &mut models {
                    model.aliases = None;
                }
                // Report the outcome of this ticket independently of the data
                // we retain for display. An unknown result never widens access.
                // Local credential checks (e.g. Gemini) independently gate
                // selection. A public CLI list can still refresh successfully.
                let rejected = logged_in == Some(false) || (read.signed_out && local.is_none());
                let changed = if rejected {
                    read.models.clear();
                    read.known = false;
                    login_changed
                } else if !known && (read.known || models.is_empty()) {
                    login_changed
                } else {
                    let changed = login_changed || read.models != models || read.known != known;
                    read.known = known;
                    read.models = models.clone();
                    changed
                };
                if !read.signed_out {
                    read.probe_started = probe_started;
                }
                let outcome = if rejected {
                    Err("Account is signed out")
                } else if known {
                    Ok(models)
                } else {
                    Err("Account discovery returned no authoritative model list")
                };
                let _ = tx.send(outcome);
                changed
            };
            if changed {
                let _ = bus
                    .publish(EventKind::AccountQuotaUpdated { id: account.id })
                    .await;
            }
        });
        (previous, Some(rx), ticket)
    }

    fn cached_models(&self, account: &Account, provider: &dyn AccountProvider) -> Vec<ModelInfo> {
        let identity = model_identity(account, provider);
        let mut reads = self.model_reads.lock().unwrap();
        reads.invalidate_login(account, provider, identity.login, &self.bus);
        reads
            .entries
            .get(&account.id)
            .filter(|r| identity.can_reuse(&r.identity))
            .map(|r| r.models.clone())
            .unwrap_or_default()
    }

    pub async fn models(&self, id: &str) -> Result<Vec<ModelInfo>, CoreError> {
        let account = self.store().get_account(id).await?;
        let provider = self.provider(&account.provider)?;
        let (previous, pending, ticket) =
            self.read_models(account.clone(), provider.clone(), ReadMode::Explicit);
        let Some(mut pending) = pending else {
            return Ok(previous);
        };
        let result = if pending.changed().await.is_ok() {
            pending.borrow().clone().ok()
        } else {
            None
        };
        if let Some(models) = result {
            self.clear_rediscovered(&account, provider.as_ref(), ticket, &models)
                .await?;
        }
        // A closed channel can also mean the login changed during discovery.
        Ok(self.cached_models(&account, provider.as_ref()))
    }

    /// A new Hub ticket can wrap a much older CLI probe. Only its original
    /// start time can order the result against a persisted model refusal.
    async fn clear_rediscovered(
        &self,
        account: &Account,
        provider: &dyn AccountProvider,
        ticket: u64,
        models: &[ModelInfo],
    ) -> Result<(), CoreError> {
        let id = &account.id;
        let current = || {
            let login = login_stamp(account, provider);
            self.model_reads
                .lock()
                .unwrap()
                .entries
                .get(id)
                .filter(|r| r.ticket == ticket && r.identity.login == login && r.known)
                .and_then(|r| r.probe_started)
        };
        if !models.is_empty()
            && let Some(started) = current()
        {
            let ids = models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>();
            self.store()
                .clear_discovered_models(&account.provider, id, &ids, started, &|| {
                    current().is_some()
                })
                .await?;
        }
        Ok(())
    }

    /// Read rows and their provenance under the same login ticket. Never mix
    /// metadata from a second request with the first request’s model IDs.
    pub(crate) fn evidence(&self, account: &Account) -> (Vec<ModelInfo>, bool) {
        let Some(provider) = self.get_provider(&account.provider) else {
            return (Vec::new(), false);
        };
        let identity = model_identity(account, provider.as_ref());
        let mut reads = self.model_reads.lock().unwrap();
        reads.invalidate_login(account, provider.as_ref(), identity.login, &self.bus);
        reads
            .entries
            .get(&account.id)
            .filter(|read| identity.can_reuse(&read.identity))
            .map(|read| (read.models.clone(), read.known))
            .unwrap_or_default()
    }

    pub(crate) async fn catalog_accounts(&self, plugin: &str) -> Result<Vec<Account>, CoreError> {
        let Some(provider) = self.get_provider(plugin) else {
            return Ok(Vec::new());
        };
        let accounts: Vec<_> = self
            .store()
            .list_accounts()
            .await?
            .into_iter()
            .filter(|a| a.provider == plugin)
            .collect();
        for account in &accounts {
            self.read_models(account.clone(), provider.clone(), ReadMode::Cached);
        }
        Ok(accounts)
    }

    /// For the source notice only. Never expose login IDs or adapter metadata
    /// in the notice, and do not initiate discovery when listing sources.
    pub(crate) fn discovered_ids(&self, plugin: &str) -> HashSet<String> {
        self.model_reads
            .lock()
            .unwrap()
            .entries
            .values()
            .filter(|read| read.plugin == plugin && read.known)
            .flat_map(|read| read.models.iter().map(|m| m.id.clone()))
            .collect()
    }

    pub(super) fn model_login_state(
        &self,
        account: &Account,
        provider: &dyn AccountProvider,
    ) -> Option<bool> {
        provider.local_login(account).or_else(|| {
            self.model_reads
                .lock()
                .unwrap()
                .entries
                .get(&account.id)
                .filter(|read| read.signed_out && read.plugin == account.provider)
                .map(|_| false)
        })
    }

    pub(crate) fn model_block(&self, account: &Account) -> Option<String> {
        let id = &account.id;
        self.risk_reason(id)
            .or_else(|| self.egress_block(id))
            .or_else(|| {
                let logged_in = self
                    .get_provider(&account.provider)
                    .and_then(|provider| self.model_login_state(account, provider.as_ref()))
                    .or_else(|| {
                        let status = self.cached_status(id)?;
                        (!status.login_unknown).then_some(status.logged_in)
                    });
                (logged_in == Some(false)).then(|| "account is signed out".to_owned())
            })
    }

    /// The model ids the plugin's logins report, each once, in first-seen order.
    pub async fn offered_models(&self, plugin: &str) -> Vec<String> {
        let Ok(provider) = self.provider(plugin) else {
            return Vec::new();
        };
        let Ok(accounts) = self.store().list_accounts().await else {
            return Vec::new();
        };
        let mut models = Vec::new();
        let mut seen = HashSet::new();
        for account in accounts.into_iter().filter(|a| a.provider == plugin) {
            let (cached, _, _) = self.read_models(account, provider.clone(), ReadMode::Cached);
            for model in cached {
                if seen.insert(model.id.clone()) {
                    models.push(model.id);
                }
            }
        }
        models
    }

    /// Resolve the same login as agent_env, never the union used by the plugin picker.
    pub async fn models_for_agent(
        &self,
        agent: &Agent,
    ) -> Result<Option<Vec<ModelInfo>>, CoreError> {
        let Some((account, pending)) = self.begin_model_login(agent).await? else {
            return Ok(None);
        };
        if let Some(mut pending) = pending {
            let _ = tokio::time::timeout(Duration::from_secs(3), pending.changed()).await;
        }
        Ok(Some(self.evidence(&account).0))
    }

    pub(crate) async fn model_login(&self, agent: &Agent) -> Result<Option<Account>, CoreError> {
        let Some((account, pending)) = self.begin_model_login(agent).await? else {
            return Ok(None);
        };
        // The picker can display partial results after three seconds. A cold
        // selection must wait for the bounded probe itself, or it can admit
        // an account just before the CLI confirms logout or an empty picker.
        if let Some(mut pending) = pending
            && pending.changed().await.is_err()
        {
            return Err(CoreError::Conflict(
                "Account discovery was superseded".into(),
            ));
        }
        Ok(Some(account))
    }

    async fn begin_model_login(
        &self,
        agent: &Agent,
    ) -> Result<Option<(Account, Option<ModelCompletion>)>, CoreError> {
        let Some(id) = self.account_for(agent).await else {
            return Ok(None);
        };
        let account = self.store().get_account(&id).await?;
        check_account_provider(&agent.plugin, &account)?;
        let Some(provider) = self.get_provider(&agent.plugin) else {
            return Ok(Some((account, None)));
        };
        let (models, pending, _) = self.read_models(account.clone(), provider, ReadMode::Cached);
        Ok(Some((account, pending.filter(|_| models.is_empty()))))
    }

    /// Per-model reasoning effort levels reported by `plugin`'s cached account model lists.
    /// Non-blocking: reads what `offered_models` already cached; first account to report a
    /// model wins.
    pub async fn offered_model_efforts(
        &self,
        plugin: &str,
    ) -> std::collections::BTreeMap<String, Vec<String>> {
        let Ok(accounts) = self.store().list_accounts().await else {
            return std::collections::BTreeMap::new();
        };
        let Ok(provider) = self.provider(plugin) else {
            return std::collections::BTreeMap::new();
        };
        let mut by_model = std::collections::BTreeMap::new();
        for account in accounts.into_iter().filter(|a| a.provider == plugin) {
            for model in self.cached_models(&account, provider.as_ref()) {
                if let Some(levels) = &model.efforts {
                    by_model
                        .entry(model.id.clone())
                        .or_insert_with(|| levels.clone());
                }
            }
        }
        by_model
    }
}
