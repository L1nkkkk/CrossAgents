//! Durable switch state for independent official data overlays. All releases are
//! written to fresh directories. The state file is the only switch commit point.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use crossagents_api_types::{VendorCatalogKind, VendorRelease};
use crossagents_core::CoreError;
use crossagents_plugins::{PluginConfig, manifest};
use semver::Version;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::{
    MAX_FILE_BYTES, MAX_INDEX_BYTES, OFFICIAL_VENDOR_PUBKEY, VendorIndexEntry, check_hub_version,
    normalize_sha256, parse_index, sha256_hex, verify_minisign,
};

pub(super) const NAME: &str = "codex";
const ROOT: &str = "vendor-overlays";
const STATE: &str = "codex.json";
const PROOF: &str = ".crossagents-source.json";
const PAYLOAD: &str = "payload";
const MAX_STATE_BYTES: usize = 8192;
const MAX_PROOF_BYTES: usize = MAX_INDEX_BYTES * 6 + 64 * 1024;
pub(super) const MAX_VERSION_BYTES: usize = 256;

pub(crate) type Overlay = (String, PluginConfig, PathBuf);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Proof {
    pub(super) index: String,
    pub(super) signature: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Release {
    id: Uuid,
    version: Version,
    hash: String,
    proof_hash: String,
}

impl Release {
    pub(super) fn version(&self) -> String {
        self.version.to_string()
    }

    pub(crate) fn public(&self) -> VendorRelease {
        VendorRelease::Official {
            version: self.version(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) enum Target {
    BuiltIn,
    Official(Release),
}

impl Target {
    pub(super) fn public(&self) -> VendorRelease {
        match self {
            Self::BuiltIn => VendorRelease::BuiltIn,
            Self::Official(release) => release.public(),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct SwitchState {
    pub(super) revision: Uuid,
    pub(super) active: Option<Release>,
    pub(super) previous: Option<Target>,
    pub(super) high_water: Option<Release>,
}

impl SwitchState {
    /// Binds an operation to the complete selection shown by the catalog.
    pub(super) fn token(&self) -> String {
        sha256_hex(&serde_json::to_vec(self).expect("overlay switch state serializes"))
    }

    fn releases(&self) -> impl Iterator<Item = &Release> {
        let previous = match self.previous.as_ref() {
            Some(Target::Official(release)) => Some(release),
            _ => None,
        };
        self.active
            .iter()
            .chain(previous)
            .chain(self.high_water.iter())
    }

    fn contains(&self, release: &Release) -> bool {
        self.releases().any(|selected| selected.id == release.id)
    }

    fn check_history(&self) -> Result<()> {
        ensure!(
            (self.revision.is_nil() && self == &Self::default())
                || (!self.revision.is_nil() && self.high_water.is_some()),
            "inconsistent switch revision or missing high-water mark"
        );
        if let Some(active) = &self.active {
            ensure!(
                self.high_water.as_ref().is_some_and(|high| {
                    active == high
                        || (active.id != high.id
                            && active.version.cmp_precedence(&high.version).is_lt())
                }),
                "inconsistent active overlay version"
            );
        }
        if let Some(previous) = &self.previous {
            let active = self
                .active
                .as_ref()
                .context("missing active overlay version")?;
            ensure!(
                self.high_water.as_ref() == Some(active),
                "inconsistent overlay rollback state"
            );
            if let Target::Official(previous) = previous {
                ensure!(
                    previous.id != active.id
                        && previous.version.cmp_precedence(&active.version).is_lt(),
                    "inconsistent previous overlay version"
                );
            }
        }
        Ok(())
    }
}

/// Package-specific validation stays separate. The durable selection, receipt,
/// staging, commit and recovery protocol is shared by both kinds of overlay.
pub(crate) trait Slot {
    type Entry: PartialEq;
    type Data;
    const FILE: &'static str;
    const STATE: &'static str;
    fn path(&self) -> PathBuf;
    fn check_target(&self, home: &Path) -> Result<()>;
    fn signed_entry(&self, bytes: &[u8]) -> Result<Self::Entry>;
    fn identity(entry: &Self::Entry) -> Result<(Version, String)>;
    fn compatible(entry: &Self::Entry) -> Result<()>;
    fn same_release(original: &Self::Entry, offered: &Self::Entry) -> bool {
        original == offered
    }
    fn payload(path: &Path, entry: &Self::Entry, release: &Release) -> Result<Self::Data>;
}

#[derive(Clone)]
pub(crate) struct Efforts;

pub(super) struct PreparedRelease<'a, S: Slot> {
    pub(super) release: Release,
    store: &'a OfficialStore<S>,
    created: bool,
}

impl<S: Slot> PreparedRelease<'_, S> {
    pub(super) fn keep(mut self) {
        self.created = false;
    }
}

impl<S: Slot> Drop for PreparedRelease<'_, S> {
    fn drop(&mut self) {
        if self.created
            && self
                .store
                .read()
                .is_ok_and(|current| !current.contains(&self.release))
        {
            self.store.remove_unused(&self.release);
        }
    }
}

#[derive(Clone)]
pub(crate) struct OfficialStore<S = Efforts> {
    slot: S,
    home: PathBuf,
    key: String,
    #[cfg(test)]
    fail_commit: std::sync::Arc<std::sync::atomic::AtomicBool>,
}

impl OfficialStore {
    pub(crate) fn new(home: PathBuf) -> Self {
        Self {
            home,
            slot: Efforts,
            key: OFFICIAL_VENDOR_PUBKEY.to_owned(),
            #[cfg(test)]
            fail_commit: Default::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn with_key(home: PathBuf, key: String) -> Self {
        Self {
            key,
            ..Self::new(home)
        }
    }

    #[cfg(test)]
    pub(super) fn fail_next_commit(&self) {
        self.fail_commit
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub(super) fn for_slot<S: Slot>(&self, slot: S) -> OfficialStore<S> {
        OfficialStore {
            home: self.home.clone(),
            key: self.key.clone(),
            slot,
            #[cfg(test)]
            fail_commit: self.fail_commit.clone(),
        }
    }
}

impl Slot for Efforts {
    type Entry = VendorIndexEntry;
    type Data = Overlay;
    const FILE: &'static str = manifest::MANIFEST;
    const STATE: &'static str = STATE;
    fn path(&self) -> PathBuf {
        ROOT.into()
    }

    fn check_target(&self, home: &Path) -> Result<()> {
        let plugins = home.join("plugins");
        if present(&plugins)? {
            directory(&plugins)?;
            for entry in fs::read_dir(&plugins)? {
                ensure!(
                    !entry?
                        .file_name()
                        .to_string_lossy()
                        .eq_ignore_ascii_case(NAME),
                    "plugins/codex is locally managed or belongs to another source"
                );
            }
        }
        Ok(())
    }

    fn signed_entry(&self, bytes: &[u8]) -> Result<Self::Entry> {
        // An offline receipt has no fetch origin. Only the Codex entry is
        // consumed here and no downloads are authorized by this parse.
        parse_index(
            bytes,
            true,
            &reqwest::Url::parse(super::OFFICIAL_SOURCE_URL)?,
        )?
        .vendors
        .into_iter()
        .find(|entry| entry.name == NAME)
        .context("official signed index has no Codex entry")
    }

    fn identity(entry: &Self::Entry) -> Result<(Version, String)> {
        package_identity(entry)
    }

    fn compatible(entry: &Self::Entry) -> Result<()> {
        check_hub_version(entry.min_hub_version.as_deref(), crate::VERSION)
            .map_err(anyhow::Error::msg)
    }

    // Existing Codex receipts bind the version and digest. Repackaging
    // unrelated display fields must not invalidate that older contract.
    fn same_release(_: &Self::Entry, _: &Self::Entry) -> bool {
        true
    }

    fn payload(path: &Path, _: &Self::Entry, release: &Release) -> Result<Overlay> {
        verify_payload(path, release)
    }
}

impl<S: Slot> OfficialStore<S> {
    fn root(&self) -> PathBuf {
        self.home.join(self.slot.path())
    }

    // Never follow a symlink or a Windows junction in a nested slot root.
    fn checked_root(&self, create: bool) -> Result<Option<PathBuf>> {
        let mut path = self.home.clone();
        for component in self.slot.path().components() {
            path.push(component);
            if !present(&path)? {
                if !create {
                    return Ok(None);
                }
                fs::create_dir(&path)?;
                #[cfg(unix)]
                fs::File::open(path.parent().unwrap())?.sync_all()?;
            }
            directory(&path)?;
        }
        Ok(Some(path))
    }

    pub(super) fn read(&self) -> Result<SwitchState> {
        let Some(root) = self.checked_root(false)? else {
            return Ok(SwitchState::default());
        };
        if !present(&root.join(S::STATE))? && fs::read_dir(&root)?.next().is_none() {
            return Ok(SwitchState::default());
        }
        let state: SwitchState =
            serde_json::from_slice(&read_regular(&root.join(S::STATE), MAX_STATE_BYTES)?)
                .context("invalid official switch state")?;
        state.check_history()?;
        Ok(state)
    }

    pub(crate) fn check_target(&self) -> Result<()> {
        self.slot.check_target(&self.home)
    }

    pub(super) fn commit(&self, expected: &SwitchState, next: &SwitchState) -> Result<()> {
        self.check_target()?;
        self.commit_pointer(expected, next)
    }

    fn commit_pointer(&self, expected: &SwitchState, next: &SwitchState) -> Result<()> {
        ensure!(
            self.read()? == *expected,
            "official switch state changed; refresh and retry"
        );
        next.check_history()?;
        self.write_state(next)
    }

    fn write_state(&self, state: &SwitchState) -> Result<()> {
        let bytes = serde_json::to_vec(state)?;
        ensure!(
            bytes.len() <= MAX_STATE_BYTES,
            "official switch state exceeds {MAX_STATE_BYTES} bytes"
        );
        let root = self
            .checked_root(true)?
            .context("missing switch directory")?;
        // A process exit before the first pointer is installed leaves this store empty.
        let mut temp = tempfile::NamedTempFile::new_in(&self.home)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        #[cfg(test)]
        ensure!(
            !self
                .fail_commit
                .swap(false, std::sync::atomic::Ordering::SeqCst),
            "injected failure after writing official switch state"
        );
        temp.persist(root.join(S::STATE))
            .context("cannot commit official switch state")?;
        #[cfg(unix)]
        if let Err(err) = fs::File::open(&root).and_then(|dir| dir.sync_all()) {
            tracing::warn!(%err, "cannot flush committed official switch directory");
        }
        Ok(())
    }

    /// Records the verified payload and its signed index before changing the live pointer.
    pub(super) fn store(
        &self,
        expected: &SwitchState,
        staged: &Path,
        entry: &S::Entry,
        proof: &Proof,
    ) -> Result<PreparedRelease<'_, S>> {
        let signed = self.signed_entry(proof)?;
        ensure!(
            &signed == entry,
            "the staged official entry differs from the signed index"
        );
        S::compatible(entry)?;
        let (version, hash) = S::identity(entry)?;
        if let Some(previous) = expected.high_water.as_ref()
            && previous.version == version
            && previous.hash == hash
            && self.verify(previous).is_ok()
        {
            S::payload(staged, entry, previous)?;
            return Ok(PreparedRelease {
                release: previous.clone(),
                store: self,
                created: false,
            });
        }
        let proof = serde_json::to_vec(proof)?;
        ensure!(
            proof.len() <= MAX_PROOF_BYTES,
            "official source proof exceeds {MAX_PROOF_BYTES} bytes"
        );
        let release = Release {
            id: Uuid::new_v4(),
            version,
            hash,
            proof_hash: sha256_hex(&proof),
        };
        S::payload(staged, entry, &release)?;

        let root = self
            .checked_root(true)?
            .context("missing switch directory")?;
        if !present(&root.join(S::STATE))? {
            // Initialize the pointer before creating a release. Later absence of this file
            // in a populated store is an error, rather than an empty version history.
            self.commit(expected, expected)?;
        }
        directory(&root)?;
        let mut receipt = tempfile::NamedTempFile::new_in(&self.home)?;
        receipt.write_all(&proof)?;
        receipt.as_file().sync_all()?;
        let draft = tempfile::Builder::new()
            .prefix(".vendor-release-")
            .tempdir_in(&self.home)?;
        let dir = draft.path();
        let payload = dir.join(PAYLOAD);
        fs::rename(staged, &payload)?;
        fs::OpenOptions::new()
            .write(true)
            .open(payload.join(S::FILE))?
            .sync_all()?;
        {
            let mut marker = fs::File::create_new(dir.join(PROOF))?;
            marker.write_all(&proof)?;
            marker.sync_all()?;
        }
        #[cfg(unix)]
        for parent in [payload.as_path(), dir] {
            fs::File::open(parent)?.sync_all()?;
        }
        fs::rename(dir, root.join(release.id.to_string()))?;
        let prepared = PreparedRelease {
            release,
            store: self,
            created: true,
        };
        receipt
            .persist_noclobber(self.receipt_path(&prepared.release))
            .context("cannot persist the official version receipt")?;
        #[cfg(unix)]
        fs::File::open(&root)?.sync_all()?;
        Ok(prepared)
    }

    /// Reclaims only directories we can identify from the prior state and still verify.
    pub(super) fn prune_retired(&self, old: &SwitchState, current: &SwitchState) {
        let mut seen = std::collections::BTreeSet::new();
        for release in old.releases() {
            if seen.insert(release.id)
                && !current.contains(release)
                && self.read().is_ok_and(|on_disk| on_disk == *current)
            {
                self.remove_unused(release);
            }
        }
    }

    fn remove_unused(&self, release: &Release) {
        let remove = || -> Result<()> {
            self.verify(release)?;
            let manifest = self
                .root()
                .join(release.id.to_string())
                .join(PAYLOAD)
                .join(S::FILE);
            let receipt = self.receipt_path(release);
            let has_receipt = present(&receipt)?;
            if has_receipt {
                self.verify_proof(release, &read_regular(&receipt, MAX_PROOF_BYTES)?)?;
            }
            let payload = manifest
                .parent()
                .context("missing release payload directory")?;
            let dir = payload.parent().context("missing release directory")?;
            // Remove only verified files, leaving any unexpected directory entries.
            fs::remove_file(&manifest)?;
            fs::remove_file(dir.join(PROOF))?;
            fs::remove_dir(payload)?;
            fs::remove_dir(dir)?;
            if has_receipt {
                fs::remove_file(receipt)?;
            }
            Ok(())
        };
        if let Err(err) = remove() {
            tracing::warn!(id = %release.id, %err, "preserving unused official release");
        }
    }

    fn signed_entry(&self, proof: &Proof) -> Result<S::Entry> {
        ensure!(
            proof.index.len() <= MAX_INDEX_BYTES,
            "official index is too large"
        );
        ensure!(
            proof.signature.len() <= 64 * 1024,
            "official signature is too large"
        );
        verify_minisign(&self.key, proof.index.as_bytes(), &proof.signature)
            .context("official index signature verification failed")?;
        self.slot.signed_entry(proof.index.as_bytes())
    }

    fn receipt_path(&self, release: &Release) -> PathBuf {
        self.root().join(format!("{}.receipt.json", release.id))
    }

    fn verify_proof(&self, release: &Release, bytes: &[u8]) -> Result<S::Entry> {
        let proof = serde_json::from_slice(bytes)?;
        let entry = self.signed_entry(&proof)?;
        let (version, hash) = S::identity(&entry)?;
        ensure!(
            release.version == version
                && release.hash == hash
                && release.proof_hash == sha256_hex(bytes),
            "official release does not match its signed index"
        );
        Ok(entry)
    }

    fn verify_high_water(&self, release: &Release) -> Result<S::Entry> {
        let root = self
            .checked_root(false)?
            .context("missing switch directory")?;
        let receipt = self.receipt_path(release);
        if let Ok(entry) = read_regular(&receipt, MAX_PROOF_BYTES)
            .and_then(|bytes| self.verify_proof(release, &bytes))
        {
            return Ok(entry);
        }
        // Earlier layouts kept the signature only beside the manifest. That copy
        // can also establish the floor when the receipt is missing or damaged.
        let dir = root.join(release.id.to_string());
        directory(&dir)?;
        self.verify_proof(release, &read_regular(&dir.join(PROOF), MAX_PROOF_BYTES)?)
    }

    /// Only a pristine store can start a new version history. A reset pointer
    /// beside receipts cannot establish a trustworthy version floor.
    pub(super) fn check_empty_history(&self) -> Result<()> {
        if let Some(root) = self.checked_root(false)? {
            for entry in fs::read_dir(root)? {
                ensure!(
                    entry?.file_name() == S::STATE,
                    "missing highest installed version"
                );
            }
        }
        Ok(())
    }

    pub(super) fn check_candidate(&self, state: &SwitchState, entry: &S::Entry) -> Result<()> {
        use std::cmp::Ordering;

        S::compatible(entry)?;
        let (version, hash) = S::identity(entry)?;
        if let Some(high) = &state.high_water {
            let original = self
                .verify_high_water(high)
                .context("cannot verify highest installed version")?;
            match version.cmp_precedence(&high.version) {
                Ordering::Less => anyhow::bail!("official downgrade requires rollback"),
                Ordering::Equal => ensure!(
                    version == high.version
                        && hash == high.hash
                        && S::same_release(&original, entry),
                    "same official version refers to different signed content"
                ),
                Ordering::Greater => {}
            }
        }
        ensure!(
            !state
                .active
                .as_ref()
                .is_some_and(|active| active.version == version),
            "this official version is already active"
        );
        Ok(())
    }

    /// Revalidates the selection at startup and on reload under the plugin mutation lock.
    pub(crate) fn recover_active(&self) -> Result<Option<(Release, S::Data)>> {
        let state = self.read()?;
        self.recover(&state, &mut None, |_| Ok(()))
    }

    pub(super) fn recover(
        &self,
        state: &SwitchState,
        warning: &mut Option<String>,
        check_previous: impl FnOnce(&S::Data) -> Result<()>,
    ) -> Result<Option<(Release, S::Data)>> {
        let Some(active) = &state.active else {
            return Ok(None);
        };
        let damage = match self.verify(active) {
            Ok(overlay) => return Ok(Some((active.clone(), overlay))),
            Err(err) => err,
        };
        let mut reason = format!(
            "Recovered from damaged version {}: {damage:#}",
            active.version
        );
        let selected = match &state.previous {
            Some(Target::Official(previous)) => match self.verify(previous).and_then(|data| {
                check_previous(&data)?;
                Ok(data)
            }) {
                Ok(overlay) => Some((previous.clone(), overlay)),
                Err(err) => {
                    tracing::warn!(version = %previous.version, %err, "cannot restore previous official overlay");
                    reason.push_str(&format!(
                        ". Cannot restore {}: {err:#}. Using built-in data",
                        previous.version
                    ));
                    None
                }
            },
            _ => None,
        };
        let next = SwitchState {
            active: selected.as_ref().map(|(release, _)| release.clone()),
            previous: None,
            revision: Uuid::new_v4(),
            ..state.clone()
        };
        // Recovery only changes Hub metadata. A local plugin or config entry can
        // still take precedence when PluginTrust assembles the live registry.
        self.commit_pointer(state, &next)
            .context("cannot persist recovery from damaged official overlay")?;
        tracing::warn!(
            version = %active.version,
            next = ?next.active.as_ref().map(|release| &release.version),
            error = %damage,
            "preserved damaged official overlay and recovered the active selection"
        );
        *warning = Some(reason);
        Ok(selected)
    }

    pub(super) fn verify(&self, release: &Release) -> Result<S::Data> {
        let root = self
            .checked_root(false)?
            .context("missing switch directory")?;
        let dir = root.join(release.id.to_string());
        directory(&dir)?;
        for entry in fs::read_dir(&dir)? {
            let name = entry?.file_name();
            ensure!(
                name == PAYLOAD || name == PROOF,
                "unexpected file in managed official release"
            );
        }
        let marker = read_regular(&dir.join(PROOF), MAX_PROOF_BYTES)?;
        let entry = self.verify_proof(release, &marker)?;
        S::compatible(&entry)?;
        S::payload(&dir.join(PAYLOAD), &entry, release)
    }
}

pub(super) fn check_entry(entry: &VendorIndexEntry) -> Result<(Version, String)> {
    check_hub_version(entry.min_hub_version.as_deref(), crate::VERSION)
        .map_err(anyhow::Error::msg)?;
    package_identity(entry)
}

fn package_identity(entry: &VendorIndexEntry) -> Result<(Version, String)> {
    ensure!(
        entry.kind == VendorCatalogKind::Overlay
            && entry.files.len() == 1
            && entry.files[0].path == manifest::MANIFEST,
        "official Codex overlay must list exactly one plugin.toml"
    );
    ensure!(
        entry.version.len() <= MAX_VERSION_BYTES,
        "official Codex version exceeds {MAX_VERSION_BYTES} bytes"
    );
    let version = Version::parse(&entry.version).context("invalid official Codex SemVer")?;
    let hash = normalize_sha256(&entry.files[0].sha256).map_err(anyhow::Error::msg)?;
    Ok((version, hash))
}

fn verify_payload(path: &Path, release: &Release) -> Result<Overlay> {
    directory(path)?;
    let manifest_path = path.join(manifest::MANIFEST);
    let bytes = read_regular(&manifest_path, MAX_FILE_BYTES)?;
    ensure!(
        sha256_hex(&bytes) == release.hash,
        "managed Codex manifest was modified or corrupted"
    );
    let overlay = manifest::load_data_overlay_in(path, NAME).map_err(anyhow::Error::msg)?;
    // The strict loader reads the file independently. Compare the fields it returned
    // with the bytes covered by the signature, including if an editor raced that read.
    let signed: toml::Value = toml::from_str(std::str::from_utf8(&bytes)?)?;
    ensure!(
        signed.as_table().is_some_and(|table| table.len() == 2)
            && signed.get("name").and_then(toml::Value::as_str) == Some(overlay.0.as_str())
            && signed
                .get("efforts")
                .and_then(toml::Value::as_array)
                .is_some_and(|efforts| {
                    efforts.iter().map(toml::Value::as_str).eq(overlay
                        .1
                        .efforts
                        .iter()
                        .map(|effort| Some(effort.as_str())))
                }),
        "Codex manifest changed while being parsed"
    );
    ensure!(
        read_regular(&manifest_path, MAX_FILE_BYTES)? == bytes,
        "Codex manifest changed while being verified"
    );
    Ok(overlay)
}

pub(super) fn present(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err),
    }
}

pub(super) fn directory(path: &Path) -> Result<()> {
    let meta =
        fs::symlink_metadata(path).with_context(|| format!("checking {}", path.display()))?;
    ensure!(
        meta.is_dir() && !linked(&meta),
        "not a regular directory: {}",
        path.display()
    );
    Ok(())
}

pub(super) fn read_regular(path: &Path, limit: usize) -> Result<Vec<u8>> {
    let meta =
        fs::symlink_metadata(path).with_context(|| format!("checking {}", path.display()))?;
    ensure!(
        meta.is_file() && !linked(&meta),
        "not a regular file: {}",
        path.display()
    );
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take((limit + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "file is too large: {}",
        path.display()
    );
    Ok(bytes)
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.is_symlink()
    }
}

pub(super) fn conflict(err: impl std::fmt::Display) -> CoreError {
    CoreError::Conflict(err.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_a_combined_state_larger_than_the_read_limit_before_replacing_it() {
        let home = tempfile::tempdir().unwrap();
        let store = OfficialStore::new(home.path().to_path_buf());
        let before = SwitchState::default();
        store.commit(&before, &before).unwrap();
        let original = fs::read(store.root().join(STATE)).unwrap();
        let release = |major| Release {
            id: Uuid::new_v4(),
            version: Version::parse(&format!("{major}.0.0+{}", "a".repeat(3000))).unwrap(),
            hash: "0".repeat(64),
            proof_hash: "0".repeat(64),
        };
        let active = release(2);
        let oversized = SwitchState {
            revision: Uuid::new_v4(),
            active: Some(active.clone()),
            previous: Some(Target::Official(release(1))),
            high_water: Some(active),
        };
        let err = store.commit(&before, &oversized).unwrap_err();
        assert!(err.to_string().contains("switch state exceeds"));
        assert_eq!(fs::read(store.root().join(STATE)).unwrap(), original);
        assert_eq!(store.read().unwrap(), before);
    }
}
