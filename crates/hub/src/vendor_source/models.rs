//! Official model packages. The selector is never a plugin name or filesystem path.
//! Lock order for a switch is plugin mutations -> source state -> publication.
//! The network phase holds none of these locks.
use super::*;
use crossagents_api_types::{ModelOverlayChanges, ModelOverlayStatus, ModelRefresh};
use crossagents_plugins::{
    builtin,
    model_overlay::{
        LocalModels, MAX_MODEL_BYTES, MODEL_FILE, ModelSnapshot, VerifiedData, parse_model_overlay,
    },
};
use official::{Overlay, Release, Slot, conflict, directory, read_regular};
use std::sync::Arc;

struct Models(String);
type Store = OfficialStore<Models>;

impl Slot for Models {
    type Entry = ModelOverlayEntry;
    type Data = VerifiedData;
    const FILE: &'static str = MODEL_FILE;
    const STATE: &'static str = "state.json";

    fn path(&self) -> PathBuf {
        PathBuf::from("vendor-model-overlays")
            .join("v1")
            .join(&self.0)
    }

    fn check_target(&self, _: &Path) -> Result<()> {
        ensure!(builtin::config(&self.0).is_some(), "unknown model vendor");
        Ok(())
    }

    fn signed_entry(&self, bytes: &[u8]) -> Result<Self::Entry> {
        parse_model_index(bytes)?
            .into_iter()
            .find(|entry| entry.name() == self.0)
            .context("model package missing from signed index")
    }

    fn identity(entry: &Self::Entry) -> Result<(Version, String)> {
        Ok((entry.version().clone(), entry.sha256().to_owned()))
    }

    fn compatible(entry: &Self::Entry) -> Result<()> {
        entry.check_hub_version(crate::VERSION)
    }

    fn payload(path: &Path, entry: &Self::Entry, _: &Release) -> Result<Self::Data> {
        directory(path)?;
        for item in fs::read_dir(path)? {
            ensure!(
                item?.file_name() == MODEL_FILE,
                "unexpected model package file"
            );
        }
        let bytes = read_regular(&path.join(MODEL_FILE), MAX_MODEL_BYTES)?;
        parse_model_overlay(entry, &bytes)
    }
}

fn store(trust: &PluginTrust, source: &str, name: &str) -> Result<Store> {
    ensure!(
        source == OFFICIAL_SOURCE_ID
            && builtin::config(name).is_some()
            && crossagents_core::validate_slug(name).is_ok(),
        "invalid official model selector"
    );
    Ok(trust.official.for_slot(Models(name.to_owned())))
}

fn release(data: Option<&VerifiedData>) -> VendorRelease {
    match data {
        None => VendorRelease::BuiltIn,
        Some(data) => VendorRelease::Official {
            version: data.entry().version().to_string(),
        },
    }
}

fn changes(
    name: &str,
    from: Option<&VerifiedData>,
    to: Option<&VerifiedData>,
) -> ModelOverlayChanges {
    // Compare two independent patches of the same baseline. Include explicit
    // tombstones even for discovery-only IDs absent from the built-in list.
    let base = &builtin::config(name).unwrap().models;
    let mut ids: BTreeSet<_> = base.iter().cloned().collect();
    for data in [from, to].into_iter().flatten() {
        ids.extend(data.models().iter().map(|m| m.id.clone()));
        ids.extend(data.remove().iter().cloned());
    }
    let mut diff = ModelOverlayChanges {
        from: release(from),
        to: release(to),
        added: vec![],
        removed: vec![],
        changed: vec![],
    };
    for id in ids {
        let old = from.and_then(|d| d.models().iter().find(|m| m.id == id));
        let new = to.and_then(|d| d.models().iter().find(|m| m.id == id));
        let removed = |d: Option<&VerifiedData>| d.is_some_and(|d| d.remove().contains(&id));
        let (was_removed, now_removed) = (removed(from), removed(to));
        if now_removed != was_removed {
            if now_removed {
                diff.removed.push(id);
            } else {
                diff.added.push(id);
            }
        } else if old != new {
            if base.contains(&id) || (old.is_some() && new.is_some()) {
                diff.changed.push(id);
            } else if new.is_some() {
                diff.added.push(id);
            } else {
                diff.removed.push(id);
            }
        }
    }
    diff
}

pub(crate) type Refresh = Arc<Mutex<(ModelRefresh, Option<String>)>>;

#[derive(Clone)]
struct Published {
    snapshot: Arc<ModelSnapshot>,
    disk: String,
    changes: Option<ModelOverlayChanges>,
    notice: Option<String>,
    refresh: Refresh,
}

impl Published {
    fn new(state: &SwitchState, data: Option<VerifiedData>, local: LocalModels) -> Self {
        Self {
            snapshot: Arc::new(ModelSnapshot {
                revision: Uuid::new_v4().to_string(),
                data: data.map(Arc::new),
                local,
            }),
            disk: state.token(),
            changes: None,
            notice: None,
            refresh: Arc::new(Mutex::new((ModelRefresh::Ready, None))),
        }
    }

    fn data(&self) -> Option<&VerifiedData> {
        self.snapshot.data.as_deref()
    }

    fn check_local(&self, data: &VerifiedData) -> Result<()> {
        Self::validate_local(&self.snapshot.local, data)
    }

    fn validate_local(local: &LocalModels, data: &VerifiedData) -> Result<()> {
        data.check_local_ids(
            local
                .config
                .iter()
                .chain(&local.directory)
                .map(String::as_str),
        )
    }

    fn checked_state(&self, store: &Store) -> Result<SwitchState> {
        let state = store.read()?;
        if state.high_water.is_none() {
            store.check_empty_history()?;
        }
        ensure!(
            self.disk == state.token(),
            "model state changed on disk, refresh plugins"
        );
        if let Some(active) = &state.active {
            let data = store.verify(active)?;
            self.check_local(&data)?;
            ensure!(
                Some(&data) == self.data(),
                "model publication differs from disk"
            );
        }
        Ok(state)
    }
}

#[derive(Default)]
pub(crate) struct Publications(Mutex<BTreeMap<String, Published>>);

impl Publications {
    fn get(&self, name: &str) -> Option<Published> {
        self.0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(name)
            .cloned()
    }

    fn set(&self, name: &str, registry: &PluginRegistry, next: Published) {
        registry.publish_model_snapshot(name, next.snapshot.clone());
        self.0
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(name.to_owned(), next);
    }

    /// A successful sync invalidates discovery tickets, never the active
    /// publication or its rollback revision. Called under the source lock.
    pub(super) fn refresh_accounts(
        &self,
        accounts: &Arc<Accounts>,
        registry: &PluginRegistry,
        candidates: &[ModelOverlayEntry],
    ) -> Vec<tokio::task::JoinHandle<()>> {
        let mut jobs = Vec::new();
        for (name, _) in builtin::all() {
            let Some(slot) = self.get(name) else { continue };
            if slot.data().is_none() && !candidates.iter().any(|e| e.name() == name) {
                continue;
            }
            let refresh = Arc::new(Mutex::new((ModelRefresh::Pending, None)));
            let generation = accounts.publish_model_change(name, || {
                let mut published = self.0.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(current) = published.get_mut(name)
                    && Arc::ptr_eq(&current.snapshot, &slot.snapshot)
                {
                    current.refresh = refresh.clone();
                }
            });
            let cli = registry
                .local_driver(name, None)
                .ok()
                .and_then(|driver| driver.refresh_model_discovery());
            let name = name.clone();
            let accounts = accounts.clone();
            jobs.push(tokio::spawn(async move {
                accounts
                    .refresh_published_models(&name, generation, refresh, cli)
                    .await;
            }));
        }
        jobs
    }

    /// Startup and explicit reload only. Recovery never promotes an unreferenced
    /// directory or treats an unsigned disk cache entry as an install candidate.
    pub(crate) fn reload(
        &self,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        trusted: &[Overlay],
        warnings: &mut Vec<String>,
    ) -> Vec<String> {
        let mut changed = Vec::new();
        for (name, _) in builtin::all() {
            let current = self.get(name);
            let mut local = LocalModels::default();
            if let Some(cfg) = trust.config_plugins().get(name) {
                local.config.clone_from(&cfg.models);
                local.config_efforts.clone_from(&cfg.efforts);
            }
            if let Some((_, cfg, _)) = trusted.iter().find(|(n, _, _)| n == name) {
                local.directory.clone_from(&cfg.models);
                if name != official::NAME || trust.codex_release() == VendorRelease::Local {
                    local.directory_efforts.clone_from(&cfg.efforts);
                }
            }
            if let Some(cfg) = registry.config(name) {
                local.vendor_efforts = cfg.efforts;
            }
            let load = || -> Result<Published> {
                let store = store(trust, OFFICIAL_SOURCE_ID, name)?;
                let state = store.read()?;
                let mut notice = None;
                let data = store
                    .recover(&state, &mut notice, |data| {
                        Published::validate_local(&local, data)
                    })?
                    .map(|(_, data)| data);
                let state = if notice.is_some() {
                    store.read()?
                } else {
                    state
                };
                let mut next = Published::new(&state, data, local.clone());
                next.notice = notice;
                if let Some(data) = next.data() {
                    next.check_local(data)?;
                }
                Ok(next)
            };
            let mut next = match load() {
                Ok(next) => next,
                Err(err) => {
                    let warning = format!("{name} model overlay: {err:#}");
                    warnings.push(warning.clone());
                    // A failed recovery commit keeps the last in-memory snapshot.
                    let mut next = current
                        .clone()
                        .filter(|old| old.snapshot.local == local)
                        .unwrap_or_else(|| Published::new(&SwitchState::default(), None, local));
                    next.notice = Some(warning);
                    self.set(name, registry, next);
                    continue;
                }
            };
            if let Some(old) = current {
                if old.disk == next.disk
                    && old.snapshot.local == next.snapshot.local
                    && old.data() == next.data()
                {
                    continue;
                }
                if old.data() != next.data() {
                    next.changes = Some(changes(name, old.data(), next.data()));
                } else {
                    next.changes = old.changes;
                }
                changed.push(name.clone());
            }
            self.set(name, registry, next);
        }
        changed
    }
}

struct Plan {
    entry: ModelOverlayEntry,
    proof: Arc<Proof>,
    url: Url,
    token: String,
}

fn candidate<'a>(state: &'a State, name: &str) -> Option<&'a ModelOverlayEntry> {
    state
        .cache
        .get(OFFICIAL_SOURCE_ID)?
        .current
        .as_ref()?
        .models
        .iter()
        .find(|e| e.name() == name)
}

fn preflight(
    state: &State,
    store: &Store,
    name: &str,
    published: &Published,
    live: &SwitchState,
) -> Result<Plan> {
    let source = state.source(OFFICIAL_SOURCE_ID)?;
    ensure!(
        source.official,
        "model packages require the built-in official source"
    );
    let catalog =
        current_catalog(source, state.cache.get(OFFICIAL_SOURCE_ID)).map_err(anyhow::Error::msg)?;
    let proof = catalog
        .proof
        .clone()
        .context("missing official signature")?;
    let entry = candidate(state, name).context("no model candidate in the current index")?;
    store.check_candidate(live, entry)?;
    ensure!(
        !catalog.consumed.contains(name),
        "sync the official source again after a model switch"
    );
    let url = resolve_file_url(&catalog.fetched_from, entry.url())?;
    let token = sha256_hex(&serde_json::to_vec(&(
        OFFICIAL_SOURCE_ID,
        "model_overlays_v1",
        name,
        catalog.sync_id,
        entry.url(),
        entry.sha256(),
        entry.min_hub_version().to_string(),
        &published.disk,
        &published.snapshot.revision,
    ))?);
    Ok(Plan {
        entry: entry.clone(),
        proof,
        url,
        token,
    })
}

fn rollback_target(store: &Store, published: &Published, live: &SwitchState) -> Result<Target> {
    let target = live
        .previous
        .as_ref()
        .context("no previous model release is available")?;
    if let Target::Official(r) = target {
        published.check_local(&store.verify(r)?)?;
    }
    Ok(target.clone())
}

pub(super) fn statuses(state: &State, trust: &PluginTrust) -> Vec<ModelOverlayStatus> {
    let mut result = Vec::new();
    for (name, _) in builtin::all() {
        let Some(published) = trust.models.get(name) else {
            continue;
        };
        let store = store(trust, OFFICIAL_SOURCE_ID, name).expect("validated built-in");
        let entry = candidate(state, name);
        let live = published.checked_state(&store);
        if entry.is_none()
            && live.as_ref().is_ok_and(|s| s.high_water.is_none())
            && published.notice.is_none()
        {
            continue;
        }
        let (install, rollback) = match &live {
            Ok(live) => (
                preflight(state, &store, name, &published, live).map_err(|err| format!("{err:#}")),
                rollback_target(&store, &published, live).map_err(|err| format!("{err:#}")),
            ),
            Err(err) => (Err(format!("{err:#}")), Err(format!("{err:#}"))),
        };
        let (refresh, refresh_error) = published
            .refresh
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mut notes = published.notice.clone().into_iter().collect::<Vec<_>>();
        let local = &published.snapshot.local;
        if !local.config.is_empty() || !local.directory.is_empty() {
            notes.push("Local models pin the available IDs".into());
        }
        if !local.config_efforts.is_empty() || !local.directory_efforts.is_empty() {
            notes.push("Local effort limits apply".into());
        }
        let unverified = entry.is_some_and(|e| published.data().is_none_or(|d| d.entry() != e))
            && state
                .cache
                .get(OFFICIAL_SOURCE_ID)
                .and_then(|c| c.current.as_ref())
                .is_some_and(|c| !c.consumed.contains(name));
        if unverified {
            notes.push("Candidate payload has not been verified".into());
        }
        result.push(ModelOverlayStatus {
            name: name.clone(),
            source_id: OFFICIAL_SOURCE_ID.to_owned(),
            status: VendorSwitchStatus {
                current: release(published.data()),
                candidate_version: entry.map(|e| e.version().to_string()),
                revision: live.ok().map(|_| published.snapshot.revision.clone()),
                blocked_reason: install.as_ref().err().cloned(),
                install_token: install.ok().map(|plan| plan.token),
                rollback_blocked_reason: rollback.as_ref().err().cloned(),
                rollback_target: rollback.ok().map(|t| t.public()),
            },
            refresh,
            refresh_error,
            changes: if unverified { None } else { published.changes },
            notice: (!notes.is_empty()).then(|| notes.join(". ")),
        });
    }
    result
}

struct Switch<'a> {
    name: &'a str,
    trust: &'a PluginTrust,
    registry: &'a PluginRegistry,
    accounts: &'a Arc<Accounts>,
    store: Store,
}

impl Switch<'_> {
    fn current(&self) -> Result<(Published, SwitchState)> {
        let published = self
            .trust
            .models
            .get(self.name)
            .context("model registry not initialized")?;
        let live = published.checked_state(&self.store)?;
        Ok((published, live))
    }

    fn plan(&self, state: &State, token: Option<&str>) -> Result<(Plan, Published, SwitchState)> {
        let (published, live) = self.current()?;
        let plan = preflight(state, &self.store, self.name, &published, &live)?;
        ensure!(
            token == Some(&plan.token),
            "missing or stale model installation token"
        );
        Ok((plan, published, live))
    }

    fn commit(
        &self,
        state: &mut State,
        old: Published,
        live: SwitchState,
        next: SwitchState,
        action: VendorSwitchAction,
    ) -> Result<(VendorSwitchOutcome, Refresh, u64)> {
        let data = next
            .active
            .as_ref()
            .map(|r| self.store.verify(r))
            .transpose()?;
        if let Some(data) = &data {
            old.check_local(data)?;
        }
        let mut published = Published::new(&next, data, old.snapshot.local.clone());
        let diff = changes(self.name, old.data(), published.data());
        let outcome = VendorSwitchOutcome {
            action,
            previous: diff.from.clone(),
            current: diff.to.clone(),
            revision: published.snapshot.revision.clone(),
        };
        published.changes = Some(diff);
        let refresh: Refresh = Arc::new(Mutex::new((ModelRefresh::Pending, None)));
        published.refresh = refresh.clone();
        if let Some(r) = &live.active {
            self.store.verify(r)?;
        }
        self.store.commit(&live, &next)?;
        let generation = self.accounts.publish_model_change(self.name, || {
            self.trust.models.set(self.name, self.registry, published);
        });
        if let Some(catalog) = state
            .cache
            .get_mut(OFFICIAL_SOURCE_ID)
            .and_then(|c| c.current.as_mut())
        {
            catalog.consumed.insert(self.name.to_owned());
        }
        self.store.prune_retired(&live, &next);
        Ok((outcome, refresh, generation))
    }

    fn install(
        &self,
        state: &mut State,
        token: Option<&str>,
        stage: &Path,
    ) -> Result<(VendorSwitchOutcome, Refresh, u64)> {
        let (plan, published, live) = self.plan(state, token)?;
        let prepared = self.store.store(&live, stage, &plan.entry, &plan.proof)?;
        let next = SwitchState {
            revision: Uuid::new_v4(),
            active: Some(prepared.release.clone()),
            previous: Some(
                live.active
                    .clone()
                    .map_or(Target::BuiltIn, Target::Official),
            ),
            high_water: Some(prepared.release.clone()),
        };
        let result = self.commit(state, published, live, next, VendorSwitchAction::Install)?;
        prepared.keep();
        Ok(result)
    }

    fn rollback(
        &self,
        state: &mut State,
        revision: &str,
    ) -> Result<(VendorSwitchOutcome, Refresh, u64)> {
        let (published, live) = self.current()?;
        ensure!(
            revision == published.snapshot.revision,
            "stale model revision"
        );
        let target = rollback_target(&self.store, &published, &live)?;
        let next = SwitchState {
            revision: Uuid::new_v4(),
            active: match target {
                Target::BuiltIn => None,
                Target::Official(r) => Some(r),
            },
            previous: None,
            high_water: live.high_water.clone(),
        };
        self.commit(state, published, live, next, VendorSwitchAction::Rollback)
    }
}

impl VendorSources {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn install_models(
        &self,
        source: &str,
        name: &str,
        token: Option<&str>,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &Arc<Accounts>,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let switch = Switch {
            name,
            trust,
            registry,
            accounts,
            store: store(trust, source, name).map_err(conflict)?,
        };
        let (plan, published, _) = {
            let _lock = trust.lock_mutations();
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            switch.plan(&state, token).map_err(conflict)?
        };
        let bytes = self
            .download_bytes(&plan.url, MAX_MODEL_BYTES, true)
            .await?;
        let data = parse_model_overlay(&plan.entry, &bytes).map_err(conflict)?;
        published.check_local(&data).map_err(conflict)?;
        let stage = tempfile::Builder::new()
            .prefix(".model-stage-")
            .tempdir_in(&self.home)
            .map_err(storage)?;
        fs::write(stage.path().join(MODEL_FILE), &bytes).map_err(storage)?;
        self.switch_models(&switch, |state| switch.install(state, token, stage.path()))
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn rollback_models(
        &self,
        source: &str,
        name: &str,
        revision: &str,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &Arc<Accounts>,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let switch = Switch {
            name,
            trust,
            registry,
            accounts,
            store: store(trust, source, name).map_err(conflict)?,
        };
        self.switch_models(&switch, |state| switch.rollback(state, revision))
            .await
    }

    async fn switch_models(
        &self,
        switch: &Switch<'_>,
        commit: impl FnOnce(&mut State) -> Result<(VendorSwitchOutcome, Refresh, u64)>,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let (mut result, operation, refresh, generation, cli) = {
            let _lock = switch.trust.lock_mutations();
            let (operation, refresh, generation, cli) = {
                let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
                let (operation, refresh, generation) = commit(&mut state).map_err(conflict)?;
                let cli = switch
                    .registry
                    .local_driver(switch.name, None)
                    .ok()
                    .and_then(|driver| driver.refresh_model_discovery());
                (operation, refresh, generation, cli)
            };
            (
                self.snapshot_locked(switch.trust),
                operation,
                refresh,
                generation,
                cli,
            )
        };
        // The commit is durable. Dropping the request may detach this task but
        // must never cancel enumeration, the first notice or the final refresh.
        let accounts = switch.accounts.clone();
        let name = switch.name.to_owned();
        let status = refresh.clone();
        let _ = tokio::spawn(async move {
            accounts
                .refresh_published_models(&name, generation, status, cli)
                .await;
        })
        .await;
        if let Some(row) = result
            .model_overlays_v1
            .iter_mut()
            .flatten()
            .find(|s| s.name == switch.name)
        {
            (row.refresh, row.refresh_error) =
                refresh.lock().unwrap_or_else(|p| p.into_inner()).clone();
        }
        result.operation = Some(operation);
        Ok(result)
    }
}
