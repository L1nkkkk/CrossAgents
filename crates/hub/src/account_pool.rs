//! Cross-node account pool grouping: automatically recognizes identical vendor logins via
//! non-reversible node-computed fingerprints (`AccountStatus::identity`) and persists
//! user-driven merges / splits (`Store::list_account_pool_links`).

use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::Utc;
use crossagents_api_types::{AccountInstanceRef, AccountPoolGroupSource, AccountQuota};
use crossagents_core::{AccountPoolLink, CoreError, Store};

const LOCAL_NODE: &str = "local";

/// Normalizes an optional node identifier to `"local"` (centre hub) or the trimmed remote id.
pub fn normalize_node_key(node: Option<&str>) -> String {
    match node.map(str::trim) {
        None | Some("") => LOCAL_NODE.to_owned(),
        Some(n) if n.eq_ignore_ascii_case(LOCAL_NODE) => LOCAL_NODE.to_owned(),
        Some(n) => n.to_owned(),
    }
}

fn auto_group_key(provider: &str, identity: &str) -> String {
    format!("auto:{provider}:{identity}")
}

fn solo_group_key(node: &str, account_id: &str) -> String {
    format!("solo:{node}:{account_id}")
}

fn instance_identity(q: &AccountQuota) -> Option<&str> {
    q.status
        .identity
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Annotates `accounts` in place with `pool_group` and `pool_group_source` for every group
/// that contains two or more instances of the same provider.
///
/// Standalone instances (size 1) keep `pool_group = None` and `pool_group_source = None`.
pub fn apply_pool_groups(accounts: &mut [AccountQuota], links: &[AccountPoolLink]) {
    let link_map: HashMap<(String, String), &AccountPoolLink> = links
        .iter()
        .map(|l| {
            (
                (normalize_node_key(Some(&l.node)), l.account_id.clone()),
                l,
            )
        })
        .collect();

    let mut assigned: Vec<Option<(String, String, bool)>> = Vec::with_capacity(accounts.len());
    let mut group_stats: HashMap<(String, String), (usize, bool)> = HashMap::new();

    for q in accounts.iter() {
        let node = normalize_node_key(q.node.as_deref());
        let key = (node, q.account.id.clone());
        let resolved = if let Some(link) = link_map.get(&key)
            && link.provider == q.account.provider
        {
            if link.group_key.starts_with("solo:") {
                None
            } else {
                Some((q.account.provider.clone(), link.group_key.clone(), true))
            }
        } else if let Some(identity) = instance_identity(q) {
            Some((
                q.account.provider.clone(),
                auto_group_key(&q.account.provider, identity),
                false,
            ))
        } else {
            None
        };

        if let Some((ref provider, ref group_key, is_manual)) = resolved {
            let entry = group_stats
                .entry((provider.clone(), group_key.clone()))
                .or_insert((0, false));
            entry.0 += 1;
            entry.1 |= is_manual;
        }
        assigned.push(resolved);
    }

    for (q, resolved) in accounts.iter_mut().zip(assigned) {
        if let Some((provider, group_key, _)) = resolved
            && let Some(&(count, any_manual)) = group_stats.get(&(provider, group_key.clone()))
            && count >= 2
        {
            q.pool_group = Some(group_key);
            q.pool_group_source = Some(if any_manual {
                AccountPoolGroupSource::Manual
            } else {
                AccountPoolGroupSource::Auto
            });
        } else {
            q.pool_group = None;
            q.pool_group_source = None;
        }
    }
}

/// Links two or more same-provider node account instances into one logical account pool group.
/// If any requested member already belongs to an existing group, all members of those groups
/// are merged together cleanly.
pub async fn merge_members(
    store: &dyn Store,
    all_accounts: &[AccountQuota],
    requested: &[AccountInstanceRef],
) -> Result<String, CoreError> {
    let mut accounts_by_key: HashMap<(String, String), &AccountQuota> = HashMap::new();
    for q in all_accounts {
        accounts_by_key.insert(
            (normalize_node_key(q.node.as_deref()), q.account.id.clone()),
            q,
        );
    }

    let mut seed_keys: BTreeSet<(String, String)> = BTreeSet::new();
    for m in requested {
        let account_id = m.account_id.trim();
        if account_id.is_empty() {
            return Err(CoreError::InvalidName("account_id cannot be empty".into()));
        }
        let key = (normalize_node_key(m.node.as_deref()), account_id.to_owned());
        if !accounts_by_key.contains_key(&key) {
            return Err(CoreError::NotFound {
                kind: "account",
                id: format!("{}:{}", key.0, key.1),
            });
        }
        seed_keys.insert(key);
    }
    if seed_keys.len() < 2 {
        return Err(CoreError::Conflict(
            "至少选择两个不同的节点账号实例才能合并".into(),
        ));
    }

    let provider = {
        let mut providers = seed_keys
            .iter()
            .map(|k| accounts_by_key[k].account.provider.as_str());
        let first = providers.next().unwrap();
        if providers.any(|p| p != first) {
            return Err(CoreError::Conflict(
                "不同服务商的账号不能合并为同一个账号".into(),
            ));
        }
        first.to_owned()
    };

    let existing_links = store.list_account_pool_links().await?;
    let mut annotated = all_accounts.to_vec();
    apply_pool_groups(&mut annotated, &existing_links);

    // Expand seeds to include any other instances already grouped with any seed member.
    let mut existing_groups: BTreeSet<String> = BTreeSet::new();
    for q in &annotated {
        let key = (normalize_node_key(q.node.as_deref()), q.account.id.clone());
        if seed_keys.contains(&key)
            && let Some(group) = &q.pool_group
        {
            existing_groups.insert(group.clone());
        }
    }

    let mut combined: BTreeMap<(String, String), &AccountQuota> = BTreeMap::new();
    for q in &annotated {
        let key = (normalize_node_key(q.node.as_deref()), q.account.id.clone());
        let in_existing_group = q.account.provider == provider
            && q.pool_group
                .as_ref()
                .is_some_and(|g| existing_groups.contains(g));
        if seed_keys.contains(&key) || in_existing_group {
            combined.insert(key.clone(), accounts_by_key[&key]);
        }
    }

    let distinct_identities: BTreeSet<&str> = combined
        .values()
        .filter_map(|q| instance_identity(q))
        .collect();

    let now = Utc::now();
    if distinct_identities.len() == 1 {
        let identity = *distinct_identities.iter().next().unwrap();
        let target = auto_group_key(&provider, identity);
        for ((node, account_id), q) in &combined {
            if instance_identity(q) == Some(identity) {
                // This instance naturally resolves to `target`; clear any previous solo/manual override.
                store.delete_account_pool_link(node, account_id).await?;
            } else {
                store
                    .upsert_account_pool_link(&AccountPoolLink {
                        node: node.clone(),
                        account_id: account_id.clone(),
                        provider: provider.clone(),
                        group_key: target.clone(),
                        updated_at: now,
                    })
                    .await?;
            }
        }
        return Ok(target);
    }

    // Reuse an existing manual group id if present, otherwise mint a new one.
    let target = existing_groups
        .iter()
        .find(|g| g.starts_with("manual:"))
        .cloned()
        .unwrap_or_else(|| format!("manual:{}", uuid::Uuid::new_v4().simple()));

    for (node, account_id) in combined.keys() {
        store
            .upsert_account_pool_link(&AccountPoolLink {
                node: node.clone(),
                account_id: account_id.clone(),
                provider: provider.clone(),
                group_key: target.clone(),
                updated_at: now,
            })
            .await?;
    }

    Ok(target)
}

/// Detaches one node account instance from its current pool group so it stands alone.
pub async fn split_member(
    store: &dyn Store,
    all_accounts: &[AccountQuota],
    member: &AccountInstanceRef,
) -> Result<(), CoreError> {
    let target_node = normalize_node_key(member.node.as_deref());
    let target_id = member.account_id.trim().to_owned();
    if target_id.is_empty() {
        return Err(CoreError::InvalidName("account_id cannot be empty".into()));
    }
    let target_key = (target_node.clone(), target_id.clone());

    let Some(target) = all_accounts.iter().find(|q| {
        normalize_node_key(q.node.as_deref()) == target_node && q.account.id == target_id
    }) else {
        return Err(CoreError::NotFound {
            kind: "account",
            id: format!("{target_node}:{target_id}"),
        });
    };

    let provider = target.account.provider.clone();
    let target_identity = instance_identity(target).map(str::to_owned);
    let existing_links = store.list_account_pool_links().await?;

    let mut annotated = all_accounts.to_vec();
    apply_pool_groups(&mut annotated, &existing_links);
    let old_group = annotated
        .iter()
        .find(|q| normalize_node_key(q.node.as_deref()) == target_node && q.account.id == target_id)
        .and_then(|q| q.pool_group.clone());

    // Would removing our link cause this instance to immediately auto-merge with another instance?
    let would_auto_merge = if let Some(ref id) = target_identity {
        let auto_key = auto_group_key(&provider, id);
        let link_map: HashMap<(String, String), &AccountPoolLink> = existing_links
            .iter()
            .map(|l| {
                (
                    (normalize_node_key(Some(&l.node)), l.account_id.clone()),
                    l,
                )
            })
            .collect();
        all_accounts.iter().any(|other| {
            if other.account.provider != provider {
                return false;
            }
            let other_key = (
                normalize_node_key(other.node.as_deref()),
                other.account.id.clone(),
            );
            if other_key == target_key {
                return false;
            }
            if let Some(link) = link_map.get(&other_key)
                && link.provider == provider
            {
                link.group_key == auto_key
            } else {
                instance_identity(other) == Some(id.as_str())
            }
        })
    } else {
        false
    };

    if would_auto_merge {
        store
            .upsert_account_pool_link(&AccountPoolLink {
                node: target_node.clone(),
                account_id: target_id.clone(),
                provider: provider.clone(),
                group_key: solo_group_key(&target_node, &target_id),
                updated_at: Utc::now(),
            })
            .await?;
    } else {
        store
            .delete_account_pool_link(&target_node, &target_id)
            .await?;
    }

    // Clean up any singleton override left behind in the old group.
    if let Some(old_group_key) = old_group {
        let updated_links = store.list_account_pool_links().await?;
        let mut after = all_accounts.to_vec();
        apply_pool_groups(&mut after, &updated_links);
        let still_grouped = after
            .iter()
            .any(|q| q.account.provider == provider && q.pool_group.as_deref() == Some(&old_group_key));
        if !still_grouped {
            for link in &updated_links {
                if link.provider == provider && link.group_key == old_group_key {
                    store
                        .delete_account_pool_link(&link.node, &link.account_id)
                        .await?;
                }
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crossagents_core::{Account, AccountStatus};
    use crossagents_store_sqlite::SqliteStore;

    use super::*;

    fn quota_item(
        node: Option<&str>,
        id: &str,
        provider: &str,
        identity: Option<&str>,
    ) -> AccountQuota {
        AccountQuota {
            account: Account {
                codebuddy_site: None,
                egress: None,
                proxy: None,
                id: id.into(),
                provider: provider.into(),
                label: id.into(),
                home: PathBuf::from(format!("/tmp/{id}")),
                created_at: Utc::now(),
            },
            status: AccountStatus {
                logged_in: true,
                identity: identity.map(str::to_owned),
                ..Default::default()
            },
            models: Vec::new(),
            agents: Vec::new(),
            egress: None,
            at_risk: None,
            egress_block: None,
            node: node.map(str::to_owned),
            node_name: node.map(str::to_owned),
            node_online: Some(true),
            observed_at: Some(Utc::now()),
            model_revision: None,
            models_known: None,
            pool_group: None,
            pool_group_source: None,
        }
    }

    #[test]
    fn auto_groups_same_identity_across_nodes_and_keeps_distinct_ones_separate() {
        let mut accounts = vec![
            quota_item(Some("local"), "codex", "codex", Some("v1:aaa")),
            quota_item(Some("mac"), "codex", "codex", Some("v1:aaa")),
            quota_item(Some("mac"), "codex-work", "codex", Some("v1:bbb")),
            quota_item(Some("local"), "claude", "claude", Some("v1:aaa")),
        ];
        apply_pool_groups(&mut accounts, &[]);
        assert_eq!(accounts[0].pool_group.as_deref(), Some("auto:codex:v1:aaa"));
        assert_eq!(
            accounts[0].pool_group_source,
            Some(AccountPoolGroupSource::Auto)
        );
        assert_eq!(accounts[1].pool_group, accounts[0].pool_group);
        assert_eq!(accounts[2].pool_group, None);
        assert_eq!(accounts[3].pool_group, None);
    }

    #[tokio::test]
    async fn manual_merge_and_split_round_trip_for_identityless_provider() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let mut accounts = vec![
            quota_item(Some("local"), "antigravity", "antigravity", None),
            quota_item(Some("mac"), "antigravity", "antigravity", None),
            quota_item(Some("linux"), "antigravity", "antigravity", None),
        ];

        // Merge local + mac.
        let group = merge_members(
            &store,
            &accounts,
            &[
                AccountInstanceRef {
                    node: None,
                    account_id: "antigravity".into(),
                },
                AccountInstanceRef {
                    node: Some("mac".into()),
                    account_id: "antigravity".into(),
                },
            ],
        )
        .await
        .unwrap();
        assert!(group.starts_with("manual:"));

        let links = store.list_account_pool_links().await.unwrap();
        apply_pool_groups(&mut accounts, &links);
        assert_eq!(accounts[0].pool_group.as_deref(), Some(group.as_str()));
        assert_eq!(accounts[1].pool_group.as_deref(), Some(group.as_str()));
        assert_eq!(
            accounts[0].pool_group_source,
            Some(AccountPoolGroupSource::Manual)
        );
        assert_eq!(accounts[2].pool_group, None);

        // Merge linux into the existing {local, mac} group via local.
        let group2 = merge_members(
            &store,
            &accounts,
            &[
                AccountInstanceRef {
                    node: Some("local".into()),
                    account_id: "antigravity".into(),
                },
                AccountInstanceRef {
                    node: Some("linux".into()),
                    account_id: "antigravity".into(),
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(group2, group);
        let links = store.list_account_pool_links().await.unwrap();
        apply_pool_groups(&mut accounts, &links);
        assert_eq!(accounts[2].pool_group.as_deref(), Some(group.as_str()));

        // Split mac out -> local + linux stay grouped.
        split_member(
            &store,
            &accounts,
            &AccountInstanceRef {
                node: Some("mac".into()),
                account_id: "antigravity".into(),
            },
        )
        .await
        .unwrap();
        let links = store.list_account_pool_links().await.unwrap();
        apply_pool_groups(&mut accounts, &links);
        assert_eq!(accounts[0].pool_group.as_deref(), Some(group.as_str()));
        assert_eq!(accounts[1].pool_group, None);
        assert_eq!(accounts[2].pool_group.as_deref(), Some(group.as_str()));

        // Split linux out -> singleton manual override is cleaned up completely.
        split_member(
            &store,
            &accounts,
            &AccountInstanceRef {
                node: Some("linux".into()),
                account_id: "antigravity".into(),
            },
        )
        .await
        .unwrap();
        assert!(store.list_account_pool_links().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn merge_legacy_node_into_auto_group_and_split_auto_group() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let mut accounts = vec![
            quota_item(Some("local"), "codex", "codex", Some("v1:same")),
            quota_item(Some("mac"), "codex", "codex", Some("v1:same")),
            // Legacy remote node without identity field yet.
            quota_item(Some("legacy"), "codex", "codex", None),
        ];

        let group = merge_members(
            &store,
            &accounts,
            &[
                AccountInstanceRef {
                    node: Some("local".into()),
                    account_id: "codex".into(),
                },
                AccountInstanceRef {
                    node: Some("legacy".into()),
                    account_id: "codex".into(),
                },
            ],
        )
        .await
        .unwrap();
        assert_eq!(group, "auto:codex:v1:same");

        let links = store.list_account_pool_links().await.unwrap();
        // Only the legacy node needed a link; future nodes with `v1:same` join automatically.
        assert_eq!(links.len(), 1);
        assert_eq!(links[0].node, "legacy");

        apply_pool_groups(&mut accounts, &links);
        assert_eq!(accounts[0].pool_group.as_deref(), Some("auto:codex:v1:same"));
        assert_eq!(accounts[1].pool_group.as_deref(), Some("auto:codex:v1:same"));
        assert_eq!(accounts[2].pool_group.as_deref(), Some("auto:codex:v1:same"));
        assert_eq!(
            accounts[0].pool_group_source,
            Some(AccountPoolGroupSource::Manual)
        );

        // Split mac out of the auto group -> solo override keeps it independent.
        split_member(
            &store,
            &accounts,
            &AccountInstanceRef {
                node: Some("mac".into()),
                account_id: "codex".into(),
            },
        )
        .await
        .unwrap();
        let links = store.list_account_pool_links().await.unwrap();
        apply_pool_groups(&mut accounts, &links);
        assert_eq!(accounts[0].pool_group.as_deref(), Some("auto:codex:v1:same"));
        assert_eq!(accounts[1].pool_group, None);
        assert_eq!(accounts[2].pool_group.as_deref(), Some("auto:codex:v1:same"));
    }

    #[tokio::test]
    async fn rejects_cross_provider_merge() {
        let store = SqliteStore::open_in_memory().await.unwrap();
        let accounts = vec![
            quota_item(Some("local"), "codex", "codex", None),
            quota_item(Some("mac"), "claude", "claude", None),
        ];
        let err = merge_members(
            &store,
            &accounts,
            &[
                AccountInstanceRef {
                    node: Some("local".into()),
                    account_id: "codex".into(),
                },
                AccountInstanceRef {
                    node: Some("mac".into()),
                    account_id: "claude".into(),
                },
            ],
        )
        .await
        .unwrap_err();
        assert!(matches!(err, CoreError::Conflict(_)));
    }
}
