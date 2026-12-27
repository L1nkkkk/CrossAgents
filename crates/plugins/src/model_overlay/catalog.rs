use std::collections::{BTreeMap, HashSet};

use anyhow::{Result, bail, ensure};
use crossagents_core::ModelInfo;

use super::{ModelPatch, VerifiedData};
use crate::builtin;

/// One execution context and one publication generation. Never supply the union
/// of other logins or default-home CLI results as evidence for this context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelScope {
    pub node: Option<String>,
    pub plugin: String,
    pub account: Option<String>,
    pub driver: String,
    pub revision: String,
}

/// Facts attached to a real ID. Unrelated metadata such as billing is passed through.
#[derive(Debug, Clone, PartialEq)]
pub struct ModelFacts {
    pub info: ModelInfo,
    pub image: Option<bool>,
}

impl ModelFacts {
    pub fn id(id: impl Into<String>) -> Self {
        Self {
            info: ModelInfo {
                image: None,
                aliases: None,
                id: id.into(),
                name: String::new(),
                description: None,
                context_window: None,
                credit_multiplier: None,
                efforts: None,
            },
            image: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub enum Discovery<'a> {
    #[default]
    Unknown,
    /// Static driver or account fallback, never an authorization decision.
    Fallback(&'a [ModelFacts]),
    /// A reliable list, possibly empty. Keep the last reliable evidence for
    /// the same login during refresh. Legacy empty Vec or timeout means Unknown.
    Known(&'a [ModelFacts]),
}

impl<'a> Discovery<'a> {
    fn known(self) -> Option<&'a [ModelFacts]> {
        match self {
            Self::Known(rows) => Some(rows),
            _ => None,
        }
    }
}

/// All explicit restrictions apply together, even to pinned IDs. Distinguish a
/// discovery list (may omit custom IDs) from a mandatory allowlist (e.g. ACP).
#[derive(Debug, Default)]
pub struct MergeInputs<'a> {
    pub config: &'a [ModelFacts],
    pub directory: &'a [ModelFacts],
    pub config_efforts: &'a [String],
    pub directory_efforts: &'a [String],
    /// Current vendor defaults, including a separately installed Codex effort overlay.
    /// Absent means use the built-in defaults.
    pub vendor_efforts: Option<&'a [String]>,
    pub fallback: &'a [ModelFacts],
    pub account: Discovery<'a>,
    pub cli: Discovery<'a>,
    /// Actual per-model windows reported by this login's driver, independent
    /// of list discovery. These reports do not grant access to a model.
    pub driver_windows: &'a [(String, u64)],
    /// Per-model hard limits applicable to this login, independent of enumeration.
    /// Here context_window is only a ceiling, never a reported window.
    /// A positive image limit does not establish that the model accepts images.
    pub driver: &'a [ModelFacts],
    pub transport_image: Option<bool>,
    /// E.g. too-old CLI, locked account, failed egress or policy check.
    pub blocked: Option<&'a str>,
    pub allowlists: &'a [&'a [String]],
    pub denied: &'a [(String, String)],
    /// Filtered real IDs from ModelChoice, after its mismatch fallback.
    pub visible: Option<&'a [String]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Config,
    Directory,
    Account,
    Cli,
    /// A driver constraint, including a ceiling that shortened a known window.
    Driver,
    /// An actual context window reported by the driver.
    DriverWindow,
    Overlay,
    Builtin,
    Vendor,
    Transport,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EffectiveModel {
    pub info: ModelInfo,
    pub image: Option<bool>,
    pub aliases: Vec<String>,
    pub id_source: Source,
    pub name_source: Option<Source>,
    /// In order of precedence, including intersected hard limits.
    pub effort_sources: Vec<Source>,
    pub context_source: Option<Source>,
    pub image_source: Option<Source>,
}

#[derive(Debug, Clone)]
pub struct EffectiveCatalog {
    pub scope: ModelScope,
    /// Source of the ordered list. Builtin includes the patched fallback.
    pub source: Source,
    /// Includes hidden and explicitly blocked local pins for settings.
    pub all_models: Vec<EffectiveModel>,
    pub blocked: BTreeMap<String, String>,
    /// A subsequently discovered real ID wins over a conflicting alias.
    pub disabled_aliases: Vec<String>,
    hidden: HashSet<String>,
    pub unavailable: Option<String>,
}

impl EffectiveCatalog {
    pub fn models(&self) -> impl Iterator<Item = &EffectiveModel> {
        self.all_models
            .iter()
            .filter(|m| !self.blocked.contains_key(&m.info.id) && !self.hidden.contains(&m.info.id))
    }

    pub fn pinned(&self) -> bool {
        matches!(self.source, Source::Config | Source::Directory)
    }
}

fn find<'a>(rows: &'a [ModelFacts], id: &str) -> Option<&'a ModelFacts> {
    rows.iter().find(|m| m.info.id == id)
}

fn nonempty<'a, T>(config: &'a [T], directory: &'a [T]) -> Option<(Source, &'a [T])> {
    if !config.is_empty() {
        Some((Source::Config, config))
    } else if !directory.is_empty() {
        Some((Source::Directory, directory))
    } else {
        None
    }
}

fn efforts(
    hard: &[(Source, &ModelFacts)],
    local: Option<(Source, &[String])>,
    patch: Option<&ModelPatch>,
    vendor: &[String],
) -> (Option<Vec<String>>, Vec<Source>) {
    let mut sources = Vec::new();
    let mut levels: Option<Vec<String>> = None;
    for (source, values) in hard
        .iter()
        .filter_map(|(src, m)| Some((*src, m.info.efforts.as_deref()?)))
        .chain(local)
    {
        sources.push(source);
        match &mut levels {
            Some(previous) => previous.retain(|effort| values.contains(effort)),
            None => levels = Some(values.to_vec()),
        }
    }
    if levels.is_none() {
        if let Some(values) = patch.and_then(|m| m.efforts.as_ref()) {
            sources.push(Source::Overlay);
            levels = Some(values.clone());
        } else if !vendor.is_empty() {
            sources.push(Source::Vendor);
            levels = Some(vendor.to_vec());
        }
    }
    (levels, sources)
}

fn effective(
    row: &ModelFacts,
    source: Source,
    fallback: Option<&ModelFacts>,
    patch: Option<&ModelPatch>,
    inputs: &MergeInputs<'_>,
    vendor: &[String],
) -> EffectiveModel {
    let id = &row.info.id;
    let pinned = matches!(source, Source::Config | Source::Directory);
    let account = inputs.account.known().and_then(|rows| find(rows, id));
    let cli = inputs.cli.known().and_then(|rows| find(rows, id));
    let driver = find(inputs.driver, id);
    let hard: Vec<_> = [
        (Source::Account, account),
        (Source::Cli, cli),
        (Source::Driver, driver),
        (source, pinned.then_some(row)),
    ]
    .into_iter()
    .filter_map(|(src, facts)| Some((src, facts?)))
    .collect();
    let facts = || hard.iter().filter(|(src, _)| *src != Source::Driver);

    let mut info = row.info.clone();
    let mut name_source = None;
    if pinned {
        name_source = (!info.name.is_empty()).then_some(source);
    } else {
        let name = facts()
            .find_map(|(src, m)| (!m.info.name.trim().is_empty()).then_some((*src, &m.info.name)))
            .or_else(|| Some((Source::Overlay, patch?.name.as_ref()?)))
            .or_else(|| Some((Source::Builtin, &fallback?.info.name)));
        if let Some((src, name)) = name.filter(|(_, name)| !name.trim().is_empty()) {
            info.name.clone_from(name);
            name_source = Some(src);
        }
    }
    if info.description.is_none() {
        info.description = hard
            .iter()
            .find_map(|(_, m)| m.info.description.clone())
            .or_else(|| fallback?.info.description.clone());
    }
    let (levels, effort_sources) = efforts(
        &hard,
        nonempty(inputs.config_efforts, inputs.directory_efforts),
        patch,
        vendor,
    );
    info.efforts = levels;

    let mut context = facts()
        .find_map(|(src, m)| Some((*src, m.info.context_window.filter(|n| *n > 0)?)))
        .or_else(|| {
            inputs
                .driver_windows
                .iter()
                .find(|(model, window)| model == id && *window > 0)
                .map(|(_, window)| (Source::DriverWindow, *window))
        })
        .or_else(|| Some((Source::Overlay, patch?.context_window?)))
        .or_else(|| {
            Some((
                Source::Builtin,
                fallback?.info.context_window.filter(|n| *n > 0)?,
            ))
        });
    if let Some(limit) = driver
        .and_then(|m| m.info.context_window)
        .filter(|n| *n > 0)
        && context.is_some_and(|(_, n)| limit < n)
    {
        context = Some((Source::Driver, limit));
    }
    info.context_window = context.map(|(_, n)| n);

    let model_image = facts()
        .find_map(|(src, m)| Some((*src, m.image?)))
        .or_else(|| Some((Source::Overlay, patch?.image?)))
        .or_else(|| Some((Source::Builtin, fallback?.image?)));
    let image = match (model_image, inputs.transport_image) {
        _ if pinned && row.image == Some(false) => Some((source, false)),
        _ if driver.is_some_and(|m| m.image == Some(false)) => Some((Source::Driver, false)),
        (_, Some(false)) => Some((Source::Transport, false)),
        (Some((src, false)), _) => Some((src, false)),
        (value, Some(true)) => value,
        (_, None) => None,
    };
    EffectiveModel {
        info,
        id_source: source,
        name_source,
        effort_sources,
        context_source: context.map(|(src, _)| src),
        image: image.map(|(_, value)| value),
        image_source: image.map(|(src, _)| src),
        aliases: Vec::new(),
    }
}

fn block_reason<'a>(inputs: &'a MergeInputs<'_>, id: &str, pinned: bool) -> Option<&'a str> {
    if let Some(reason) = inputs.blocked {
        return Some(reason);
    }
    if let Some((_, reason)) = inputs.denied.iter().find(|(key, _)| key == id) {
        return Some(reason);
    }
    if inputs
        .allowlists
        .iter()
        .any(|list| !list.iter().any(|allowed| allowed == id))
    {
        return Some("outside the allowed models");
    }
    // A reliable empty result is an explicit denial. Merely failing to enumerate
    // a custom pin in an otherwise populated list is not.
    if inputs.account.known().is_some_and(|rows| rows.is_empty()) {
        return Some("no models available for this account");
    }
    if let Some(cli) = inputs.cli.known()
        && (cli.is_empty() || (!pinned && find(cli, id).is_none()))
    {
        return Some("unavailable in CLI");
    }
    None
}

/// Merge an immutable publication with evidence for exactly one login and driver.
/// No package means the caller can keep its legacy direct-ID/default request path.
pub fn merge_models(
    snapshot: Option<&VerifiedData>,
    scope: ModelScope,
    inputs: &MergeInputs<'_>,
) -> Result<EffectiveCatalog> {
    let builtin = builtin::config(&scope.plugin);
    if let Some(data) = snapshot {
        ensure!(
            data.entry().name() == scope.plugin,
            "model overlay belongs to another plugin"
        );
        data.check_local_ids(
            inputs
                .config
                .iter()
                .chain(inputs.directory)
                .map(|m| m.info.id.as_str()),
        )?;
    }
    let patches = snapshot.map_or(&[][..], VerifiedData::models);
    let removed = snapshot.map_or(&[][..], VerifiedData::remove);
    let vendor = inputs
        .vendor_efforts
        .unwrap_or_else(|| builtin.map_or(&[], |c| c.efforts.as_slice()));
    let mut static_rows = inputs.fallback.to_vec();
    for discovery in [inputs.account, inputs.cli] {
        if let Discovery::Fallback(rows) = discovery {
            static_rows.extend_from_slice(rows);
        }
    }
    // Extra static detail can fill in built-in rows without reordering them.
    let mut fallback = Vec::new();
    if let Some(config) = builtin {
        for id in &config.models {
            fallback.push(
                find(&static_rows, id)
                    .cloned()
                    .unwrap_or_else(|| ModelFacts::id(id)),
            );
        }
    }
    fallback.extend(static_rows);
    let static_len = fallback.len();
    fallback.extend(patches.iter().map(|m| ModelFacts::id(&m.id)));

    let pins = nonempty(inputs.config, inputs.directory);
    let (source, rows) = pins
        .or_else(|| Some((Source::Account, inputs.account.known()?)))
        .or_else(|| Some((Source::Cli, inputs.cli.known()?)))
        .unwrap_or((Source::Builtin, &fallback));

    let mut catalog = EffectiveCatalog {
        scope,
        source,
        all_models: Vec::new(),
        blocked: BTreeMap::new(),
        disabled_aliases: Vec::new(),
        hidden: HashSet::new(),
        unavailable: inputs.blocked.map(str::to_owned),
    };
    if pins.is_none() {
        for id in removed {
            catalog
                .blocked
                .insert(id.clone(), "removed by model overlay".into());
        }
    }
    let mut seen = HashSet::new();
    for (index, row) in rows.iter().enumerate() {
        let id = &row.info.id;
        if !seen.insert(id) || catalog.blocked.contains_key(id) {
            continue;
        }
        if let Some(reason) = block_reason(inputs, id, pins.is_some()) {
            catalog.blocked.insert(id.clone(), reason.into());
            if pins.is_none() {
                continue;
            }
        }
        if inputs.visible.is_some_and(|visible| !visible.contains(id)) {
            catalog.hidden.insert(id.clone());
        }
        let patch = patches.iter().find(|m| m.id == *id);
        let id_source = if source == Source::Builtin && index >= static_len {
            Source::Overlay
        } else {
            source
        };
        catalog.all_models.push(effective(
            row,
            id_source,
            find(&fallback[..static_len], id),
            patch,
            inputs,
            vendor,
        ));
    }
    // A dynamic collision disables the alias even if the real ID is currently
    // hidden, denied or absent from the other authority's list.
    let real_ids: HashSet<_> = [
        inputs.account.known(),
        inputs.cli.known(),
        Some(inputs.driver),
    ]
    .into_iter()
    .flatten()
    .flatten()
    .map(|m| &m.info.id)
    .chain(inputs.driver_windows.iter().map(|(id, _)| id))
    .chain(inputs.denied.iter().map(|(id, _)| id))
    .chain(inputs.allowlists.iter().flat_map(|ids| ids.iter()))
    .collect();
    for patch in patches {
        let target = catalog
            .all_models
            .iter_mut()
            .find(|m| m.info.id == patch.id);
        let mut available = target.filter(|_| {
            !catalog.hidden.contains(&patch.id) && !catalog.blocked.contains_key(&patch.id)
        });
        for alias in &patch.aliases {
            ensure!(
                find(&fallback[..static_len], alias).is_none(),
                "model alias conflicts with static ID {alias:?}"
            );
            if real_ids.contains(alias) {
                catalog.disabled_aliases.push(alias.clone());
            } else if let Some(target) = available.as_mut() {
                target.aliases.push(alias.clone());
            }
        }
    }
    Ok(catalog)
}

#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedChoice {
    pub scope: ModelScope,
    /// Always the real ID, including for a new explicit alias request.
    pub model: EffectiveModel,
    /// Empty means explicitly clear the override.
    pub effort: Option<String>,
}

/// Resolve an explicit, non-default new selection. The caller retains protocol
/// handling for None/empty/default and must not retry failures as a default.
/// Effort validation follows the same rules as [`resolve_saved_model`].
pub fn resolve_model(
    catalog: &EffectiveCatalog,
    requested: &str,
    effort: Option<&str>,
) -> Result<ResolvedChoice> {
    let id = catalog
        .models()
        .find(|m| m.aliases.iter().any(|a| a == requested))
        .map_or(requested, |m| &m.info.id);
    resolve_saved_model(catalog, id, effort)
}

/// A saved real ID never follows an alias introduced in a later revision.
/// A known effort list is binding, including an empty list. With no report
/// (`None`), preserve the explicit request without claiming support. The runtime
/// must apply any further login and session constraints and defer protocol
/// validation to the selected driver/CLI.
pub fn resolve_saved_model(
    catalog: &EffectiveCatalog,
    id: &str,
    effort: Option<&str>,
) -> Result<ResolvedChoice> {
    ensure!(!id.is_empty(), "expected a model ID");
    if let Some(reason) = catalog
        .unavailable
        .as_ref()
        .or_else(|| catalog.blocked.get(id))
    {
        bail!("model {id:?} blocked: {reason}");
    }
    ensure!(!catalog.hidden.contains(id), "model {id:?} is hidden");
    let model = catalog.models().find(|m| m.info.id == id).ok_or_else(|| {
        anyhow::anyhow!("model {id:?} unavailable in this scope, select another model")
    })?;
    if let Some(level) = effort.filter(|value| !value.is_empty())
        && let Some(levels) = &model.info.efforts
    {
        ensure!(
            levels.iter().any(|v| v == level),
            "unsupported effort for model {id:?}"
        );
    }
    Ok(ResolvedChoice {
        scope: catalog.scope.clone(),
        model: model.clone(),
        effort: effort.map(str::to_owned),
    })
}
