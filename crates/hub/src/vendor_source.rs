//! External vendor source registry: sync signed `index.json` catalogs, verify Minisign
//! Ed25519 signatures and per-file SHA-256 digests, install/uninstall plugin overlays and
//! external vendor adapters into `<home>/plugins/<name>/`, and hot-reload the hub.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use chrono::{DateTime, Utc};
use crossagents_api_types::{
    SaveVendorSourceRequest, VendorCatalogEntry, VendorCatalogKind, VendorInstallation,
    VendorRelease, VendorSourceInfo, VendorSourcesResponse, VendorSwitchAction,
    VendorSwitchOutcome, VendorSwitchStatus,
};
use crossagents_core::{CoreError, EventBus, EventKind};
use crossagents_plugins::PluginRegistry;
use ed25519_compact::{PublicKey, Signature};
use reqwest::Url;
use semver::Version;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::accounts::Accounts;
use crate::plugin_trust::PluginTrust;

pub(crate) mod models;
pub(crate) mod official;
use crossagents_plugins::model_overlay::{ModelOverlayEntry, parse_model_index};
use official::{OfficialStore, Proof, SwitchState, Target};

type SwitchResult = (Vec<String>, Vec<String>, Option<VendorSwitchOutcome>);

pub const OFFICIAL_SOURCE_ID: &str = "official";
pub const OFFICIAL_SOURCE_NAME: &str = "CrossAgents 官方厂商源";
pub const OFFICIAL_SOURCE_URL: &str =
    "https://raw.githubusercontent.com/L1nkkkk/CrossAgents-vendors/main/index.json";
pub const OFFICIAL_SOURCE_MIRRORS: &[&str] =
    &["https://cdn.jsdelivr.net/gh/L1nkkkk/CrossAgents-vendors@main/index.json"];

/// Built-in CrossAgents official Minisign Ed25519 public key (key id `ED01753B7DF863F8`,
/// matching the Tauri updater signing key).
pub const OFFICIAL_VENDOR_PUBKEY: &str = "RWT4Y/h9O3UB7QI8iRiW3+gG79nTGhc1lgd0q27QA9r9h/ggum0/RgKO";

const SOURCES_FILE: &str = "vendor-sources.json";
const CACHE_FILE: &str = "vendor-source-cache.json";
const SOURCE_MARKER_FILE: &str = ".crossagents-source.json";
const MAX_SOURCE_MARKER_BYTES: usize = 8192;
const FETCH_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;
const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_FILES_PER_VENDOR: usize = 64;

/// On-disk definition of one configured vendor source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SourceConfig {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub mirrors: Vec<String>,
    #[serde(default)]
    pub public_key: Option<String>,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub official: bool,
}

fn default_true() -> bool {
    true
}

impl SourceConfig {
    pub fn official_default() -> Self {
        Self {
            id: OFFICIAL_SOURCE_ID.to_owned(),
            name: OFFICIAL_SOURCE_NAME.to_owned(),
            url: OFFICIAL_SOURCE_URL.to_owned(),
            mirrors: OFFICIAL_SOURCE_MIRRORS
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
            public_key: Some(OFFICIAL_VENDOR_PUBKEY.to_owned()),
            enabled: true,
            official: true,
        }
    }

    fn same_catalog_config(&self, other: &Self) -> bool {
        self.enabled == other.enabled
            && self.url == other.url
            && self.mirrors == other.mirrors
            && self.public_key == other.public_key
    }
}

/// Remote `index.json` schema v1.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorIndex {
    #[serde(default = "default_schema")]
    pub schema: u32,
    #[serde(default)]
    pub generated_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub vendors: Vec<VendorIndexEntry>,
}

fn default_schema() -> u32 {
    1
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorIndexEntry {
    pub name: String,
    pub version: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub kind: VendorCatalogKind,
    #[serde(default)]
    pub min_hub_version: Option<String>,
    #[serde(default)]
    pub files: Vec<VendorIndexFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorIndexFile {
    /// Relative path inside `<home>/plugins/<name>/` (forward slashes, no `..`).
    pub path: String,
    /// Relative to the fetched `index.json` URL, or an explicit `https://` URL.
    pub url: String,
    /// Lowercase SHA-256 hex digest of the file contents.
    pub sha256: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct CachedSource {
    #[serde(default)]
    synced_at: Option<DateTime<Utc>>,
    #[serde(default)]
    last_error: Option<String>,
    #[serde(default)]
    vendors: Vec<VendorIndexEntry>,
    // Keep the successful mirror base with its display entries even when a
    // new sync revokes current. Never accept an origin supplied by disk.
    #[serde(skip)]
    display_base: Option<Url>,
    // Disk cache is display-only. Even a previously signed catalog can be replaced or
    // rolled back on disk, and an unsigned catalog has no signature to recheck.
    #[serde(skip)]
    current: Option<SyncedCatalog>,
}

#[derive(Debug, Clone)]
struct SyncedCatalog {
    // Neither these entries nor their per-slot authorization survive a restart.
    models: Vec<ModelOverlayEntry>,
    consumed: BTreeSet<String>,
    sync_id: Uuid,
    fetched_from: Url,
    signature_verified: bool,
    proof: Option<std::sync::Arc<Proof>>,
}

/// An entry and download origin captured by preflight. Pass it to
/// `VendorSources::with_current_install` before making a staged install live.
pub(crate) struct VendorInstallPlan {
    source_id: String,
    sync_id: Uuid,
    base_url: Url,
    entry: VendorIndexEntry,
    signature_verified: bool,
    proof: Option<std::sync::Arc<Proof>>,
}

impl VendorInstallPlan {
    pub(crate) fn entry(&self) -> &VendorIndexEntry {
        &self.entry
    }

    pub(crate) fn base_url(&self) -> &Url {
        &self.base_url
    }
}

/// Metadata written alongside an installed vendor directory (`<home>/plugins/<name>/.crossagents-source.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledSourceMarker {
    pub source_id: String,
    pub version: String,
    pub installed_at: DateTime<Utc>,
    pub signature_verified: bool,
    #[serde(default)]
    fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    install_id: Option<Uuid>,
}

#[derive(Default)]
struct State {
    sources: Vec<SourceConfig>,
    cache: BTreeMap<String, CachedSource>,
    sync_attempts: BTreeMap<String, Uuid>,
}

impl State {
    fn source(&self, id: &str) -> Result<&SourceConfig, CoreError> {
        self.sources
            .iter()
            .find(|src| src.id == id)
            .ok_or_else(|| CoreError::NotFound {
                kind: "vendor source",
                id: id.to_owned(),
            })
    }

    fn invalidate(&mut self, id: &str) {
        self.sync_attempts.remove(id);
        if let Some(cached) = self.cache.get_mut(id) {
            cached.current = None;
            cached.last_error = None;
        }
    }

    fn begin_sync(&mut self, id: &str, sync_id: Uuid) {
        self.invalidate(id);
        self.sync_attempts.insert(id.to_owned(), sync_id);
    }

    fn finish_sync(
        &mut self,
        id: &str,
        sync_id: Uuid,
        outcome: Result<(Url, VendorIndex, Option<std::sync::Arc<Proof>>)>,
    ) -> bool {
        if self.sync_attempts.get(id) != Some(&sync_id) {
            return false;
        }
        self.sync_attempts.remove(id);
        let official = id == OFFICIAL_SOURCE_ID && self.source(id).is_ok_and(|s| s.official);
        let outcome = outcome.and_then(|(url, index, proof)| {
            let models = match &proof {
                Some(p) if official => {
                    parse_model_index(p.index.as_bytes()).context("invalid signed model index")?
                }
                _ => Vec::new(),
            };
            Ok((url, index, proof, models))
        });
        let cached = self.cache.entry(id.to_owned()).or_default();
        match outcome {
            Ok((fetched_from, index, proof, models)) => {
                *cached = CachedSource {
                    synced_at: Some(Utc::now()),
                    vendors: index.vendors,
                    display_base: Some(fetched_from.clone()),
                    current: Some(SyncedCatalog {
                        models,
                        consumed: BTreeSet::new(),
                        sync_id,
                        fetched_from,
                        signature_verified: proof.is_some(),
                        proof,
                    }),
                    last_error: None,
                };
            }
            Err(err) => cached.last_error = Some(format!("{err:#}")),
        }
        true
    }
}

/// Manages external vendor sources, signed index sync, verified installs and hot-reloading.
pub struct VendorSources {
    home: PathBuf,
    client: reqwest::Client,
    pinned_client: reqwest::Client,
    state: Mutex<State>,
}

impl VendorSources {
    pub fn load(home: PathBuf) -> Self {
        let sources = load_sources(&home);
        let cache = load_cache(&home, &sources);
        Self {
            home,
            client: build_http_client(),
            pinned_client: http_client(FETCH_TIMEOUT, true),
            state: Mutex::new(State {
                sources,
                cache,
                ..State::default()
            }),
        }
    }

    /// Test helper: creates a `VendorSources` seeded with custom sources (without hitting the
    /// default public GitHub URL).
    #[cfg(test)]
    pub fn with_sources(home: PathBuf, sources: Vec<SourceConfig>) -> Self {
        let me = Self {
            home,
            client: build_http_client(),
            pinned_client: http_client(FETCH_TIMEOUT, true),
            state: Mutex::new(State {
                sources,
                ..State::default()
            }),
        };
        let _ = me.save_sources(&me.state.lock().unwrap().sources);
        me
    }

    pub(crate) fn official_store(&self) -> OfficialStore {
        #[cfg(test)]
        if let Some(key) = self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .sources
            .iter()
            .find(|src| src.official && src.id == OFFICIAL_SOURCE_ID)
            .and_then(|src| src.public_key.clone())
        {
            return OfficialStore::with_key(self.home.clone(), key);
        }
        OfficialStore::new(self.home.clone())
    }

    /// Lists all configured sources and cached catalog entries combined with local install/trust
    /// state.
    pub fn snapshot(&self, trust: &PluginTrust) -> VendorSourcesResponse {
        let _mutation = trust.lock_mutations();
        self.snapshot_locked(trust)
    }

    fn snapshot_locked(&self, trust: &PluginTrust) -> VendorSourcesResponse {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let codex_efforts = self.official_status(&state, trust);
        let installed: BTreeMap<_, _> = scan_installed_markers(&self.home.join("plugins"))
            .into_iter()
            .map(|(name, marker)| {
                let token = self.legacy_target(&name, Some(&marker.source_id), trust);
                let dir = VendorInstallation {
                    name: name.clone(),
                    source_id: marker.source_id,
                    version: marker.version,
                    uninstall_blocked_reason: token.as_ref().err().map(ToString::to_string),
                    uninstall_token: token.ok().flatten(),
                };
                (name, dir)
            })
            .collect();
        let mut sources = Vec::with_capacity(state.sources.len());
        let mut entries = Vec::new();
        for src in &state.sources {
            let cached = state.cache.get(&src.id);
            let current = current_catalog(src, cached);
            let signature_verified = current
                .as_ref()
                .is_ok_and(|catalog| catalog.signature_verified);
            sources.push(VendorSourceInfo {
                id: src.id.clone(),
                name: src.name.clone(),
                url: src.url.clone(),
                mirrors: src.mirrors.clone(),
                official: src.official,
                has_public_key: src
                    .public_key
                    .as_deref()
                    .is_some_and(|k| !k.trim().is_empty()),
                enabled: src.enabled,
                last_synced_at: cached.and_then(|c| c.synced_at),
                signature_verified,
                last_error: cached.and_then(|c| c.last_error.clone()),
            });
            if !src.enabled {
                continue;
            }
            if let Some(cached) = cached {
                for item in &cached.vendors {
                    let marker = installed.get(&item.name);
                    let managed = is_official_codex(&src.id, &item.name);
                    let (installed_version, installed_source_id) = match &codex_efforts.current {
                        VendorRelease::Official { version } if item.name == official::NAME => {
                            (Some(version.clone()), Some(OFFICIAL_SOURCE_ID.to_owned()))
                        }
                        _ => (
                            marker.map(|m| m.version.clone()),
                            marker.map(|m| m.source_id.clone()),
                        ),
                    };
                    let update_available = installed_version
                        .as_deref()
                        .is_some_and(|cur| cur != item.version);
                    entries.push(VendorCatalogEntry {
                        source_id: src.id.clone(),
                        name: item.name.clone(),
                        version: item.version.clone(),
                        display_name: item
                            .display_name
                            .clone()
                            .unwrap_or_else(|| item.name.clone()),
                        description: item.description.clone(),
                        kind: item.kind,
                        min_hub_version: item.min_hub_version.clone(),
                        blocked_reason: if managed {
                            codex_efforts.blocked_reason.clone()
                        } else {
                            match &current {
                                Err(reason) => Some(reason.clone()),
                                Ok(catalog) => self
                                    .check_entry(&src.id, item, catalog)
                                    .err()
                                    .or_else(|| match marker {
                                        Some(dir) if dir.source_id == src.id => {
                                            dir.uninstall_blocked_reason.clone()
                                        }
                                        Some(_) => Some(format!(
                                            "plugin {:?} belongs to another vendor source",
                                            item.name
                                        )),
                                        None => self
                                            .legacy_target(&item.name, Some(&src.id), trust)
                                            .err()
                                            .map(|e| e.to_string()),
                                    }),
                            }
                        },
                        installed_version,
                        installed_source_id,
                        update_available: if managed {
                            codex_efforts.install_token.is_some()
                                && matches!(codex_efforts.current, VendorRelease::Official { .. })
                        } else {
                            update_available
                        },
                        is_builtin: crossagents_plugins::builtin::config(&item.name).is_some(),
                        signature_verified,
                        trust: trust.info(&item.name),
                    });
                }
            }
        }
        VendorSourcesResponse {
            sources,
            entries,
            installed: Some(installed.into_values().collect()),
            codex_efforts: Some(codex_efforts),
            model_overlays_v1: Some(models::statuses(&state, trust)),
            operation: None,
        }
    }

    /// Adds or updates a custom vendor source, or enables/disables the built-in source.
    pub fn save_source(
        &self,
        req: SaveVendorSourceRequest,
        trust: &PluginTrust,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let id = req.id.trim().to_owned();
        if crossagents_core::validate_slug(&id).is_err() {
            return Err(CoreError::Conflict(format!("invalid source id {id:?}")));
        }
        let name = req.name.trim().to_owned();
        if name.is_empty() {
            return Err(CoreError::Conflict("source name cannot be empty".into()));
        }
        validate_source_url(&req.url)?;
        for mirror in &req.mirrors {
            validate_source_url(mirror)?;
        }
        let public_key = req
            .public_key
            .map(|k| k.trim().to_owned())
            .filter(|k| !k.is_empty());
        if let Some(pk) = &public_key {
            parse_minisign_pubkey(pk).map_err(|err| {
                CoreError::Conflict(format!("invalid minisign public key: {err}"))
            })?;
        }
        {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let mut sources = state.sources.clone();
            let changed = if let Some(existing) = sources.iter_mut().find(|s| s.id == id) {
                let previous = existing.clone();
                if existing.official {
                    existing.enabled = req.enabled;
                } else {
                    existing.name = name;
                    existing.url = req.url.trim().to_owned();
                    existing.mirrors = req.mirrors;
                    existing.public_key = public_key;
                    existing.enabled = req.enabled;
                }
                !existing.same_catalog_config(&previous)
            } else {
                sources.push(SourceConfig {
                    id: id.clone(),
                    name,
                    url: req.url.trim().to_owned(),
                    mirrors: req.mirrors,
                    public_key,
                    enabled: req.enabled,
                    official: false,
                });
                true
            };
            self.save_sources(&sources)?;
            state.sources = sources;
            if changed {
                state.invalidate(&id);
            }
        }
        Ok(self.snapshot(trust))
    }

    /// Removes a custom vendor source (the built-in official source cannot be deleted).
    pub fn remove_source(
        &self,
        id: &str,
        trust: &PluginTrust,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let Some(pos) = state.sources.iter().position(|s| s.id == id) else {
            return Err(CoreError::NotFound {
                kind: "vendor source",
                id: id.to_owned(),
            });
        };
        if state.sources[pos].official {
            return Err(CoreError::Conflict(
                "the built-in official vendor source cannot be removed; disable it instead".into(),
            ));
        }
        let mut sources = state.sources.clone();
        sources.remove(pos);
        self.save_sources(&sources)?;
        state.sources = sources;
        state.invalidate(id);
        state.cache.remove(id);
        let _ = self.save_cache(&state.cache, &state.sources);
        drop(state);
        Ok(self.snapshot(trust))
    }

    /// Fetches `index.json` (and `.sig` when a public key is configured) for one or all
    /// enabled sources.
    pub async fn sync(
        &self,
        source_id: Option<&str>,
        trust: &PluginTrust,
    ) -> Result<VendorSourcesResponse, CoreError> {
        self.sync_accounts(source_id, trust, None).await
    }

    pub(crate) async fn sync_accounts(
        &self,
        source_id: Option<&str>,
        trust: &PluginTrust,
        accounts: Option<(&std::sync::Arc<Accounts>, &PluginRegistry)>,
    ) -> Result<VendorSourcesResponse, CoreError> {
        let sync_id = Uuid::new_v4();
        let targets: Vec<SourceConfig> = {
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let targets: Vec<_> = if let Some(id) = source_id {
                let src = state.source(id)?;
                if !src.enabled {
                    return Err(CoreError::Conflict(disabled_reason(src)));
                }
                vec![src.clone()]
            } else {
                state
                    .sources
                    .iter()
                    .filter(|s| s.enabled)
                    .cloned()
                    .collect()
            };
            for src in &targets {
                state.begin_sync(&src.id, sync_id);
            }
            targets
        };

        let mut refresh = Vec::new();
        for src in targets {
            let outcome = self.fetch_source_index(&src).await;
            let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.finish_sync(&src.id, sync_id, outcome) {
                let _ = self.save_cache(&state.cache, &state.sources);
                if src.official
                    && src.id == OFFICIAL_SOURCE_ID
                    && let Some((accounts, registry)) = accounts
                    && let Some(catalog) = state.cache.get(&src.id).and_then(|c| c.current.as_ref())
                    && catalog.signature_verified
                {
                    refresh = trust
                        .models
                        .refresh_accounts(accounts, registry, &catalog.models);
                }
            }
        }
        for job in refresh {
            let _ = job.await;
        }
        Ok(self.snapshot(trust))
    }

    /// Captures an installable entry and the current sync identity before any downloads.
    pub(crate) fn prepare_install(
        &self,
        source_id: &str,
        name: &str,
    ) -> Result<VendorInstallPlan, CoreError> {
        if crossagents_core::validate_slug(name).is_err() {
            return Err(CoreError::Conflict(format!("invalid vendor name {name:?}")));
        }
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let src = state.source(source_id)?;
        let cached = state.cache.get(source_id);
        let current = current_catalog(src, cached).map_err(CoreError::Conflict)?;
        let entry = cached
            .and_then(|cached| cached.vendors.iter().find(|vendor| vendor.name == name))
            .ok_or_else(|| CoreError::NotFound {
                kind: "vendor",
                id: name.to_owned(),
            })?;
        self.check_entry(source_id, entry, current)
            .map_err(CoreError::Conflict)?;
        Ok(VendorInstallPlan {
            source_id: source_id.to_owned(),
            sync_id: current.sync_id,
            base_url: current.fetched_from.clone(),
            entry: entry.clone(),
            signature_verified: current.signature_verified,
            proof: current.proof.clone(),
        })
    }

    /// Validates the plan and runs the synchronous switch under the source-state lock.
    /// Source edits, syncs and other vendor switches cannot interleave with it.
    pub(crate) fn with_current_install<T>(
        &self,
        plan: &VendorInstallPlan,
        switch: impl FnOnce() -> Result<T, CoreError>,
    ) -> Result<T, CoreError> {
        let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let src = state.source(&plan.source_id)?;
        let current =
            current_catalog(src, state.cache.get(&plan.source_id)).map_err(CoreError::Conflict)?;
        if plan.sync_id != current.sync_id {
            return Err(CoreError::Conflict(format!(
                "vendor source {:?} changed since install preflight; retry the install",
                plan.source_id
            )));
        }
        self.check_entry(&plan.source_id, &plan.entry, current)
            .map_err(CoreError::Conflict)?;
        switch()
    }

    fn check_entry(
        &self,
        source_id: &str,
        entry: &VendorIndexEntry,
        catalog: &SyncedCatalog,
    ) -> Result<(), String> {
        check_hub_version(entry.min_hub_version.as_deref(), crate::VERSION)?;
        let name = &entry.name;
        if is_official_codex(source_id, name) {
            if !catalog.signature_verified {
                return Err("official Codex overlay requires a verified official signature".into());
            }
            return official::check_entry(entry)
                .map(|_| ())
                .map_err(|err| err.to_string());
        }
        if entry.version.len() > MAX_SOURCE_MARKER_BYTES {
            return Err(format!(
                "vendor {name:?} version exceeds the {MAX_SOURCE_MARKER_BYTES}-byte source marker limit"
            ));
        }
        if !catalog.signature_verified {
            if crossagents_plugins::builtin::config(name).is_some() {
                return Err(format!(
                    "overriding built-in vendor {name:?} requires a verified index signature"
                ));
            }
            match fs::symlink_metadata(self.home.join("plugins").join(name)) {
                Ok(_) => {
                    return Err(format!(
                        "vendor {name:?} is already installed; replacing it requires a verified index signature"
                    ));
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(err) => {
                    return Err(format!("cannot check the installed vendor {name:?}: {err}"));
                }
            }
        }
        if entry.files.is_empty() {
            return Err(format!("vendor {name:?} declares no files to install"));
        }
        if entry.files.len() > MAX_FILES_PER_VENDOR {
            return Err(format!(
                "vendor {name:?} exceeds the {MAX_FILES_PER_VENDOR}-file limit"
            ));
        }
        if !entry.files.iter().any(|f| f.path == "plugin.toml") {
            return Err(format!("vendor {name:?} is missing plugin.toml"));
        }
        Ok(())
    }

    fn official_local(&self, trust: &PluginTrust) -> Result<SwitchState> {
        trust.check_official_slot()?;
        let local = trust.official.read()?;
        if let Some(active) = &local.active {
            trust.official.verify(active)?;
        }
        ensure!(
            trust.codex_is_current(local.active.as_ref()),
            "active Codex configuration differs from disk; refresh plugins"
        );
        Ok(local)
    }

    fn official_status(&self, state: &State, trust: &PluginTrust) -> VendorSwitchStatus {
        let source = state.source(OFFICIAL_SOURCE_ID);
        let cached = state.cache.get(OFFICIAL_SOURCE_ID);
        let entry =
            cached.and_then(|cache| cache.vendors.iter().find(|v| v.name == official::NAME));
        let local = self.official_local(trust);
        let install = || -> Result<String> {
            let local = local.as_ref().map_err(|err| anyhow!("{err:#}"))?;
            let source = source
                .as_ref()
                .map_err(|_| anyhow!("official vendor source is unavailable"))?;
            let catalog = current_catalog(source, cached).map_err(anyhow::Error::msg)?;
            let entry = entry.context("official vendor source offers no Codex efforts package")?;
            self.check_entry(OFFICIAL_SOURCE_ID, entry, catalog)
                .map_err(anyhow::Error::msg)?;
            trust.official.check_candidate(local, entry)?;
            Ok(install_token(local, catalog.sync_id))
        };
        let rollback = || -> Result<VendorRelease> {
            let local = local.as_ref().map_err(|err| anyhow!("{err:#}"))?;
            let target = local
                .previous
                .as_ref()
                .context("no previous Codex release is available")?;
            if let Target::Official(release) = target {
                trust.official.verify(release)?;
            }
            Ok(target.public())
        };
        let install = install();
        let rollback = rollback();
        VendorSwitchStatus {
            current: trust.codex_release(),
            candidate_version: entry.map(|entry| entry.version.clone()),
            revision: local.ok().map(|local| local.token()),
            blocked_reason: install.as_ref().err().map(|err| format!("{err:#}")),
            install_token: install.ok(),
            rollback_blocked_reason: rollback.as_ref().err().map(|err| format!("{err:#}")),
            rollback_target: rollback.ok(),
        }
    }

    /// Generic vendor installs retain their approval path and may only replace files from
    /// the same source that still match the manifest and file tree installed by the Hub.
    fn legacy_target(
        &self,
        name: &str,
        source: Option<&str>,
        trust: &PluginTrust,
    ) -> Result<Option<String>, CoreError> {
        if name.eq_ignore_ascii_case(official::NAME)
            && trust
                .official
                .read()
                .map_err(official::conflict)?
                .active
                .is_some()
        {
            return Err(official::conflict(
                "the official Codex overlay is managed separately",
            ));
        }
        let root = self.home.join("plugins");
        if official::present(&root).map_err(storage)? {
            official::directory(&root).map_err(official::conflict)?;
        }
        let target = root.join(name);
        if !official::present(&target).map_err(storage)? {
            return Ok(None);
        }
        official::directory(&target).map_err(official::conflict)?;
        let marker =
            official::read_regular(&target.join(SOURCE_MARKER_FILE), MAX_SOURCE_MARKER_BYTES)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<InstalledSourceMarker>(&bytes).ok())
                .ok_or_else(|| {
                    official::conflict(format!("plugin {name:?} is not managed by a vendor source"))
                })?;
        if source.is_some_and(|source| source != marker.source_id) {
            return Err(official::conflict(format!(
                "plugin {name:?} belongs to another vendor source"
            )));
        }
        let fingerprint = crate::plugin_trust::hash_dir_except(&target, Some(SOURCE_MARKER_FILE))
            .map_err(official::conflict)?;
        // Approval establishes permission to run the current tree. Only the
        // fingerprint recorded on installation establishes whether it was edited.
        if marker.fingerprint.as_deref() != Some(fingerprint.as_str()) {
            return Err(official::conflict(format!(
                "plugin {name:?} has local changes or no recorded install fingerprint"
            )));
        }
        crate::plugin_trust::hash_dir(&target)
            .map(Some)
            .map_err(official::conflict)
    }

    /// Downloads and verifies the package, installs it, updates trust and hot-reloads.
    pub async fn install(
        &self,
        source_id: &str,
        name: &str,
        expected_token: Option<&str>,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &std::sync::Arc<Accounts>,
        bus: &EventBus,
    ) -> Result<VendorSourcesResponse, CoreError> {
        if let Some(plugin) = name.strip_prefix("models:") {
            return self
                .install_models(source_id, plugin, expected_token, trust, registry, accounts)
                .await;
        }
        let plan = self.prepare_install(source_id, name)?;
        let entry = plan.entry();
        let managed = is_official_codex(source_id, name);
        let (local, legacy) = {
            let _mutation = trust.lock_mutations();
            if managed {
                let local = self.official_local(trust).map_err(official::conflict)?;
                trust
                    .official
                    .check_candidate(&local, entry)
                    .map_err(official::conflict)?;
                if expected_token != Some(install_token(&local, plan.sync_id).as_str()) {
                    return Err(official::conflict(
                        "stale or missing Codex install token; refresh the catalog",
                    ));
                }
                (Some(local), None)
            } else {
                (None, self.legacy_target(name, Some(source_id), trust)?)
            }
        };

        // Keep staged directories outside the discovery root, on the same filesystem.
        let plugins_root = self.home.join("plugins");
        let stage = tempfile::Builder::new()
            .prefix(".vendor-stage-")
            .tempdir_in(&self.home)
            .map_err(storage)?;
        let stage_dir = stage.path();

        let stage_result: Result<(), CoreError> = async {
            let mut total_bytes = 0usize;
            for file in &entry.files {
                let rel = sanitize_relative_path(&file.path)?;
                let want_hash = normalize_sha256(&file.sha256)?;
                let file_url = resolve_file_url(plan.base_url(), &file.url)?;
                let bytes = self
                    .download_bytes(&file_url, MAX_FILE_BYTES, managed)
                    .await?;
                total_bytes = total_bytes.saturating_add(bytes.len());
                if total_bytes > MAX_TOTAL_BYTES {
                    return Err(CoreError::Conflict(format!(
                        "vendor {name:?} exceeds the {} MiB size limit",
                        MAX_TOTAL_BYTES / (1024 * 1024)
                    )));
                }
                let got_hash = sha256_hex(&bytes);
                if got_hash != want_hash {
                    return Err(CoreError::Conflict(format!(
                        "SHA-256 mismatch for {}: expected {want_hash}, got {got_hash}",
                        file.path
                    )));
                }
                let dest = stage_dir.join(&rel);
                if let Some(parent) = dest.parent() {
                    fs::create_dir_all(parent).map_err(storage)?;
                }
                fs::write(&dest, &bytes).map_err(storage)?;
            }

            if managed {
                crossagents_plugins::manifest::load_data_overlay_in(stage_dir, name).map_err(
                    |err| CoreError::Conflict(format!("invalid official Codex overlay: {err}")),
                )?;
                return Ok(());
            }
            let (parsed_name, _, _) = crossagents_plugins::manifest::load_manifest_in(stage_dir)
                .map_err(|err| CoreError::Conflict(format!("invalid plugin.toml: {err}")))?;
            if parsed_name != name {
                return Err(CoreError::Conflict(format!(
                    "plugin.toml name {parsed_name:?} does not match catalog entry {name:?}"
                )));
            }

            let marker = InstalledSourceMarker {
                source_id: source_id.to_owned(),
                version: entry.version.clone(),
                installed_at: Utc::now(),
                signature_verified: plan.signature_verified,
                fingerprint: Some(crate::plugin_trust::hash_dir(stage_dir).map_err(storage)?),
                install_id: Some(Uuid::new_v4()),
            };
            let marker_bytes = serde_json::to_vec_pretty(&marker).map_err(storage)?;
            if marker_bytes.len() > MAX_SOURCE_MARKER_BYTES {
                return Err(official::conflict(format!(
                    "vendor {name:?} source marker exceeds {MAX_SOURCE_MARKER_BYTES} bytes"
                )));
            }
            fs::write(stage_dir.join(SOURCE_MARKER_FILE), marker_bytes).map_err(storage)?;
            Ok(())
        }
        .await;

        stage_result?;

        let (changed, warnings, result) = {
            let _mutation = trust.lock_mutations();
            let (changed, warnings, operation) = self.with_current_install(&plan, || {
                if let Some(local) = local {
                    let live = self.official_local(trust).map_err(official::conflict)?;
                    if live != local {
                        return Err(official::conflict(
                            "active Codex release changed during download",
                        ));
                    }
                    trust
                        .official
                        .check_candidate(&live, entry)
                        .map_err(official::conflict)?;
                    let proof = plan
                        .proof
                        .as_deref()
                        .ok_or_else(|| official::conflict("missing official signature proof"))?;
                    let prepared = trust
                        .official
                        .store(&live, stage_dir, entry, proof)
                        .map_err(storage)?;
                    let next = SwitchState {
                        active: Some(prepared.release.clone()),
                        previous: Some(
                            live.active
                                .clone()
                                .map_or(Target::BuiltIn, Target::Official),
                        ),
                        high_water: Some(prepared.release.clone()),
                        revision: Uuid::new_v4(),
                    };
                    let result = self.commit_official(
                        trust,
                        registry,
                        accounts,
                        &live,
                        next,
                        VendorSwitchAction::Install,
                    )?;
                    prepared.keep();
                    return Ok(result);
                }
                if self.legacy_target(name, Some(source_id), trust)? != legacy {
                    return Err(official::conflict(
                        "installed vendor changed during download",
                    ));
                }
                fs::create_dir_all(&plugins_root).map_err(storage)?;
                swap_dir(stage_dir, &plugins_root.join(name))?;
                let (changed, warnings) = trust.reload_locked(registry, accounts);
                Ok((changed, warnings, None))
            })?;
            let mut result = self.snapshot_locked(trust);
            result.operation = operation;
            (changed, warnings, result)
        };
        publish_switch(bus, name, changed, warnings).await;

        Ok(result)
    }

    fn commit_official(
        &self,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &Accounts,
        live: &SwitchState,
        next: SwitchState,
        action: VendorSwitchAction,
    ) -> Result<SwitchResult, CoreError> {
        // Validate before committing the pointer. The old directory and trust records
        // stay available if validation or persistence fails.
        let selected = next
            .active
            .as_ref()
            .map(|release| {
                trust
                    .official
                    .verify(release)
                    .map(|overlay| (release.clone(), overlay))
            })
            .transpose()
            .map_err(official::conflict)?;
        if let Some(active) = &live.active {
            trust.official.verify(active).map_err(official::conflict)?;
        }
        let previous = trust.codex_release();
        trust.official.commit(live, &next).map_err(storage)?;
        let (changed, warnings) = trust.reload_with_official(registry, accounts, Ok(selected));
        trust.official.prune_retired(live, &next);
        Ok((
            changed,
            warnings,
            Some(VendorSwitchOutcome {
                action,
                previous,
                current: trust.codex_release(),
                revision: next.token(),
            }),
        ))
    }

    pub async fn rollback(
        &self,
        req: crossagents_api_types::RollbackVendorRequest,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &std::sync::Arc<Accounts>,
        bus: &EventBus,
    ) -> Result<VendorSourcesResponse, CoreError> {
        if let Some(plugin) = req.name.strip_prefix("models:") {
            return self
                .rollback_models(
                    &req.source_id,
                    plugin,
                    &req.revision,
                    trust,
                    registry,
                    accounts,
                )
                .await;
        }
        if !is_official_codex(&req.source_id, &req.name) {
            return Err(official::conflict(
                "rollback is available only for the official Codex efforts overlay",
            ));
        }
        let (changed, warnings, result) = {
            let _mutation = trust.lock_mutations();
            let live = self.official_local(trust).map_err(official::conflict)?;
            check_revision(&live, Some(&req.revision))?;
            let target = live
                .previous
                .clone()
                .ok_or_else(|| official::conflict("no previous Codex release is available"))?;
            let next = SwitchState {
                active: match target {
                    Target::BuiltIn => None,
                    Target::Official(release) => Some(release),
                },
                previous: None,
                revision: Uuid::new_v4(),
                ..live.clone()
            };
            let (changed, warnings, operation) = self.commit_official(
                trust,
                registry,
                accounts,
                &live,
                next,
                VendorSwitchAction::Rollback,
            )?;
            let mut result = self.snapshot_locked(trust);
            result.operation = operation;
            (changed, warnings, result)
        };
        publish_switch(bus, &req.name, changed, warnings).await;
        Ok(result)
    }

    /// Uninstalls a clean, managed vendor directory or deselects the official overlay.
    pub async fn uninstall(
        &self,
        name: &str,
        expected_revision: Option<&str>,
        expected_token: Option<&str>,
        trust: &PluginTrust,
        registry: &PluginRegistry,
        accounts: &Accounts,
        bus: &EventBus,
    ) -> Result<VendorSourcesResponse, CoreError> {
        if crossagents_core::validate_slug(name).is_err() {
            return Err(CoreError::Conflict(format!("invalid vendor name {name:?}")));
        }
        let (changed, warnings, result) = {
            let _mutation = trust.lock_mutations();
            let managed = name == official::NAME
                && trust
                    .official
                    .read()
                    .map_err(official::conflict)?
                    .active
                    .is_some();
            let (changed, warnings, operation) = if managed || expected_revision.is_some() {
                if name != official::NAME {
                    return Err(official::conflict(
                        "revision is only supported for the official Codex overlay",
                    ));
                }
                if expected_token.is_some() {
                    return Err(official::conflict(
                        "the official Codex overlay requires its revision alone",
                    ));
                }
                let live = self.official_local(trust).map_err(official::conflict)?;
                check_revision(&live, expected_revision)?;
                if live.active.is_none() {
                    return Err(official::conflict("no official Codex overlay is installed"));
                }
                let next = SwitchState {
                    active: None,
                    previous: None,
                    revision: Uuid::new_v4(),
                    ..live.clone()
                };
                self.commit_official(
                    trust,
                    registry,
                    accounts,
                    &live,
                    next,
                    VendorSwitchAction::Uninstall,
                )?
            } else {
                let token = expected_token.ok_or_else(|| {
                    official::conflict("missing vendor uninstall token; refresh the catalog")
                })?;
                // The tree fingerprint covers both the payload and its source marker,
                // including the unique ID created for this installation.
                if self.legacy_target(name, None, trust)?.as_deref() != Some(token) {
                    return Err(official::conflict(
                        "stale vendor uninstall token; refresh the catalog",
                    ));
                }
                let target = self.home.join("plugins").join(name);
                let backup = self
                    .home
                    .join(format!(".vendor-removal-{}", Uuid::new_v4()));
                fs::rename(&target, &backup).map_err(storage)?;
                if let Err(err) = trust.remove_record(name) {
                    fs::rename(&backup, &target).map_err(|restore| {
                        storage(format!(
                            "{err}; cannot restore {}: {restore}",
                            backup.display()
                        ))
                    })?;
                    return Err(err);
                }
                let (changed, warnings) = trust.reload_locked(registry, accounts);
                if let Err(err) = fs::remove_dir_all(&backup) {
                    tracing::warn!(path = %backup.display(), %err, "cannot remove uninstalled vendor backup");
                }
                (changed, warnings, None)
            };
            let mut result = self.snapshot_locked(trust);
            result.operation = operation;
            (changed, warnings, result)
        };
        publish_switch(bus, name, changed, warnings).await;
        Ok(result)
    }

    async fn fetch_source_index(
        &self,
        src: &SourceConfig,
    ) -> Result<(Url, VendorIndex, Option<std::sync::Arc<Proof>>)> {
        let mut last_err = None;
        for candidate in std::iter::once(&src.url).chain(&src.mirrors) {
            match self.fetch_one_index(candidate, src).await {
                Ok(catalog) => return Ok(catalog),
                Err(err) => {
                    tracing::debug!(source = %src.id, url = %candidate, %err, "vendor source candidate failed");
                    last_err = Some(err);
                }
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow!("no URL configured for vendor source {}", src.id)))
    }

    async fn fetch_one_index(
        &self,
        url_str: &str,
        src: &SourceConfig,
    ) -> Result<(Url, VendorIndex, Option<std::sync::Arc<Proof>>)> {
        validate_source_url(url_str)?;
        let url = Url::parse(url_str).with_context(|| format!("invalid URL {url_str:?}"))?;
        let index_bytes = self
            .download_bytes(&url, MAX_INDEX_BYTES, src.official)
            .await
            .map_err(|e| anyhow!("{e}"))?;

        let proof = if let Some(pk) = src.public_key.as_deref() {
            let sig_url = Url::parse(&format!("{url_str}.sig"))
                .with_context(|| format!("invalid signature URL for {url_str:?}"))?;
            let sig_bytes = self
                .download_bytes(&sig_url, 64 * 1024, src.official)
                .await
                .map_err(|e| anyhow!("cannot fetch index signature: {e}"))?;
            let sig_text =
                std::str::from_utf8(&sig_bytes).context("index signature is not valid UTF-8")?;
            verify_minisign(pk, &index_bytes, sig_text)
                .context("index signature verification failed")?;
            Some(std::sync::Arc::new(Proof {
                index: std::str::from_utf8(&index_bytes)
                    .context("index is not valid UTF-8")?
                    .to_owned(),
                signature: sig_text.to_owned(),
            }))
        } else {
            None
        };

        let official = src.official && src.id == OFFICIAL_SOURCE_ID && proof.is_some();
        let index = parse_index(&index_bytes, official, &url)?;
        Ok((url, index, proof))
    }

    async fn download_bytes(
        &self,
        url: &Url,
        limit: usize,
        pin_url: bool,
    ) -> Result<Vec<u8>, CoreError> {
        // A final-URL check alone would send the request to the redirect target.
        let client = if pin_url {
            &self.pinned_client
        } else {
            &self.client
        };
        let mut resp = client
            .get(url.clone())
            .send()
            .await
            .map_err(|err| CoreError::Agent(format!("request to {url} failed: {err}")))?;
        if pin_url && (resp.status().is_redirection() || resp.url() != url) {
            return Err(CoreError::Conflict(format!(
                "official vendor request to {url} redirected to {}",
                resp.url()
            )));
        }
        if !resp.status().is_success() {
            return Err(CoreError::Agent(format!(
                "request to {url} returned HTTP {}",
                resp.status()
            )));
        }
        if let Some(len) = resp.content_length()
            && len as usize > limit
        {
            return Err(CoreError::Conflict(format!(
                "response from {url} exceeds {limit} bytes"
            )));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|err| CoreError::Agent(format!("reading {url} failed: {err}")))?
        {
            if chunk.len() > limit - bytes.len() {
                return Err(CoreError::Conflict(format!(
                    "response from {url} exceeds {limit} bytes"
                )));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    fn save_sources(&self, sources: &[SourceConfig]) -> Result<(), CoreError> {
        fs::create_dir_all(&self.home).map_err(storage)?;
        let tmp = self.home.join(format!("{SOURCES_FILE}.tmp"));
        let bytes = serde_json::to_vec_pretty(sources).map_err(storage)?;
        fs::write(&tmp, bytes).map_err(storage)?;
        fs::rename(&tmp, self.home.join(SOURCES_FILE)).map_err(storage)
    }

    fn save_cache(
        &self,
        cache: &BTreeMap<String, CachedSource>,
        sources: &[SourceConfig],
    ) -> Result<(), CoreError> {
        fs::create_dir_all(&self.home).map_err(storage)?;
        let mut display = cache.clone();
        sanitize_cache(&mut display, sources);
        write_cache(&self.home, &display).map_err(storage)
    }
}

fn disabled_reason(src: &SourceConfig) -> String {
    format!("vendor source {:?} is disabled", src.id)
}

fn is_official_codex(source_id: &str, name: &str) -> bool {
    source_id == OFFICIAL_SOURCE_ID && name == official::NAME
}

fn install_token(local: &SwitchState, sync_id: Uuid) -> String {
    format!("{}:{sync_id}", local.token())
}

fn check_revision(local: &SwitchState, revision: Option<&str>) -> Result<(), CoreError> {
    if revision != Some(local.token().as_str()) {
        return Err(official::conflict(
            "stale or missing Codex revision; refresh the catalog",
        ));
    }
    Ok(())
}

async fn publish_switch(
    bus: &EventBus,
    name: &str,
    mut changed: Vec<String>,
    warnings: Vec<String>,
) {
    for warning in warnings {
        tracing::warn!(plugin = name, "plugin reload warning: {warning}");
    }
    if !changed.iter().any(|plugin| plugin == name) {
        changed.push(name.to_owned());
    }
    for name in changed {
        let _ = bus.publish(EventKind::PluginChanged { name }).await;
    }
}

fn parse_index(bytes: &[u8], official: bool, base: &Url) -> Result<VendorIndex> {
    // Hubs predating managed overlays ignore min_hub_version. Keep their v1
    // vendors list unchanged. Only a verified official source sees the extra entry.
    #[derive(Deserialize)]
    struct OfficialIndex {
        #[serde(flatten)]
        base: VendorIndex,
        codex_efforts: Option<VendorIndexEntry>,
    }
    let index: VendorIndex = if official {
        let OfficialIndex {
            mut base,
            codex_efforts,
        } = serde_json::from_slice(bytes)
            .context("index.json is not valid official VendorIndex JSON")?;
        if let Some(entry) = codex_efforts {
            ensure!(
                entry.name == official::NAME
                    && entry.kind == VendorCatalogKind::Overlay
                    && entry.min_hub_version.is_some(),
                "codex_efforts requires a Codex overlay and min_hub_version"
            );
            base.vendors.push(entry);
        }
        base
    } else {
        serde_json::from_slice(bytes).context("index.json is not valid VendorIndex JSON")?
    };
    ensure!(
        index.schema == 1,
        "unsupported vendor index schema version {}",
        index.schema
    );
    let mut names = BTreeSet::new();
    for vendor in &index.vendors {
        let efforts = official && vendor.name == official::NAME;
        ensure!(
            vendor
                .files
                .iter()
                .all(|file| checked_file_url(file, efforts, base).is_some()),
            "managed data in ordinary vendor files or invalid download URL for {:?}",
            vendor.name
        );
        ensure!(
            crossagents_core::validate_slug(&vendor.name).is_ok(),
            "invalid vendor slug {:?} in index",
            vendor.name
        );
        ensure!(
            names.insert(&vendor.name),
            "duplicate vendor {:?} in index",
            vendor.name
        );
    }
    Ok(index)
}

fn current_catalog<'a>(
    src: &SourceConfig,
    cached: Option<&'a CachedSource>,
) -> Result<&'a SyncedCatalog, String> {
    if !src.enabled {
        return Err(disabled_reason(src));
    }
    if let Some(err) = cached.and_then(|cached| cached.last_error.as_deref()) {
        return Err(format!("vendor source {:?} failed to sync: {err}", src.id));
    }
    let current = cached
        .and_then(|cached| cached.current.as_ref())
        .ok_or_else(|| {
            format!(
                "vendor source {:?} needs a successful sync in this Hub session",
                src.id
            )
        })?;
    if (src.official || src.public_key.is_some()) && !current.signature_verified {
        return Err(format!(
            "vendor source {:?} index signature is not verified",
            src.id
        ));
    }
    Ok(current)
}

fn check_hub_version(required: Option<&str>, current: &str) -> Result<(), String> {
    let Some(required) = required else {
        return Ok(());
    };
    let minimum = Version::parse(required).map_err(|err| format!(
        "invalid min_hub_version {required:?}: expected a semantic version ({err}); current Hub version is {current}"
    ))?;
    let hub = Version::parse(current).expect("the Hub package version must be valid SemVer");
    if hub.cmp_precedence(&minimum).is_lt() {
        return Err(format!(
            "requires Hub {required} or newer; current Hub version is {current}"
        ));
    }
    Ok(())
}

fn build_http_client() -> reqwest::Client {
    build_http_client_with_timeout(FETCH_TIMEOUT)
}

pub(crate) fn build_http_client_with_timeout(timeout: Duration) -> reqwest::Client {
    http_client(timeout, false)
}

fn http_client(timeout: Duration, pinned: bool) -> reqwest::Client {
    let mut builder = reqwest::Client::builder()
        .timeout(timeout)
        .user_agent(format!("CrossAgents/{}", crate::VERSION));
    // Honor Windows system proxy for remote HTTPS hosts while always bypassing loopback so
    // local tests and local mirrors never bounce through an external proxy.
    let env_proxy = [
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
    ]
    .iter()
    .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()));
    if env_proxy.is_none()
        && let Some(sys_proxy) = crossagents_drivers::process::system_proxy_url()
    {
        builder = builder.proxy(reqwest::Proxy::custom(move |url| {
            let is_local = url
                .host_str()
                .is_some_and(|h| matches!(h, "localhost" | "127.0.0.1" | "::1"));
            if is_local {
                None
            } else {
                Some(sys_proxy.clone())
            }
        }));
    }
    if pinned {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    builder.build().expect("vendor HTTP client initialization")
}

fn load_sources(home: &Path) -> Vec<SourceConfig> {
    let mut list: Vec<SourceConfig> = fs::read(home.join(SOURCES_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    let mut official = SourceConfig::official_default();
    if let Some(existing) = list.iter().find(|s| s.id == OFFICIAL_SOURCE_ID) {
        official.enabled = existing.enabled;
    }
    let mut ids = BTreeSet::from([OFFICIAL_SOURCE_ID.to_owned()]);
    list.retain_mut(|src| {
        src.official = false;
        ids.insert(src.id.clone())
    });
    list.insert(0, official);
    list
}

// Old Hubs can install directly from this file. Filter on both sides and
// repair polluted display data before a downgrade. Always retain ordinary
// built-ins (including qoder-cn) when they have ordinary plugin files.
fn reserved_path(raw: &str, efforts: bool) -> bool {
    let path = raw
        .split(['?', '#'])
        .next()
        .unwrap_or_default()
        .trim()
        .replace(['\t', '\r', '\n'], "")
        .replace('\\', "/")
        .to_ascii_lowercase()
        .replace("%2e", ".");
    let parts: Vec<_> = path
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    (!efforts && parts.contains(&".."))
        || parts.last() == Some(&"models.json")
        || parts
            .windows(2)
            .any(|p| p == ["overlays", "models"] || (!efforts && p == ["overlays", "codex"]))
}

// The destination must never escape staging. Relative download URLs, however,
// may legitimately go up from the index directory. Use the install parser to
// collapse both literal and encoded dot segments before inspecting the path.
fn checked_file_url(file: &VendorIndexFile, efforts: bool, base: &Url) -> Option<Url> {
    if reserved_path(&file.path, efforts) {
        return None;
    }
    let url = resolve_file_url(base, &file.url).ok()?;
    (!reserved_path(url.path(), efforts)).then_some(url)
}

fn sanitize_cache(cache: &mut BTreeMap<String, CachedSource>, sources: &[SourceConfig]) -> bool {
    let mut changed = false;
    for (id, source) in cache {
        // Legacy display caches carry no trusted origin. Check every possible
        // configured base, including mirrors. For entries from our last
        // successful sync, pin ambiguous URLs in the display copy only.
        let bases: Vec<_> = sources
            .iter()
            .find(|s| s.id == *id)
            .into_iter()
            .flat_map(|s| std::iter::once(&s.url).chain(&s.mirrors))
            .filter_map(|raw| Url::parse(raw).ok())
            .collect();
        let fetched = source.display_base.as_ref();
        let base = fetched.or_else(|| bases.first());
        let count = source.vendors.len();
        source.vendors.retain_mut(|item| {
            crossagents_core::validate_slug(&item.name).is_ok()
                && !(id == OFFICIAL_SOURCE_ID && item.name.eq_ignore_ascii_case(official::NAME))
                && item.files.iter_mut().all(|file| {
                    let Some(base) = base else {
                        return false;
                    };
                    let Some(url) = checked_file_url(file, false, base) else {
                        return false;
                    };
                    if bases.iter().any(|other| {
                        other != base && checked_file_url(file, false, other).is_none()
                    }) {
                        if fetched.is_none() {
                            return false;
                        }
                        file.url = url.into();
                    }
                    true
                })
        });
        changed |= source.vendors.len() != count;
    }
    changed
}

fn write_cache(home: &Path, cache: &BTreeMap<String, CachedSource>) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(home)?;
    serde_json::to_writer_pretty(&mut tmp, cache)?;
    tmp.persist(home.join(CACHE_FILE))?;
    Ok(())
}

fn load_cache(home: &Path, sources: &[SourceConfig]) -> BTreeMap<String, CachedSource> {
    let mut cache = fs::read(home.join(CACHE_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    if sanitize_cache(&mut cache, sources)
        && let Err(err) = write_cache(home, &cache)
    {
        tracing::warn!(%err, "cannot repair legacy vendor cache");
    }
    cache
}

fn scan_installed_markers(plugins_dir: &Path) -> BTreeMap<String, InstalledSourceMarker> {
    let mut out = BTreeMap::new();
    let Ok(entries) = fs::read_dir(plugins_dir) else {
        return out;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if official::directory(&path).is_err() {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()).map(str::to_owned) else {
            continue;
        };
        if crossagents_core::validate_slug(&name).is_err() {
            continue;
        }
        let marker_path = path.join(SOURCE_MARKER_FILE);
        if let Ok(bytes) = official::read_regular(&marker_path, MAX_SOURCE_MARKER_BYTES)
            && let Ok(marker) = serde_json::from_slice::<InstalledSourceMarker>(&bytes)
        {
            out.insert(name, marker);
        }
    }
    out
}

fn validate_source_url(raw: &str) -> Result<(), CoreError> {
    let url = Url::parse(raw.trim())
        .map_err(|err| CoreError::Conflict(format!("invalid source URL {raw:?}: {err}")))?;
    match url.scheme() {
        "https" => Ok(()),
        "http"
            if url
                .host_str()
                .is_some_and(|h| matches!(h, "127.0.0.1" | "localhost" | "::1")) =>
        {
            Ok(())
        }
        other => Err(CoreError::Conflict(format!(
            "vendor source URL must use https:// (got {other}://)"
        ))),
    }
}

fn resolve_file_url(base: &Url, raw: &str) -> Result<Url, CoreError> {
    let url = if raw.contains("://") {
        Url::parse(raw)
            .map_err(|err| CoreError::Conflict(format!("invalid file URL {raw:?}: {err}")))?
    } else {
        base.join(raw).map_err(|err| {
            CoreError::Conflict(format!("invalid relative file URL {raw:?}: {err}"))
        })?
    };
    validate_source_url(url.as_str())?;
    Ok(url)
}

fn sanitize_relative_path(raw: &str) -> Result<PathBuf, CoreError> {
    if raw.is_empty() || raw.contains('\\') || raw.contains('\0') {
        return Err(CoreError::Conflict(format!("invalid file path {raw:?}")));
    }
    let mut clean = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::Normal(part) => {
                let Some(s) = part.to_str() else {
                    return Err(CoreError::Conflict(format!("non-UTF-8 path {raw:?}")));
                };
                if s.eq_ignore_ascii_case(SOURCE_MARKER_FILE)
                    || s.contains(':')
                    || s.ends_with(['.', ' '])
                    || s.is_empty()
                {
                    return Err(CoreError::Conflict(format!("reserved file path {raw:?}")));
                }
                clean.push(s);
            }
            _ => {
                return Err(CoreError::Conflict(format!(
                    "disallowed path traversal or root component in {raw:?}"
                )));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err(CoreError::Conflict("empty file path".into()));
    }
    Ok(clean)
}

pub(crate) fn normalize_sha256(raw: &str) -> Result<String, CoreError> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(trimmed)
    } else {
        Err(CoreError::Conflict(format!(
            "invalid sha256 digest {raw:?} (expected 64 hex chars)"
        )))
    }
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn swap_dir(staged: &Path, target: &Path) -> Result<(), CoreError> {
    let backup = target.with_file_name(format!(
        ".backup-{}-{}",
        target
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("plugin"),
        uuid::Uuid::new_v4()
    ));
    let had_existing = target.exists();
    if had_existing {
        fs::rename(target, &backup).map_err(storage)?;
    }
    if let Err(err) = fs::rename(staged, target) {
        if had_existing {
            if let Err(restore) = fs::rename(&backup, target) {
                return Err(storage(format!(
                    "{err}; cannot restore vendor backup at {}: {restore}",
                    backup.display()
                )));
            }
        }
        return Err(storage(err));
    }
    if had_existing {
        let _ = fs::remove_dir_all(&backup);
    }
    Ok(())
}

fn storage(err: impl std::fmt::Display) -> CoreError {
    CoreError::Storage(err.to_string())
}

// ---- Minisign Ed25519 signature verification -----------------------------------------------

/// Parses a Minisign Ed25519 public key from either:
/// - a raw base64 key line (`RWT4...`, 42 decoded bytes: `b"Ed" || key_id[8] || pk[32]`),
/// - a 2-line Minisign `.pub` text (`untrusted comment: ...\nRWT4...`), or
/// - a base64-encoded 2-line Minisign `.pub` string (as used by Tauri's `pubkey` config).
pub fn parse_minisign_pubkey(raw: &str) -> Result<([u8; 8], PublicKey)> {
    let trimmed = raw.trim();
    let candidate_line = if trimmed.contains('\n') {
        trimmed
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with("untrusted comment:"))
            .ok_or_else(|| anyhow!("missing public key line"))?
            .to_owned()
    } else if let Ok(decoded) = STANDARD.decode(trimmed)
        && let Ok(text) = std::str::from_utf8(&decoded)
        && text.starts_with("untrusted comment:")
    {
        text.lines()
            .map(str::trim)
            .find(|l| !l.is_empty() && !l.starts_with("untrusted comment:"))
            .ok_or_else(|| anyhow!("missing public key line in wrapped pubkey"))?
            .to_owned()
    } else {
        trimmed.to_owned()
    };

    let bytes = STANDARD
        .decode(candidate_line.trim())
        .context("invalid base64 in minisign public key")?;
    ensure!(
        bytes.len() == 42,
        "expected 42-byte minisign public key, got {} bytes",
        bytes.len()
    );
    ensure!(
        &bytes[0..2] == b"Ed",
        "unsupported minisign key algorithm {:?}",
        &bytes[0..2]
    );
    let mut key_id = [0u8; 8];
    key_id.copy_from_slice(&bytes[2..10]);
    let pk = PublicKey::from_slice(&bytes[10..42])
        .map_err(|err| anyhow!("invalid Ed25519 key: {err}"))?;
    Ok((key_id, pk))
}

/// Verifies a standard 4-line Minisign signature (or a base64-wrapped 4-line signature) over
/// `message` against `pubkey_raw`. Supports both pure (`"Ed"`) and BLAKE2b-512 prehashed
/// (`"ED"`) Minisign modes and always checks the trusted-comment global signature.
pub fn verify_minisign(pubkey_raw: &str, message: &[u8], sig_raw: &str) -> Result<()> {
    let (want_key_id, pk) = parse_minisign_pubkey(pubkey_raw)?;

    let trimmed = sig_raw.trim();
    let decoded_sig_text;
    let text = if trimmed.contains('\n') {
        trimmed
    } else if let Ok(decoded) = STANDARD.decode(trimmed)
        && let Ok(s) = std::str::from_utf8(&decoded)
        && s.contains('\n')
    {
        decoded_sig_text = s.to_owned();
        decoded_sig_text.as_str()
    } else {
        bail!("minisign signature must contain 4 lines");
    };

    let lines: Vec<&str> = text.lines().map(|l| l.trim_end_matches('\r')).collect();
    ensure!(
        lines.len() >= 4,
        "minisign signature expected 4 lines, got {}",
        lines.len()
    );
    ensure!(
        lines[0].starts_with("untrusted comment:"),
        "missing untrusted comment header in signature"
    );
    let sig_blob = STANDARD
        .decode(lines[1].trim())
        .context("invalid base64 in signature line 2")?;
    ensure!(
        sig_blob.len() == 74,
        "expected 74-byte minisign signature blob, got {} bytes",
        sig_blob.len()
    );
    let alg = &sig_blob[0..2];
    let prehashed = match alg {
        b"Ed" => false,
        b"ED" => true,
        _ => bail!("unsupported minisign signature algorithm {:?}", alg),
    };
    let sig_key_id = &sig_blob[2..10];
    ensure!(
        sig_key_id == want_key_id,
        "minisign signature key id mismatch"
    );
    let sig = Signature::from_slice(&sig_blob[10..74])
        .map_err(|err| anyhow!("invalid Ed25519 signature bytes: {err}"))?;

    if prehashed {
        let digest = blake2b_simd::blake2b(message);
        pk.verify(digest.as_bytes(), &sig)
            .map_err(|_| anyhow!("minisign prehashed signature verification failed"))?;
    } else {
        pk.verify(message, &sig)
            .map_err(|_| anyhow!("minisign signature verification failed"))?;
    }

    let trusted_comment = lines[2]
        .strip_prefix("trusted comment: ")
        .ok_or_else(|| anyhow!("missing 'trusted comment: ' prefix on line 3"))?;
    let global_sig_bytes = STANDARD
        .decode(lines[3].trim())
        .context("invalid base64 in global signature line 4")?;
    let global_sig = Signature::from_slice(&global_sig_bytes)
        .map_err(|err| anyhow!("invalid global Ed25519 signature: {err}"))?;
    let mut global_msg = Vec::with_capacity(64 + trusted_comment.len());
    global_msg.extend_from_slice(&sig_blob[10..74]);
    global_msg.extend_from_slice(trusted_comment.as_bytes());
    pk.verify(&global_msg, &global_sig)
        .map_err(|_| anyhow!("minisign trusted-comment global signature verification failed"))?;

    Ok(())
}

#[cfg(test)]
mod tests {
    mod preflight;
    mod switch;

    use super::*;
    use axum::Router;
    use axum::routing::get;
    use crossagents_store_sqlite::SqliteStore;
    use ed25519_compact::{KeyPair, Seed};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn make_minisign_keypair(seed_byte: u8) -> (KeyPair, [u8; 8], String) {
        let kp = KeyPair::from_seed(Seed::new([seed_byte; 32]));
        let key_id = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, seed_byte];
        let mut pk_blob = Vec::with_capacity(42);
        pk_blob.extend_from_slice(b"Ed");
        pk_blob.extend_from_slice(&key_id);
        pk_blob.extend_from_slice(kp.pk.as_ref());
        (kp, key_id, STANDARD.encode(&pk_blob))
    }

    fn sign_minisign(kp: &KeyPair, key_id: [u8; 8], msg: &[u8], prehashed: bool) -> String {
        let sig = if prehashed {
            let digest = blake2b_simd::blake2b(msg);
            kp.sk.sign(digest.as_bytes(), None)
        } else {
            kp.sk.sign(msg, None)
        };
        let mut sig_blob = Vec::with_capacity(74);
        sig_blob.extend_from_slice(if prehashed { b"ED" } else { b"Ed" });
        sig_blob.extend_from_slice(&key_id);
        sig_blob.extend_from_slice(sig.as_ref());

        let trusted = "timestamp:1796190000\tfile:index.json";
        let mut global_msg = Vec::with_capacity(64 + trusted.len());
        global_msg.extend_from_slice(sig.as_ref());
        global_msg.extend_from_slice(trusted.as_bytes());
        let global_sig = kp.sk.sign(&global_msg, None);

        format!(
            "untrusted comment: test signature\n{}\ntrusted comment: {}\n{}\n",
            STANDARD.encode(&sig_blob),
            trusted,
            STANDARD.encode(global_sig.as_ref())
        )
    }

    #[test]
    fn official_pubkey_parses_cleanly() {
        let (key_id, _) = parse_minisign_pubkey(OFFICIAL_VENDOR_PUBKEY).unwrap();
        // ED01753B7DF863F8 in little-endian bytes
        assert_eq!(key_id, [0xF8, 0x63, 0xF8, 0x7D, 0x3B, 0x75, 0x01, 0xED]);
    }

    #[test]
    fn minisign_verifies_pure_prehashed_and_rejects_tampering() {
        let (kp, key_id, pubkey) = make_minisign_keypair(7);
        let msg = br#"{"schema":1,"vendors":[]}"#;

        for prehashed in [false, true] {
            let sig = sign_minisign(&kp, key_id, msg, prehashed);
            verify_minisign(&pubkey, msg, &sig).unwrap();
            // Base64-wrapped signature also verifies
            verify_minisign(&pubkey, msg, &STANDARD.encode(&sig)).unwrap();
            // Tampered payload fails
            assert!(verify_minisign(&pubkey, b"tampered", &sig).is_err());
            // Wrong pubkey fails
            let (_, _, other_pk) = make_minisign_keypair(9);
            assert!(verify_minisign(&other_pk, msg, &sig).is_err());
        }
    }

    #[test]
    fn sanitize_relative_path_rejects_traversal_and_reserved() {
        assert_eq!(
            sanitize_relative_path("plugin.toml").unwrap(),
            PathBuf::from("plugin.toml")
        );
        assert_eq!(
            sanitize_relative_path("scripts/adapter.mjs").unwrap(),
            PathBuf::from("scripts/adapter.mjs")
        );
        assert!(sanitize_relative_path("../escape.toml").is_err());
        assert!(sanitize_relative_path("/abs/path").is_err());
        assert!(sanitize_relative_path("a\\b.toml").is_err());
        assert!(sanitize_relative_path(SOURCE_MARKER_FILE).is_err());
    }

    #[tokio::test]
    async fn signed_official_sync_install_overlay_and_uninstall_round_trip() {
        let (kp, key_id, pubkey) = make_minisign_keypair(42);
        let plugin_toml = r#"
name = "qoder-cn"
api_host = "patched-gateway.qoder.com.cn"
"#
        .to_owned();
        let file_sha = sha256_hex(plugin_toml.as_bytes());
        let index = VendorIndex {
            schema: 1,
            generated_at: Some(Utc::now()),
            vendors: vec![VendorIndexEntry {
                name: "qoder-cn".into(),
                version: "1.0.1".into(),
                display_name: Some("Qoder CN".into()),
                description: Some("Hot-patch gateway host".into()),
                kind: VendorCatalogKind::Overlay,
                min_hub_version: Some("0.3.25".into()),
                files: vec![VendorIndexFile {
                    path: "plugin.toml".into(),
                    url: "vendors/qoder-cn/plugin.toml".into(),
                    sha256: file_sha,
                }],
            }],
        };
        let index_bytes = serde_json::to_vec(&index).unwrap();
        let sig_text = sign_minisign(&kp, key_id, &index_bytes, true);
        let tamper_file = Arc::new(AtomicBool::new(false));
        let tamper_signature = Arc::new(AtomicBool::new(false));

        let app = Router::new()
            .route(
                "/index.json",
                get({
                    let body = index_bytes.clone();
                    move || async move { body.clone() }
                }),
            )
            .route(
                "/index.json.sig",
                get({
                    let sig = sig_text.clone();
                    let tamper_signature = tamper_signature.clone();
                    move || async move {
                        if tamper_signature.load(Ordering::Relaxed) {
                            "invalid signature".into()
                        } else {
                            sig
                        }
                    }
                }),
            )
            .route(
                "/vendors/qoder-cn/plugin.toml",
                get({
                    let toml = plugin_toml.clone();
                    let tamper_file = tamper_file.clone();
                    move || async move {
                        if tamper_file.load(Ordering::Relaxed) {
                            "changed since sync".into()
                        } else {
                            toml
                        }
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().to_path_buf();
        let sources = VendorSources::with_sources(
            home.clone(),
            vec![SourceConfig {
                id: OFFICIAL_SOURCE_ID.into(),
                name: "Test Official".into(),
                url: format!("http://{addr}/index.json"),
                mirrors: Vec::new(),
                public_key: Some(pubkey),
                enabled: true,
                official: true,
            }],
        );
        let trust = PluginTrust::load(home.clone(), BTreeMap::new());
        let registry = PluginRegistry::from_sources(&BTreeMap::new(), &[]);
        let store: Arc<dyn crossagents_core::Store> =
            Arc::new(SqliteStore::open_in_memory().await.unwrap());
        let bus = Arc::new(EventBus::new(store));
        let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));

        let synced = sources.sync(None, &trust).await.unwrap();
        assert_eq!(synced.sources.len(), 1);
        assert!(synced.sources[0].signature_verified);
        assert_eq!(synced.entries.len(), 1);
        assert_eq!(synced.entries[0].installed_version, None);

        let after_install = sources
            .install(
                OFFICIAL_SOURCE_ID,
                "qoder-cn",
                None,
                &trust,
                &registry,
                &accounts,
                &bus,
            )
            .await
            .unwrap();
        assert_eq!(
            after_install.entries[0].installed_version.as_deref(),
            Some("1.0.1")
        );
        assert!(!after_install.entries[0].update_available);
        assert_eq!(
            registry
                .config("qoder-cn")
                .and_then(|c| c.api_host)
                .as_deref(),
            Some("patched-gateway.qoder.com.cn")
        );

        tamper_file.store(true, Ordering::Relaxed);
        let err = sources
            .install(
                OFFICIAL_SOURCE_ID,
                "qoder-cn",
                None,
                &trust,
                &registry,
                &accounts,
                &bus,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("SHA-256 mismatch"));
        assert_eq!(
            fs::read_to_string(home.join("plugins/qoder-cn/plugin.toml")).unwrap(),
            plugin_toml
        );

        tamper_signature.store(true, Ordering::Relaxed);
        let failed = sources
            .sync(Some(OFFICIAL_SOURCE_ID), &trust)
            .await
            .unwrap();
        assert!(!failed.sources[0].signature_verified);
        let reason = failed.entries[0].blocked_reason.as_deref().unwrap();
        assert!(reason.contains("index signature verification failed"));
        let err = sources
            .install(
                OFFICIAL_SOURCE_ID,
                "qoder-cn",
                None,
                &trust,
                &registry,
                &accounts,
                &bus,
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains(reason));

        let installation = &failed.installed.as_ref().unwrap()[0];
        let after_uninstall = sources
            .uninstall(
                "qoder-cn",
                None,
                installation.uninstall_token.as_deref(),
                &trust,
                &registry,
                &accounts,
                &bus,
            )
            .await
            .unwrap();
        assert_eq!(after_uninstall.entries[0].installed_version, None);
        // Reverts cleanly to built-in manifest
        assert_eq!(
            registry
                .config("qoder-cn")
                .and_then(|c| c.api_host)
                .as_deref(),
            Some("gateway.qoder.com.cn")
        );
    }
}
