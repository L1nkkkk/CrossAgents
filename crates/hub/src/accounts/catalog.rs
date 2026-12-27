//! Per-login discovery, request coalescing and plugin picker aggregation.
use super::*;

// Serialize receipt registration with Accounts::on_event. The bus may wake
// subscribers before publish() returns the assigned sequence number.
async fn notify_models(bus: &EventBus, notices: &Mutex<HashSet<u64>>, name: String) {
    let mut notices = notices.lock().await;
    if let Ok(event) = bus.publish(EventKind::PluginChanged { name }).await {
        notices.insert(event.seq);
    }
}

impl ModelReads {
    /// A CLI can replace credentials without touching the Account or sending a
    /// login event. Revoke the ticket and evidence together, even when paused.
    fn invalidate_login(
        &mut self,
        account: &Account,
        provider: &dyn AccountProvider,
        login: Option<(std::time::SystemTime, u64)>,
        bus: &Arc<EventBus>,
    ) {
        if self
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

impl Accounts {
    /// Invalidate pending work in the same critical section as publication.
    /// Retain discovery evidence for this login until a fresh read completes.
    pub(crate) fn publish_model_change(&self, plugin: &str, publish: impl FnOnce()) {
        let mut reads = self.model_reads.lock().unwrap();
        for read in reads.entries.values_mut().filter(|r| r.plugin == plugin) {
            read.ticket = 0;
            read.loading = None;
            read.at = Instant::now() - STATUS_TTL;
        }
        publish();
    }

    /// Only re-read existing logins via the normal risk/egress checked path.
    /// The completion handle belongs to this publication alone.
    pub(crate) async fn refresh_published_models(
        &self,
        plugin: &str,
        refresh: crate::vendor_source::models::Refresh,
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
                    match self.read_models(account, provider, true).1 {
                        Some(rx) => pending.push(rx),
                        None => failure = Some("Risk or egress policy blocked account discovery"),
                    }
                }
            }
        }
        let bus = self.bus.clone();
        let notices = self.model_notices.clone();
        let name = plugin.to_owned();
        let waiting = !pending.is_empty();
        if waiting {
            notify_models(&bus, &notices, name.clone()).await;
        }
        let finish = async move {
            for mut rx in pending {
                if rx.changed().await.is_err() {
                    failure = Some("Model discovery timed out or was superseded");
                } else if rx.borrow().is_empty() {
                    failure = Some("No model evidence returned for an account");
                }
            }
            *refresh.lock().unwrap_or_else(|p| p.into_inner()) = match failure {
                Some(reason) => (ModelRefresh::Failed, Some(reason.to_owned())),
                None => (ModelRefresh::Ready, None),
            };
            notify_models(&bus, &notices, name).await;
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
        refresh: bool,
    ) -> (Vec<ModelInfo>, Option<watch::Receiver<Vec<ModelInfo>>>, u64) {
        let identity = model_identity(&account, provider.as_ref());
        let blocked = self.is_at_risk(&account.id) || self.egress_block(&account.id).is_some();
        let mut reads = self.model_reads.lock().unwrap();
        reads.invalidate_login(&account, provider.as_ref(), identity.login, &self.bus);
        let mut previous = Vec::new();
        if let Some(read) = reads.entries.get(&account.id)
            && read.identity == identity
        {
            previous = read.models.clone();
            if blocked {
                return (previous, None, 0);
            }
            if read.loading.is_some() || (!refresh && read.at.elapsed() < STATUS_TTL) {
                return (previous, read.loading.clone(), read.ticket);
            }
        }
        if blocked {
            return (previous, None, 0);
        }
        let (tx, rx) = watch::channel(Vec::new());
        reads.next += 1;
        let ticket = reads.next;
        reads.entries.insert(
            account.id.clone(),
            ModelRead {
                plugin: account.provider.clone(),
                identity,
                ticket,
                started: Utc::now(),
                at: Instant::now(),
                loading: Some(rx.clone()),
                models: previous.clone(),
            },
        );
        drop(reads);

        account.egress = Some(self.egress_for(&account));
        let cache = self.model_reads.clone();
        let bus = self.bus.clone();
        tokio::spawn(async move {
            let result =
                tokio::time::timeout(Duration::from_secs(30), provider.models(&account)).await;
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
                let Ok(models) = result else { return };
                // A legacy empty Vec carries no evidence of a reliable removal.
                // Keep this login's prior restrictions until it answers again.
                if models.is_empty() && login.is_some() && !read.models.is_empty() {
                    return;
                }
                let changed = read.models != models;
                read.models = models.clone();
                let _ = tx.send(models);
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
            .filter(|r| r.identity == identity)
            .map(|r| r.models.clone())
            .unwrap_or_default()
    }

    pub async fn models(&self, id: &str) -> Result<Vec<ModelInfo>, CoreError> {
        let account = self.store().get_account(id).await?;
        let provider = self.provider(&account.provider)?;
        let (previous, pending, ticket) = self.read_models(account.clone(), provider.clone(), true);
        let Some(mut pending) = pending else {
            return Ok(previous);
        };
        if pending.changed().await.is_ok() {
            let models = pending.borrow().clone();
            let current = || {
                let login = login_stamp(&account, provider.as_ref());
                self.model_reads
                    .lock()
                    .unwrap()
                    .entries
                    .get(id)
                    .filter(|r| r.ticket == ticket && r.identity.login == login)
                    .map(|r| r.started)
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
        }
        // A closed channel can also mean the login changed during discovery.
        Ok(self.cached_models(&account, provider.as_ref()))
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
            let (cached, _, _) = self.read_models(account, provider.clone(), false);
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
        let Some(id) = self.account_for(agent).await else {
            return Ok(None);
        };
        let account = self.store().get_account(&id).await?;
        check_account_provider(&agent.plugin, &account)?;
        let Some(provider) = self.get_provider(&agent.plugin) else {
            return Ok(Some(Vec::new()));
        };
        let (mut models, pending, _) = self.read_models(account.clone(), provider.clone(), false);
        if models.is_empty()
            && let Some(mut pending) = pending
            && let Ok(Ok(())) =
                tokio::time::timeout(Duration::from_secs(3), pending.changed()).await
        {
            models = self.cached_models(&account, provider.as_ref());
        }
        Ok(Some(models))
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
