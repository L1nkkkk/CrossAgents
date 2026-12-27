//! Exercise discovery through the HTTP API and the same checks used by saved reviewers.
use super::*;
mod binding;
mod cached;

#[tokio::test]
async fn external_login_is_checked_before_quota_and_unknown_does_not_undo_logout() {
    use crossagents_plugins::{AccountAdapterConfig, ExternalAccountProvider};
    let f = Fixture::start().await;
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    let script = f.home.path().join("adapter.mjs");
    fs::write(&script, include_str!("../../adapter.mjs")).unwrap();
    let adapter = |ops: Vec<String>| {
        let config = PluginConfig {
            account_adapter: Some(AccountAdapterConfig {
                command: vec![
                    "node".into(),
                    script.display().to_string(),
                    "account".into(),
                ],
                ops,
                ..Default::default()
            }),
            ..Default::default()
        };
        ExternalAccountProvider::from_plugin("codex", &config).unwrap()
    };
    let accounts = hub.runtime.test_model_catalog().0;
    let provider: Arc<dyn AccountProvider> = Arc::new(adapter(vec![]));
    accounts.set_external_providers([("codex".into(), provider.clone())].into_iter().collect());
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    let home = f.home.path().join("test");
    fs::create_dir(&home).unwrap();
    fs::write(home.join("out"), "").unwrap();
    let account = serde_json::from_value(json!({
        "id":"test","provider":"codex","label":"test","home":home,
        "created_at":chrono::Utc::now()
    }))
    .unwrap();
    // The adapter still lists demo-a without status support.
    let legacy = adapter(vec!["models".into()])
        .discover_models(&account)
        .await;
    assert_eq!(legacy.logged_in, None);
    assert!(legacy.known && legacy.models.iter().any(|m| m.id == "demo-a"));
    hub.bus.store().insert_account(&account).await.unwrap();
    let req = request(&f, "codex");
    // Delay the first status beyond the legacy listing budget. A pending
    // status must not become an implicit grant for the submitting client.
    fs::write(home.join("hold-status"), "").unwrap();
    {
        let first = denied(&hub, &req, None);
        tokio::pin!(first);
        tokio::select! {
            _ = &mut first => panic!("selection did not wait for status"),
            _ = async {
                while !home.join("status-started").exists() {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
            } => {}
        }
        tokio::time::pause();
        tokio::time::advance(std::time::Duration::from_secs(4)).await;
        tokio::time::resume();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut first)
                .await
                .is_err()
        );
        fs::remove_file(home.join("hold-status")).unwrap();
        first.await;
    }
    fs::remove_file(home.join("out")).unwrap();
    synced(&hub).await;
    ready(&hub, "codex").await;
    let saved: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    fs::write(home.join("out"), "").unwrap();
    synced(&hub).await;
    wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
    revoked(&hub, &req, Some(&saved), false).await;
    fs::remove_file(home.join("out")).unwrap();
    for flag in ["no-bit", "status-error"] {
        fs::write(home.join(flag), "").unwrap();
        assert_eq!(provider.discover_models(&account).await.logged_in, None);
        synced(&hub).await;
        wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
        revoked(&hub, &req, Some(&saved), false).await;
        fs::remove_file(home.join(flag)).unwrap();
    }
    synced(&hub).await;
    ready(&hub, "codex").await;
    restored(&hub, &req, &saved).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

async fn denied(hub: &crate::RunningHub, req: &Value, saved: Option<&Agent>) {
    let before = hub.bus.store().list_agents().await.unwrap().len();
    assert_eq!(
        post(hub, "/v1/agents", req.clone()).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(hub.bus.store().list_agents().await.unwrap().len(), before);
    if let Some(agent) = saved {
        let key = AgentKey::Id(agent.id);
        assert!(
            hub.runtime
                .set_model(&key, Some("demo-fast".into()), None)
                .await
                .is_err()
        );
        assert!(hub.runtime.validate_template(agent.id).await.is_err());
        let stored = hub.bus.store().get_agent(&key).await.unwrap();
        assert_eq!(stored.model, agent.model);
        assert_eq!(stored.config, agent.config);
    }
}

async fn revoked(hub: &crate::RunningHub, req: &Value, saved: Option<&Agent>, logged_in: bool) {
    denied(hub, req, saved).await;
    let rows: Vec<ModelInfo> = get_json(hub, "/v1/accounts/test/models").await;
    assert!(rows.is_empty(), "{rows:?}");
    let quota: QuotaResponse = get_json(hub, "/v1/quota").await;
    let account = &quota.accounts[0];
    assert_eq!(account.status.logged_in, logged_in);
    assert_eq!(account.models_known, Some(true));
    assert!(account.models.is_empty());
    denied(hub, req, saved).await;
}

async fn restored(hub: &crate::RunningHub, req: &Value, agent: &Agent) {
    hub.runtime.validate_template(agent.id).await.unwrap();
    hub.runtime
        .set_model(&AgentKey::Id(agent.id), Some("demo-fast".into()), None)
        .await
        .unwrap();
    assert_eq!(
        post(hub, "/v1/agents", req.clone()).await.status(),
        StatusCode::CREATED
    );
    let quota: QuotaResponse = get_json(hub, "/v1/quota").await;
    assert!(quota.accounts[0].status.logged_in);
    assert!(!quota.accounts[0].models.is_empty());
}

fn request(f: &Fixture, name: &str) -> Value {
    json!({"plugin":name,"model":"demo-fast","role":"worker","cwd":f.home.path(),"config":{"account":"test"}})
}

async fn codex_login(f: &Fixture, hub: &crate::RunningHub) {
    login(
        f,
        hub,
        "test",
        json!([{"slug":"demo-a","visibility":"list"}]),
    )
    .await;
}

#[tokio::test]
async fn offline_disk_fallback_fails_refresh_until_a_complete_empty_picker() {
    let f = Fixture::start().await;
    let path = f.home.path().join("models");
    fs::write(&path, "offline").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    login(
        &f,
        &hub,
        "test",
        json!([
            {"slug":"demo-a","visibility":"list"},
            {"slug":"disk-only","visibility":"list"}
        ]),
    )
    .await;
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
    let installed: VendorSourcesResponse = apply(&hub, &token)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let revision = row(&installed).status.revision.clone();
    assert!(revision.is_some());
    for sync in [false, true] {
        if sync {
            synced(&hub).await;
        }
        let failure = wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
        assert!(
            failure
                .refresh_error
                .is_some_and(|s| s.contains("authoritative"))
        );
        let quota: QuotaResponse = get_json(&hub, "/v1/quota").await;
        let view = &quota.accounts[0];
        assert_eq!(view.models_known, Some(false));
        assert!(view.models.iter().any(|m| m.id == "disk-only"));
        assert!(view.models.iter().any(|m| {
            m.id == "demo-a"
                && m.aliases
                    .as_ref()
                    .is_some_and(|names| names.iter().any(|a| a == "demo-fast"))
        }));
        assert_eq!(view.model_revision, revision);
        assert_eq!(failure.status.revision, revision);
    }
    fs::write(&path, "empty").unwrap();
    synced(&hub).await;
    let success = ready(&hub, "codex").await;
    assert_eq!(success.status.revision, revision);
    assert!(success.refresh_error.is_none());
    revoked(&hub, &request(&f, "codex"), None, true).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn codex_empty_first_page_is_authoritative() {
    let f = Fixture::start().await;
    fs::write(f.home.path().join("models"), "empty").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    codex_login(&f, &hub).await;
    revoked(&hub, &request(&f, "codex"), None, true).await;
    // Neither malformed credentials nor a file read error proves that the
    // account changed. The disk still contains demo-a.
    let auth = f.home.path().join("test/auth.json");
    fs::write(&auth, "{").unwrap();
    revoked(&hub, &request(&f, "codex"), None, true).await;
    fs::remove_file(&auth).unwrap();
    fs::create_dir(&auth).unwrap();
    revoked(&hub, &request(&f, "codex"), None, true).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn codex_empty_revokes_new_choices_but_not_an_in_flight_turn() {
    let f = Fixture::start().await;
    let path = f.home.path().join("models");
    fs::write(&path, "demo-a").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    codex_login(&f, &hub).await;
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    let req = request(&f, "codex");
    let saved: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let live: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let hold = f.home.path().join("hold");
    // This cache still satisfies the CLI version and age checks after sync.
    fs::write(
        f.home.path().join("test/models_cache.json"),
        json!({
            "client_version":"2.1.99", "fetched_at":chrono::Utc::now(),
            "models":[{"slug":"demo-a","visibility":"list"}]
        })
        .to_string(),
    )
    .unwrap();
    fs::write(&hold, "").unwrap();
    let calls = f.home.path().join("calls");
    tokio::join!(turn(&hub, &live), async {
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            while !fs::read_to_string(&calls)
                .unwrap_or_default()
                .contains("turn review-thread")
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        fs::write(&path, "empty").unwrap();
        synced(&hub).await;
        ready(&hub, "codex").await;
        revoked(&hub, &req, Some(&saved), true).await;
        fs::remove_file(hold).unwrap();
    });
    turn(&hub, &live).await;
    assert_eq!(
        fs::read_to_string(calls)
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["open demo-a", "turn review-thread", "turn review-thread"]
    );
    for bad in ["malformed", "timeout"] {
        fs::write(&path, bad).unwrap();
        synced(&hub).await;
        wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
        revoked(&hub, &req, Some(&saved), true).await;
    }
    fs::write(&path, "demo-a").unwrap();
    synced(&hub).await;
    ready(&hub, "codex").await;
    restored(&hub, &req, &saved).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn removing_codex_auth_immediately_revokes_disk_models_until_relogin() {
    let f = Fixture::start().await;
    let hub = hub_for(&f, vec![]).await;
    codex_login(&f, &hub).await;
    update(&f, &hub, "1.0.0", A).await;
    let req = request(&f, "codex");
    let saved: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let q: QuotaResponse = get_json(&hub, "/v1/quota").await;
    assert!(q.accounts[0].status.logged_in);
    let auth = f.home.path().join("test/auth.json");
    let credentials = fs::read(&auth).unwrap();
    fs::remove_file(&auth).unwrap();
    revoked(&hub, &req, Some(&saved), false).await;
    fs::write(&auth, "{").unwrap();
    denied(&hub, &req, Some(&saved)).await;
    fs::write(&auth, credentials).unwrap();
    restored(&hub, &req, &saved).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn agy_sign_out_blocks_before_quota_through_probe_failure_until_relogin() {
    let f = Fixture::start().await;
    let path = f.home.path().join("models");
    let name = "antigravity";
    let listing = "demo-1\ndemo-1-low";
    fs::write(&path, listing).unwrap();
    let hub = native(&f, name, DriverKind::ANTIGRAVITY_NATIVE).await;
    let account = serde_json::from_value(json!({
        "id":"test","provider":name,"label":"test","home":f.home.path(),
        "created_at":chrono::Utc::now()
    }))
    .unwrap();
    hub.bus.store().insert_account(&account).await.unwrap();
    let token = candidate(&f, &hub, name, "1.0.0", &A.replace("demo-a", "demo-1")).await;
    activate(&hub, name, &token).await;
    let req = request(&f, name);
    let saved: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    for message in [
        "Error: Please sign in to view available models.",
        "Error: network unavailable",
    ] {
        fs::write(&path, message).unwrap();
        synced(&hub).await;
        wait_refresh(&hub, name, ModelRefresh::Failed).await;
        revoked(&hub, &req, Some(&saved), false).await;
    }
    // Let the real CLI timeout path fire under Tokio's virtual clock.
    fs::write(&path, "timeout").unwrap();
    let accounts = hub.runtime.test_model_catalog().0;
    let mut pending = Box::pin(accounts.models("test"));
    tokio::select! {
        _ = &mut pending => panic!("the CLI should be waiting"),
        started = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !f.home.path().join("waiting").exists() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }) => started.unwrap(),
    }
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(21)).await;
    tokio::time::resume();
    assert!(pending.await.unwrap().is_empty());
    denied(&hub, &req, Some(&saved)).await;
    fs::write(&path, listing).unwrap();
    // An explicit picker read can confirm a new login before the next sync.
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/test/models").await;
    assert!(rows.iter().any(|m| m.id == "demo-1"));
    restored(&hub, &req, &saved).await;
    fs::write(&path, "Please sign in to view available models.").unwrap();
    synced(&hub).await;
    wait_refresh(&hub, name, ModelRefresh::Failed).await;
    denied(&hub, &req, Some(&saved)).await;
    fs::write(&path, listing).unwrap();
    synced(&hub).await;
    ready(&hub, name).await;
    restored(&hub, &req, &saved).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}
