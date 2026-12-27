use std::collections::HashSet;
use std::fmt;
use std::marker::PhantomData;
use std::sync::LazyLock;

use anyhow::{Context, Result, ensure};
use semver::Version;
use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer};
use sha2::{Digest, Sha256};

use crate::builtin;

pub const MAX_MODEL_BYTES: usize = 512 * 1024;
pub const MODEL_FILE: &str = "models.json";
const MAX_INDEX_BYTES: usize = 2 * 1024 * 1024;
const MAX_MODELS: usize = 512;
const MAX_CONTEXT: u64 = (1 << 53) - 1;

/// Serde structs accept positional arrays too. Require an object at every level,
/// streaming keys straight to the derived visitor so duplicates cannot disappear.
struct Object<T>(T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct OnlyMap<T>(PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for OnlyMap<T> {
            type Value = Object<T>;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a JSON object")
            }

            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }
        d.deserialize_map(OnlyMap(PhantomData))
    }
}

// Missing fields use Default. A present field must decode as T, never null.
fn present<'de, T: Deserialize<'de>, D: Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct Index {
    schema: u32,
    #[serde(default)]
    model_overlays_v1: Vec<Object<Entry>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    name: String,
    kind: String,
    version: String,
    min_hub_version: String,
    files: [Object<File>; 1],
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
    url: String,
    sha256: String,
}

/// Constructed only from the dedicated v1 array. Never add to the ordinary vendor list.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelOverlayEntry {
    name: String,
    version: Version,
    min_hub_version: Version,
    url: String,
    sha256: String,
}

impl ModelOverlayEntry {
    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn version(&self) -> &Version {
        &self.version
    }

    pub fn min_hub_version(&self) -> &Version {
        &self.min_hub_version
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn sha256(&self) -> &str {
        &self.sha256
    }

    /// A too-new entry remains visible. Call before issuing a token or activating it.
    pub fn check_hub_version(&self, current: &str) -> Result<()> {
        ensure!(
            !Version::parse(current)?
                .cmp_precedence(&self.min_hub_version)
                .is_lt(),
            "requires Hub {} or newer; current Hub version is {current}",
            self.min_hub_version
        );
        Ok(())
    }
}

/// Canonical X.Y.Z, with the same nine-digit limit as the packaging tool.
pub fn stable_version(raw: &str) -> Result<Version> {
    let version = Version::parse(raw)?;
    ensure!(
        version.pre.is_empty()
            && version.build.is_empty()
            && version.major < 1_000_000_000
            && version.minor < 1_000_000_000
            && version.patch < 1_000_000_000,
        "expected stable X.Y.Z with at most nine digits per component"
    );
    Ok(version)
}

/// Parse only the model extension. The existing index parser owns vendors and
/// codex_efforts, including their compatibility rules. Both take the original bytes.
pub fn parse_model_index(bytes: &[u8]) -> Result<Vec<ModelOverlayEntry>> {
    ensure!(bytes.len() <= MAX_INDEX_BYTES, "model index too large");
    let Object(index): Object<Index> = serde_json::from_slice(bytes)?;
    ensure!(index.schema == 1, "unsupported index schema");
    let mut entries = Vec::new();
    let mut names = HashSet::new();
    for Object(entry) in index.model_overlays_v1 {
        let name = entry.name;
        ensure!(builtin::config(&name).is_some(), "expected built-in vendor");
        ensure!(
            names.insert(name.clone()),
            "duplicate model overlay for {name}"
        );
        ensure!(entry.kind == "overlay", "expected model overlay");
        let version = stable_version(&entry.version).context("invalid model version")?;
        ensure!(
            version != Version::new(0, 0, 0),
            "model version must be positive"
        );
        let min_hub_version =
            stable_version(&entry.min_hub_version).context("invalid min_hub_version")?;
        let [Object(file)] = entry.files;
        ensure!(
            file.path == MODEL_FILE
                && file.url == format!("overlays/models/v1/{name}/{version}/{MODEL_FILE}"),
            "unexpected model file path or URL"
        );
        ensure!(
            file.sha256.len() == 64
                && file
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f')),
            "invalid model file SHA-256"
        );
        entries.push(ModelOverlayEntry {
            name,
            version,
            min_hub_version,
            url: file.url,
            sha256: file.sha256,
        });
    }
    Ok(entries)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Payload {
    schema: u32,
    name: String,
    models: Vec<Object<ModelPatch>>,
    #[serde(default)]
    remove: Vec<String>,
}

/// Data for a real request ID. No executable or plugin fields are representable.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelPatch {
    pub id: String,
    #[serde(default, deserialize_with = "present")]
    pub name: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default, deserialize_with = "present")]
    pub efforts: Option<Vec<String>>,
    #[serde(default, deserialize_with = "present")]
    pub context_window: Option<u64>,
    #[serde(default, deserialize_with = "present")]
    pub image: Option<bool>,
}

/// Validated bytes bound to an entry, not evidence of signature verification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VerifiedData {
    entry: ModelOverlayEntry,
    models: Vec<ModelPatch>,
    remove: Vec<String>,
}

impl VerifiedData {
    pub fn entry(&self) -> &ModelOverlayEntry {
        &self.entry
    }

    pub fn models(&self) -> &[ModelPatch] {
        &self.models
    }

    pub fn remove(&self) -> &[String] {
        &self.remove
    }

    /// Check directory and config IDs on install, rollback and local config changes.
    pub fn check_local_ids<'a>(&self, ids: impl IntoIterator<Item = &'a str>) -> Result<()> {
        let aliases: HashSet<_> = self
            .models
            .iter()
            .flat_map(|m| &m.aliases)
            .map(String::as_str)
            .collect();
        for id in ids {
            ensure!(
                !aliases.contains(id),
                "model alias conflicts with local ID {id:?}"
            );
        }
        Ok(())
    }
}

fn identifier(value: &str) -> bool {
    value.len() <= 128
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn display_name(value: &str) -> bool {
    // Use Unicode general categories, matching the packager's letter/number
    // whitelist. char::is_alphanumeric also accepts some invisible marks.
    static LABEL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(r"\A[\p{L}\p{N} ._()+-]+\z").expect("constant model label pattern")
    });
    (1..=128).contains(&value.chars().count())
        && value.trim() == value
        && !value.starts_with('-')
        && !value
            .split(' ')
            .any(|word| word.starts_with('-') && word.len() > 1)
        && LABEL.is_match(value)
}

/// Validate the exact downloaded bytes (or bounded read of the same single regular
/// file during recovery). A new version replaces the whole patch.
pub fn parse_model_overlay(entry: &ModelOverlayEntry, bytes: &[u8]) -> Result<VerifiedData> {
    ensure!(bytes.len() <= MAX_MODEL_BYTES, "model payload too large");
    ensure!(
        format!("{:x}", Sha256::digest(bytes)) == entry.sha256,
        "model payload SHA-256 mismatch"
    );
    let Object(payload): Object<Payload> = serde_json::from_slice(bytes)?;
    ensure!(
        payload.schema == 1 && payload.name == entry.name,
        "wrong schema or vendor"
    );
    ensure!(
        payload.models.len() <= MAX_MODELS && payload.remove.len() <= MAX_MODELS,
        "too many model IDs"
    );
    let models: Vec<_> = payload.models.into_iter().map(|Object(m)| m).collect();
    // One namespace makes even forward references, chains and cycles impossible.
    let mut ids = HashSet::new();
    for id in &payload.remove {
        ensure!(
            identifier(id) && ids.insert(id),
            "invalid or duplicate model removal"
        );
    }
    let builtin = builtin::config(entry.name()).expect("validated built-in vendor");
    for model in &models {
        ensure!(
            identifier(&model.id) && ids.insert(&model.id),
            "invalid or conflicting model ID"
        );
        if let Some(name) = &model.name {
            ensure!(display_name(name), "invalid model display name");
        }
        ensure!(model.aliases.len() <= 8, "too many model aliases");
        for alias in &model.aliases {
            ensure!(
                identifier(alias)
                    && !matches!(alias.as_str(), "auto" | "default")
                    && !builtin.models.contains(alias)
                    && ids.insert(alias),
                "invalid or conflicting model alias"
            );
        }
        if let Some(efforts) = &model.efforts {
            ensure!(efforts.len() <= 16, "too many model efforts");
            for (i, effort) in efforts.iter().enumerate() {
                ensure!(
                    crossagents_core::validate_slug(effort).is_ok()
                        && !efforts[..i].contains(effort),
                    "invalid or duplicate model effort"
                );
            }
        }
        ensure!(
            model
                .context_window
                .is_none_or(|n| (1..=MAX_CONTEXT).contains(&n)),
            "invalid context window"
        );
    }
    Ok(VerifiedData {
        entry: entry.clone(),
        models,
        remove: payload.remove,
    })
}
