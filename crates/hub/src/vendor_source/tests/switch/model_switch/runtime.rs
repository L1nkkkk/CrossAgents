mod live_models;
mod regressions;
use super::*;
use crossagents_core::{Agent, AgentKey, ModelInfo};
use crossagents_plugins::PluginConfig;

async fn hub_for(fixture: &Fixture, pins: Vec<String>) -> crate::RunningHub {
    let mut config = fixture.config();
    config.codex_usage_url = Some(fixture.source.url.clone());
    config.plugins.get_mut("codex").unwrap().models = pins;
    crate::start_with_sources(config, fixture.sources())
        .await
        .unwrap()
}

async fn login(fixture: &Fixture, hub: &crate::RunningHub, id: &str, rows: Value) {
    let home = fixture.home.path().join(id);
    fs::create_dir(&home).unwrap();
    fs::write(
        home.join("auth.json"),
        r#"{"OPENAI_API_KEY":"temporary-test-key"}"#,
    )
    .unwrap();
    fs::write(
        home.join("models_cache.json"),
        json!({"models":rows}).to_string(),
    )
    .unwrap();
    let resp = post(
        hub,
        "/v1/accounts",
        json!({"id":id,"provider":"codex","home":home}),
    )
    .await;
    assert_eq!(
        resp.status(),
        StatusCode::CREATED,
        "{}",
        resp.text().await.unwrap()
    );
}

async fn create(
    hub: &crate::RunningHub,
    account: &str,
    model: &str,
    effort: &str,
) -> reqwest::Response {
    post(
        hub,
        "/v1/agents",
        json!({
            "plugin":"codex", "model":model, "role":"worker", "cwd":"",
            "config":{"account":account,"effort":effort}
        }),
    )
    .await
}

#[tokio::test]
async fn scoped_choices_follow_the_publication_and_saved_ids_never_follow_aliases() {
    let fixture = Fixture::start().await;
    let hub = hub_for(&fixture, vec![]).await;
    login(&fixture, &hub, "first", json!([
        {"slug":"demo-a","visibility":"list","supported_reasoning_levels":[],"context_window":32000,"input_modalities":["text"]},
        {"slug":"demo-b","visibility":"list"}
    ])).await;
    login(
        &fixture,
        &hub,
        "second",
        json!([
            {"slug":"demo-a","visibility":"list"}, {"slug":"demo-b","visibility":"list"}
        ]),
    )
    .await;
    login(
        &fixture,
        &hub,
        "third",
        json!([{"slug":"demo-old","visibility":"list"}]),
    )
    .await;
    let legacy: Agent = create(&hub, "second", "demo-fast", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let a = update(&fixture, &hub, "1.0.0", A).await;
    let quota: crossagents_api_types::QuotaResponse = get_json(&hub, "/v1/quota").await;
    let account = |id: &str| quota.accounts.iter().find(|q| q.account.id == id).unwrap();
    let first = account("first");
    assert_eq!(first.model_revision, row(&a).status.revision);
    assert_eq!(first.models_known, Some(true));
    assert_eq!(first.models[0].efforts, Some(vec![]));
    assert_eq!(first.models[0].context_window, Some(32000));
    assert_eq!(first.models[0].image, Some(false));
    let second: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/second/models").await;
    assert_eq!(second, account("second").models);
    assert_eq!(second[0].efforts.as_ref().unwrap(), &["low", "high"]);
    assert_eq!(second[0].name, "Demo A");
    assert_eq!(second[0].aliases.as_ref().unwrap(), &["demo-fast"]);
    assert_eq!(second[0].context_window, Some(64000));
    assert_eq!(second[0].image, Some(true));
    let plugins: ListPluginsResponse = get_json(&hub, "/v1/plugins").await;
    // Listing a plugin can start a lazy version check without probe_cli.
    // All default commands here must resolve inside this fixture.
    for row in &plugins.plugins {
        if let Some(path) = row.cli.as_ref().and_then(|cli| cli.path.as_deref()) {
            assert!(
                std::path::Path::new(path).starts_with(fixture.home.path()),
                "{}: {path}",
                row.name
            );
        }
    }
    let plugin = plugins.plugins.iter().find(|p| p.name == "codex").unwrap();
    assert_eq!(plugin.model_revision, first.model_revision);
    let merged = plugin
        .model_details
        .as_ref()
        .unwrap()
        .iter()
        .find(|m| m.id == "demo-a")
        .unwrap();
    assert_eq!(
        (merged.image, merged.context_window, &merged.efforts),
        (None, None, &None)
    );
    assert!(!plugin.efforts_by_model.contains_key("demo-a"));
    assert!(!plugin.models_pinned);
    assert!(
        plugins
            .plugins
            .iter()
            .any(|p| p.name == "qoder-cn" && p.model_details.is_none())
    );
    let mut remote = legacy.clone();
    remote.node = Some("other-node".into());
    hub.runtime.select_new_model(&mut remote).await.unwrap();
    assert_eq!(
        remote.model, legacy.model,
        "a remote login never gets local aliases"
    );
    assert!(hub.runtime.validate_template(legacy.id).await.is_err());
    let bad = hub
        .runtime
        .start(&AgentKey::Id(legacy.id))
        .await
        .unwrap_err();
    assert!(bad.to_string().contains("重新选择"), "{bad}");
    for (id, model, effort) in [
        ("first", "demo-fast", "high"),
        ("third", "demo-fast", ""),
        ("second", "Demo A", ""),
        ("second", "DEMO-FAST", ""),
        ("absent", "demo-fast", ""),
    ] {
        assert!(
            !create(&hub, id, model, effort).await.status().is_success(),
            "{id}/{model}"
        );
    }
    let default = create(&hub, "second", "auto", "")
        .await
        .error_for_status()
        .unwrap();
    assert_eq!(
        default.json::<Agent>().await.unwrap().model.as_deref(),
        Some("auto")
    );
    post(
        &hub,
        "/v1/plugins/codex/models",
        json!({"disable":["demo-a"]}),
    )
    .await
    .error_for_status()
    .unwrap();
    assert!(
        !create(&hub, "second", "demo-fast", "high")
            .await
            .status()
            .is_success()
    );
    post(&hub, "/v1/plugins/codex/models", json!({"reset":true}))
        .await
        .error_for_status()
        .unwrap();
    let created: Agent = create(&hub, "second", "demo-fast", "high")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(created.model.as_deref(), Some("demo-a"));
    let key = AgentKey::Id(created.id);
    // A successful sync must refresh account evidence even if it only has a
    // candidate. The signed B payload must never activate during this read.
    let path = fixture.home.path().join("first/models_cache.json");
    fs::write(&path, json!({"models":[
        {"slug":"demo-a","visibility":"list","input_modalities":["image"],"context_window":42000},
        {"slug":"demo-fast","visibility":"list"}
    ]}).to_string()).unwrap();
    offer(&fixture.feed, index("2.0.0", B), B);
    let sync = synced(&hub).await;
    assert_eq!(row(&sync).status.current, version("1.0.0"));
    let first: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/first/models").await;
    assert_eq!(
        (first[0].context_window, first[0].image),
        (Some(42000), Some(true))
    );
    assert!(first[0].aliases.is_none());
    assert!(
        row(&get_json(&hub, LIST).await)
            .notice
            .as_deref()
            .unwrap()
            .contains("demo-fast")
    );
    let real = create(&hub, "first", "demo-fast", "")
        .await
        .error_for_status()
        .unwrap();
    assert_eq!(
        real.json::<Agent>().await.unwrap().model.as_deref(),
        Some("demo-fast")
    );
    let b = update(&fixture, &hub, "2.0.0", B).await;
    let empty: crossagents_api_types::QuotaResponse = get_json(&hub, "/v1/quota").await;
    let third = empty
        .accounts
        .iter()
        .find(|q| q.account.id == "third")
        .unwrap();
    assert!(third.models.is_empty());
    assert_eq!(third.models_known, Some(true));
    assert!(
        hub.runtime
            .start(&key)
            .await
            .unwrap_err()
            .to_string()
            .contains("重新选择")
    );
    for effort in [None, Some("high".into())] {
        assert!(
            hub.runtime
                .set_model(&key, Some("demo-fast".into()), effort)
                .await
                .is_err()
        );
    }
    let saved = hub.bus.store().get_agent(&key).await.unwrap();
    assert_eq!(saved.model, created.model);
    assert_eq!(saved.config["effort"], "high");
    let selected = hub
        .runtime
        .set_model(&key, Some("demo-fast".into()), Some(String::new()))
        .await
        .unwrap();
    assert_eq!(selected.model.as_deref(), Some("demo-b"));
    assert!(selected.config.get("effort").is_none());
    outcome(revert(&hub, row(&b).status.revision.as_deref().unwrap()).await).await;
    let again = hub
        .runtime
        .set_model(&key, Some("demo-fast".into()), Some("low".into()))
        .await
        .unwrap();
    assert_eq!(again.model, created.model);
    let new: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/second/models").await;
    assert_eq!(new, second);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn pinned_ids_survive_removal_but_real_failures_still_block_selection() {
    let fixture = Fixture::start().await;
    let hub = hub_for(&fixture, vec!["custom".into(), "demo-a".into()]).await;
    login(
        &fixture,
        &hub,
        "fixed",
        json!([{"slug":"demo-b","visibility":"list"}]),
    )
    .await;
    update(&fixture, &hub, "2.0.0", B).await;
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/fixed/models").await;
    assert_eq!(
        rows.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["custom", "demo-a"]
    );
    assert!(
        create(&hub, "fixed", "custom", "")
            .await
            .status()
            .is_success()
    );
    assert!(
        !create(&hub, "fixed", "demo-fast", "")
            .await
            .status()
            .is_success()
    );
    hub.bus
        .store()
        .record_unavailable_model("codex", "fixed", "demo-a", "unsupported model")
        .await
        .unwrap();
    assert!(
        !create(&hub, "fixed", "demo-a", "")
            .await
            .status()
            .is_success()
    );
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/fixed/models").await;
    assert_eq!(rows.len(), 1);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn approved_account_and_rpc_adapters_receive_only_real_ids_across_switches() {
    let fixture = Fixture::start().await;
    let dir = fixture.home.path().join("plugins/codex");
    let log = fixture.home.path().join("requests.log");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("adapter.mjs"), include_str!("adapter.mjs")).unwrap();
    fs::write(
        dir.join("plugin.toml"),
        format!(
            r#"
name = "codex"
protocol = "driver-rpc"
command = ["node", "adapter.mjs", '{}']
account_adapter = ["node", "adapter.mjs", "account"]
"#,
            log.display()
        ),
    )
    .unwrap();
    let mut config = fixture.config();
    config
        .egress_by_provider
        .insert("codex".into(), crossagents_core::EgressPolicy::AllowDirect);
    let hub = crate::start_with_sources(config, fixture.sources())
        .await
        .unwrap();
    let plugins: ListPluginsResponse = get_json(&hub, "/v1/plugins").await;
    let pending = plugins.plugins.iter().find(|p| p.name == "codex").unwrap();
    let fingerprint = pending
        .trust
        .as_ref()
        .unwrap()
        .pending_fingerprint
        .as_ref()
        .unwrap();
    post(
        &hub,
        "/v1/plugins/codex/approve",
        json!({"fingerprint":fingerprint}),
    )
    .await
    .error_for_status()
    .unwrap();
    let driver = hub.runtime.plugins().get("codex").unwrap();
    driver.probe_cli().await;
    assert!(driver.kind().is_driver_rpc());
    for id in ["empty", "adapter"] {
        let home = fixture.home.path().join(id);
        fs::create_dir(&home).unwrap();
        post(
            &hub,
            "/v1/accounts",
            json!({"id":id,"provider":"codex","home":home}),
        )
        .await
        .error_for_status()
        .unwrap();
    }
    let old: Agent = create(&hub, "empty", "auto", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    update(&fixture, &hub, "1.0.0", A).await;
    let _: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/empty/models").await;
    let home = fixture.home.path().join("empty");
    fs::write(home.join("offline"), "").unwrap();
    hub.bus
        .publish(crossagents_core::EventKind::AccountLoginFinished {
            id: "empty".into(),
            ok: false,
            message: None,
        })
        .await
        .unwrap();
    synced(&hub).await;
    post(&hub, "/v1/plugins/codex/models", json!({"reset":true}))
        .await
        .error_for_status()
        .unwrap();
    let _: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/empty/models").await;
    assert!(
        hub.runtime
            .set_model(&AgentKey::Id(old.id), Some("demo-fast".into()), None)
            .await
            .is_err()
    );
    let quota: crossagents_api_types::QuotaResponse = get_json(&hub, "/v1/quota").await;
    let empty = quota
        .accounts
        .iter()
        .find(|q| q.account.id == "empty")
        .unwrap();
    assert!(empty.models.is_empty());
    assert_eq!(empty.models_known, Some(true));
    assert!(
        !create(&hub, "empty", "demo-fast", "")
            .await
            .status()
            .is_success()
    );
    // Rebuilding the registry without changing the adapter is also just
    // a refresh. The login must still not inherit the RPC registration.
    post(&hub, "/v1/plugins/refresh?plugin=codex", json!({}))
        .await
        .error_for_status()
        .unwrap();
    let _: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/empty/models").await;
    assert!(
        !create(&hub, "empty", "demo-fast", "")
            .await
            .status()
            .is_success()
    );
    fs::remove_file(home.join("offline")).unwrap();
    fs::write(home.join("new-login"), "").unwrap();
    hub.bus
        .publish(crossagents_core::EventKind::AccountLoginFinished {
            id: "empty".into(),
            ok: true,
            message: None,
        })
        .await
        .unwrap();
    let refreshed: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/empty/models").await;
    assert!(refreshed.iter().any(|m| m.id == "demo-a"));
    assert!(
        !create(&hub, "adapter", "demo-fast", "low")
            .await
            .status()
            .is_success()
    );
    assert!(
        !create(&hub, "adapter", "untrusted", "")
            .await
            .status()
            .is_success()
    );
    let created: Agent = create(&hub, "adapter", "demo-fast", "high")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = AgentKey::Id(created.id);
    hub.runtime.start(&key).await.unwrap();
    let revision = hub.runtime.model_revision(&created);
    let b = update(&fixture, &hub, "2.0.0", B).await;
    // Even an ID valid on both sides may not cross the visibility check
    // with the old publication revision or send an RPC.
    let stale = crate::runtime::ModelChange::Resolved {
        id: "demo-b".into(),
        revision,
    };
    let err = hub
        .runtime
        .set_model_checked(&key, stale, Some("medium".into()))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("目录已变化"), "{err}");
    assert_eq!(
        hub.bus.store().get_agent(&key).await.unwrap().model,
        created.model
    );
    assert_eq!(fs::read_to_string(&log).unwrap().lines().count(), 1);
    hub.runtime
        .set_model(&key, Some("demo-fast".into()), Some("medium".into()))
        .await
        .unwrap();
    outcome(revert(&hub, row(&b).status.revision.as_deref().unwrap()).await).await;
    hub.runtime
        .set_model(&key, Some("demo-fast".into()), Some("high".into()))
        .await
        .unwrap();
    let captured = fs::read_to_string(&log).unwrap();
    let pid = captured.split_whitespace().next().unwrap();
    assert_eq!(
        captured,
        format!("{pid} open demo-a\n{pid} set_model demo-b\n{pid} set_model demo-a\n")
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}
