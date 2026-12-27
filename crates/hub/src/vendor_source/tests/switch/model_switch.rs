mod runtime;

use super::*;
use crossagents_api_types::{ModelOverlayStatus, ModelRefresh};

const A: &str = include_str!("../../../../../plugins/src/model_overlay/fixtures/codex-a.json");
const B: &str = include_str!("../../../../../plugins/src/model_overlay/fixtures/codex-b.json");
const INDEX: &str = include_str!("../../../../../plugins/src/model_overlay/fixtures/index.json");
const INSTALL: &str = "/v1/vendor-sources/install";
const LIST: &str = "/v1/vendor-sources";

impl Fixture {
    fn config(&self) -> crate::HubConfig {
        let mut config = crate::HubConfig::new(crate::Paths::new(self.home.path()), 0);
        config.probe_defaults = false;
        // GET /v1/plugins can still ask for versions lazily. An explicit
        // absolute path keeps that lookup off PATH even for unrelated CLIs.
        for (name, _) in crossagents_plugins::builtin::all() {
            config.plugins.insert(
                name.clone(),
                crossagents_plugins::PluginConfig {
                    native_command: vec![
                        self.home.path().join("no-real-cli").display().to_string(),
                    ],
                    ..Default::default()
                },
            );
        }
        config
    }

    async fn model_hub(&self) -> crate::RunningHub {
        crate::start_with_sources(self.config(), self.sources())
            .await
            .unwrap()
    }
}

fn index(version: &str, payload: &str) -> Value {
    let mut value: Value = serde_json::from_str(INDEX).unwrap();
    let codex = &mut value["model_overlays_v1"][0];
    codex["version"] = json!(version);
    codex["files"][0]["url"] = json!(format!("overlays/models/v1/codex/{version}/models.json"));
    codex["files"][0]["sha256"] = json!(sha256_hex(payload.as_bytes()));
    value["codex_efforts"] = json!({
        "name":"codex", "kind":"overlay", "version":"3.0.0", "min_hub_version":crate::VERSION,
        "files":[{"path":"plugin.toml","url":"overlays/codex/3.0.0/plugin.toml","sha256":sha256_hex(FIRST.as_bytes())}]
    });
    value["vendors"] = json!([{"name":"qoder-cn","kind":"overlay","version":"1.2.3",
        "files":[{"path":"plugin.toml","url":"qoder-cn/plugin.toml","sha256":"ab".repeat(32)}]}]);
    value
}

fn offer(feed: &Feed, index: Value, payload: &str) {
    let (key, id, _) = make_minisign_keypair(117);
    let bytes = serde_json::to_vec(&index).unwrap();
    let sig = sign_minisign(&key, id, &bytes, true);
    *feed.body.lock().unwrap() = (bytes, sig, payload.to_owned());
}

fn row(response: &VendorSourcesResponse) -> &ModelOverlayStatus {
    response
        .model_overlays_v1
        .as_ref()
        .unwrap()
        .iter()
        .find(|s| s.name == "codex")
        .unwrap()
}

async fn synced(hub: &crate::RunningHub) -> VendorSourcesResponse {
    post(hub, "/v1/vendor-sources/sync", json!({}))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn apply(hub: &crate::RunningHub, token: &str) -> reqwest::Response {
    post(
        hub,
        INSTALL,
        json!({"source_id":"official", "name":"models:codex","install_token": token}),
    )
    .await
}

async fn revert(hub: &crate::RunningHub, revision: &str) -> reqwest::Response {
    post(
        hub,
        ROLLBACK,
        json!({"source_id":"official", "name":"models:codex","revision":revision}),
    )
    .await
}

async fn update(
    fixture: &Fixture,
    hub: &crate::RunningHub,
    version: &str,
    payload: &str,
) -> VendorSourcesResponse {
    offer(&fixture.feed, index(version, payload), payload);
    let catalog = synced(hub).await;
    let token = row(&catalog).status.install_token.as_ref().unwrap();
    let response = apply(hub, token).await;
    let code = response.status();
    let text = response.text().await.unwrap();
    assert_eq!(code, StatusCode::OK, "{text}");
    serde_json::from_str(&text).unwrap()
}

fn version(v: &str) -> VendorRelease {
    VendorRelease::Official {
        version: v.to_owned(),
    }
}

fn root(fixture: &Fixture) -> PathBuf {
    fixture.home.path().join("vendor-model-overlays/v1/codex")
}

fn active(fixture: &Fixture) -> PathBuf {
    let root = root(fixture);
    let state: Value = serde_json::from_slice(&fs::read(root.join("state.json")).unwrap()).unwrap();
    root.join(state["active"]["id"].as_str().unwrap())
}

#[tokio::test]
async fn signed_models_are_isolated_and_rollback_offline_preserves_the_floor() {
    let fixture = Fixture::start().await;
    let hub = fixture.model_hub().await;
    let plugins = hub.runtime.plugins();
    let driver = plugins.local_driver("codex", None).unwrap();
    let a = update(&fixture, &hub, "1.0.0", A).await;
    let first = row(&a);
    assert_eq!(first.status.current, version("1.0.0"));
    assert_eq!(first.status.rollback_target, Some(VendorRelease::BuiltIn));
    assert_eq!(
        first.changes.as_ref().unwrap().added,
        ["demo-a", "demo-old"]
    );
    let snapshot = plugins.model_snapshot("codex").unwrap();
    assert_eq!(Some(&snapshot.revision), first.status.revision.as_ref());
    assert_eq!(a.codex_efforts.unwrap().current, VendorRelease::BuiltIn);
    assert!(!fixture.home.path().join("vendor-overlays").exists());
    assert!(!fixture.home.path().join("plugins/codex").exists());
    let built_in = outcome(revert(&hub, &snapshot.revision).await).await;
    assert_eq!(built_in.current, VendorRelease::BuiltIn);
    assert!(plugins.model_snapshot("codex").unwrap().data.is_none());
    assert!(
        row(&get_json(&hub, LIST).await)
            .status
            .install_token
            .is_none()
    );
    update(&fixture, &hub, "1.0.0", A).await;
    let b = update(&fixture, &hub, "2.0.0", B).await;
    let diff = row(&b).changes.as_ref().unwrap();
    assert_eq!(diff.from, version("1.0.0"));
    assert_eq!(diff.to, version("2.0.0"));
    assert_eq!(diff.added, ["demo-b"]);
    assert_eq!(diff.removed, ["demo-a", "demo-old"]);
    assert_eq!(snapshot.data.as_ref().unwrap().models()[0].id, "demo-a");
    assert_eq!(
        plugins
            .model_snapshot("codex")
            .unwrap()
            .data
            .as_ref()
            .unwrap()
            .models()[0]
            .id,
        "demo-b"
    );
    assert!(Arc::ptr_eq(
        &driver,
        &plugins.local_driver("codex", None).unwrap()
    ));
    assert_eq!(row(&b).refresh, ModelRefresh::Ready);

    // The unmodified legacy structs explicitly model a downgraded process.
    let legacy: VendorIndex = serde_json::from_slice(&fixture.feed.body.lock().unwrap().0).unwrap();
    let bytes = fs::read(fixture.home.path().join(CACHE_FILE)).unwrap();
    let old: BTreeMap<String, CachedSource> = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(legacy.vendors.len(), 1);
    assert_eq!(legacy.vendors[0].name, "qoder-cn");
    assert_eq!(old["official"].vendors, legacy.vendors);
    assert!(!String::from_utf8(bytes).unwrap().contains("models"));
    assert!(b.entries.iter().any(|v| v.name == "qoder-cn"));
    assert!(b.codex_efforts.unwrap().install_token.is_some());

    hub.shutdown();
    hub.wait().await.unwrap();
    let hub = fixture.model_hub().await;
    let offline: VendorSourcesResponse = get_json(&hub, LIST).await;
    let current = row(&offline);
    assert_eq!(current.status.current, version("2.0.0"));
    assert!(current.status.install_token.is_none());
    let rev = current.status.revision.as_ref().unwrap();
    let downloads = fixture.feed.downloads.load(Ordering::Relaxed);
    let rolled = outcome(revert(&hub, rev).await).await;
    assert_eq!(rolled.current, version("1.0.0"));
    assert_eq!(revert(&hub, rev).await.status(), StatusCode::CONFLICT);
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), downloads);
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.model_hub().await;
    assert_eq!(
        row(&get_json(&hub, LIST).await).status.current,
        version("1.0.0")
    );
    for (v, payload, error) in [
        ("1.0.0", A, "downgrade"),
        ("2.0.0", A, "different signed content"),
    ] {
        offer(&fixture.feed, index(v, payload), payload);
        let rejected = synced(&hub).await;
        let row = row(&rejected);
        assert!(row.status.install_token.is_none());
        assert!(row.status.blocked_reason.as_ref().unwrap().contains(error));
    }
    update(&fixture, &hub, "2.0.0", B).await;
    fixture.server.abort();
    let offline = synced(&hub).await;
    assert!(row(&offline).status.install_token.is_none());
    let result = outcome(revert(&hub, row(&offline).status.revision.as_ref().unwrap()).await).await;
    assert_eq!(result.current, version("1.0.0"));
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn model_preflight_binds_official_signature_slot_and_sync_generation() {
    let fixture = Fixture::start().await;
    offer(&fixture.feed, index("1.0.0", A), A);
    let custom = crate::start_with_sources(fixture.config(), fixture.legacy_sources())
        .await
        .unwrap();
    let external = synced(&custom).await;
    assert!(external.model_overlays_v1.unwrap().is_empty());
    assert_eq!(
        post(
            &custom,
            INSTALL,
            json!({"source_id":"legacy","name":"models:codex"})
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    custom.shutdown();
    custom.wait().await.unwrap();

    let hub = fixture.model_hub().await;
    let initial = synced(&hub).await;
    let token = row(&initial).status.install_token.as_ref().unwrap();
    for other in [
        "models:claude",
        "codex",
        "models:../codex",
        "models:unknown",
    ] {
        let response = post(
            &hub,
            INSTALL,
            json!({"source_id":"official","name":other,"install_token":token}),
        )
        .await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
    }
    let efforts = initial
        .codex_efforts
        .as_ref()
        .unwrap()
        .install_token
        .as_ref()
        .unwrap();
    assert_eq!(apply(&hub, efforts).await.status(), StatusCode::CONFLICT);

    fixture.feed.body.lock().unwrap().1 = "bad signature".into();
    let failed = synced(&hub).await;
    assert!(
        failed.sources[0]
            .last_error
            .as_ref()
            .unwrap()
            .contains("signature")
    );
    assert!(failed.model_overlays_v1.unwrap().is_empty());
    assert_eq!(apply(&hub, token).await.status(), StatusCode::CONFLICT);
    for version in ["0.0.0", "01.0.0", "1.0.0-beta"] {
        offer(&fixture.feed, index(version, A), A);
        let rejected = synced(&hub).await;
        assert!(rejected.sources[0].last_error.is_some());
        assert!(rejected.model_overlays_v1.unwrap().is_empty());
    }
    let mut future = index("1.0.0", A);
    future["model_overlays_v1"][0]["min_hub_version"] = json!("999.0.0");
    offer(&fixture.feed, future, A);
    let rejected = synced(&hub).await;
    assert!(
        row(&rejected)
            .status
            .blocked_reason
            .as_ref()
            .unwrap()
            .contains("requires Hub")
    );
    assert!(row(&rejected).status.install_token.is_none());
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), 0);

    offer(&fixture.feed, index("1.0.0", A), A);
    let ok = synced(&hub).await;
    let valid = row(&ok).status.install_token.as_ref().unwrap();
    fixture.feed.pause.store(true, Ordering::SeqCst);
    let invalidate = async {
        tokio::time::timeout(Duration::from_secs(10), fixture.feed.started.notified())
            .await
            .unwrap();
        fixture.feed.body.lock().unwrap().1.clear();
        let failed = synced(&hub).await;
        assert!(failed.sources[0].last_error.is_some());
        fixture.feed.resume.notify_one();
    };
    let (response, ()) = tokio::join!(apply(&hub, valid), invalidate);
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(
        hub.runtime
            .plugins()
            .model_snapshot("codex")
            .unwrap()
            .data
            .is_none()
    );
    assert!(!root(&fixture).exists());
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn corrupt_candidate_or_target_never_switches_and_damaged_activity_recovers_offline() {
    let fixture = Fixture::start().await;
    let hub = fixture.model_hub().await;
    update(&fixture, &hub, "1.0.0", A).await;
    let a = active(&fixture).join("payload/models.json");
    let state = root(&fixture).join("state.json");
    let before = fs::read(&state).unwrap();
    let snapshot = hub.runtime.plugins().model_snapshot("codex").unwrap();
    for (signed, served) in [(B, A), ("{}", "{}")] {
        offer(&fixture.feed, index("2.0.0", signed), served);
        let catalog = synced(&hub).await;
        let token = row(&catalog).status.install_token.as_ref().unwrap();
        assert_eq!(apply(&hub, token).await.status(), StatusCode::CONFLICT);
        assert_eq!(fs::read(&state).unwrap(), before);
        assert!(Arc::ptr_eq(
            &snapshot,
            &hub.runtime.plugins().model_snapshot("codex").unwrap()
        ));
    }
    let b = update(&fixture, &hub, "2.0.0", B).await;
    let rev = row(&b).status.revision.as_ref().unwrap();
    let active_b = active(&fixture);
    let before = fs::read(&state).unwrap();
    fs::write(&a, "bad").unwrap();
    assert_eq!(revert(&hub, rev).await.status(), StatusCode::CONFLICT);
    assert_eq!(fs::read(&state).unwrap(), before);
    assert_eq!(
        row(&get_json(&hub, LIST).await).status.current,
        version("2.0.0")
    );
    fs::write(&a, A).unwrap();
    hub.shutdown();
    hub.wait().await.unwrap();

    fs::write(active_b.join("payload/extra"), "unexpected").unwrap();
    let hub = fixture.model_hub().await;
    let recovered: VendorSourcesResponse = get_json(&hub, LIST).await;
    let status = row(&recovered);
    assert!(status.notice.as_ref().unwrap().contains("damaged"));
    assert_eq!(status.status.current, version("1.0.0"));
    assert!(status.status.rollback_target.is_none());
    assert!(active_b.join("payload/extra").exists());
    let floor = active_b.with_extension("receipt.json");
    for proof in [floor, active_b.join(SOURCE_MARKER_FILE)] {
        fs::write(proof, "broken").unwrap();
    }
    offer(&fixture.feed, index("3.0.0", B), B);
    let rejected = synced(&hub).await;
    assert!(row(&rejected).status.install_token.is_none());
    assert!(
        row(&rejected)
            .status
            .blocked_reason
            .as_ref()
            .unwrap()
            .contains("highest")
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn sync_rejects_ordinary_urls_that_resolve_to_managed_paths() {
    let fixture = Fixture::start().await;
    let hub = fixture.model_hub().await;
    offer(&fixture.feed, index("1.0.0", A), A);
    synced(&hub).await;
    for url in [
        "overlays/tmp/../codex/1.0.0/plugin.toml",
        "https://example.test/overlays/tmp/.%2E/models/v1/a/plugin.toml",
    ] {
        let mut bad = index("2.0.0", B);
        bad["vendors"][0]["files"][0]["url"] = json!(url);
        offer(&fixture.feed, bad, B);
        let rejected = synced(&hub).await;
        assert!(rejected.sources[0].last_error.is_some());
        assert!(
            rejected
                .model_overlays_v1
                .iter()
                .flatten()
                .all(|row| row.status.install_token.is_none())
        );
        let old: BTreeMap<String, CachedSource> =
            serde_json::from_slice(&fs::read(fixture.home.path().join(CACHE_FILE)).unwrap())
                .unwrap();
        assert_eq!(
            old["official"].vendors[0].files[0].url,
            "qoder-cn/plugin.toml"
        );
    }
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn damaged_active_skips_a_previous_alias_that_now_conflicts_with_local_ids() {
    let fixture = Fixture::start().await;
    let hub = fixture.model_hub().await;
    let first = r#"{"schema":1,"name":"codex","models":[{"id":"a","aliases":["fast"]}]}"#;
    update(&fixture, &hub, "1.0.0", first).await;
    update(&fixture, &hub, "2.0.0", B).await;
    let damaged = active(&fixture).join("payload/models.json");
    hub.shutdown();
    hub.wait().await.unwrap();
    fs::write(&damaged, "broken").unwrap();
    let mut config = fixture.config();
    config.plugins.get_mut("codex").unwrap().models = vec!["fast".into()];
    let hub = crate::start_with_sources(config, fixture.sources())
        .await
        .unwrap();
    let response = get_json(&hub, LIST).await;
    let restored = row(&response);
    assert_eq!(restored.status.current, VendorRelease::BuiltIn);
    assert!(
        restored
            .notice
            .as_ref()
            .unwrap()
            .contains("local ID \"fast\"")
    );
    assert!(restored.status.revision.is_some());
    assert!(
        hub.runtime
            .plugins()
            .model_snapshot("codex")
            .unwrap()
            .data
            .is_none()
    );
    let state: SwitchState =
        serde_json::from_slice(&fs::read(root(&fixture).join("state.json")).unwrap()).unwrap();
    assert!(state.active.is_none() && state.previous.is_none());
    assert_eq!(state.high_water.unwrap().version(), "2.0.0");
    assert_eq!(fs::read_to_string(damaged).unwrap(), "broken");
    offer(&fixture.feed, index("1.0.0", first), first);
    assert!(
        row(&synced(&hub).await)
            .status
            .blocked_reason
            .as_ref()
            .unwrap()
            .contains("downgrade")
    );
    let installed = update(&fixture, &hub, "3.0.0", B).await;
    assert_eq!(row(&installed).status.current, version("3.0.0"));
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn cancelling_a_committed_install_does_not_cancel_refresh_or_notification() {
    let fixture = Fixture::start().await;
    let sources = fixture.sources();
    let home = fixture.home.path();
    let trust =
        PluginTrust::with_official(home.to_owned(), BTreeMap::new(), sources.official_store());
    let registry = PluginRegistry::default();
    let db = Arc::new(SqliteStore::open_in_memory().await.unwrap());
    let bus = Arc::new(EventBus::new(db.clone()));
    let mut events = bus.subscribe();
    let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));
    trust.apply_reload(&registry, &accounts);
    offer(&fixture.feed, index("1.0.0", A), A);
    let catalog = sources.sync(None, &trust).await.unwrap();
    // Hold the only connection so list_accounts cannot complete.
    let connection = db.pool().acquire().await.unwrap();
    let mut request = Box::pin(sources.install(
        "official",
        "models:codex",
        row(&catalog).status.install_token.as_deref(),
        &trust,
        &registry,
        &accounts,
        &bus,
    ));
    tokio::select! {
        response = &mut request => panic!("returned before enumeration: {response:?}"),
        _ = tokio::time::timeout(Duration::from_secs(5), async {
            while registry.model_snapshot("codex").unwrap().data.is_none() {
                tokio::task::yield_now().await;
            }
        }) => {}
    }
    let published = sources.snapshot(&trust);
    assert_eq!(row(&published).refresh, ModelRefresh::Pending);
    drop(request);
    drop(connection);
    let event = tokio::time::timeout(Duration::from_secs(3), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        matches!(event.kind, crossagents_core::EventKind::PluginChanged { name } if name == "codex")
    );
    let refreshed = sources.snapshot(&trust);
    assert_eq!(row(&refreshed).refresh, ModelRefresh::Ready);
    assert_eq!(
        row(&refreshed).status.revision,
        row(&published).status.revision
    );
}

#[tokio::test]
async fn failed_pointer_commit_keeps_models_driver_and_trust_unchanged() {
    let fixture = Fixture::start().await;
    let sources = fixture.sources();
    let home = fixture.home.path();
    let official = sources.official_store();
    let trust = PluginTrust::with_official(home.to_owned(), BTreeMap::new(), official.clone());
    let registry = PluginRegistry::default();
    let bus = Arc::new(EventBus::new(Arc::new(
        SqliteStore::open_in_memory().await.unwrap(),
    )));
    let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));
    trust.apply_reload(&registry, &accounts);
    let driver = registry.local_driver("codex", None).unwrap();
    let install = |token| {
        sources.install(
            "official",
            "models:codex",
            Some(token),
            &trust,
            &registry,
            &accounts,
            &bus,
        )
    };
    offer(&fixture.feed, index("1.0.0", A), A);
    let first = sources.sync(None, &trust).await.unwrap();
    install(row(&first).status.install_token.as_deref().unwrap())
        .await
        .unwrap();
    let snapshot = registry.model_snapshot("codex").unwrap();
    let state = root(&fixture).join("state.json");
    let before = fs::read(&state).unwrap();
    let trust_file = home.join("plugins-trust.json");
    let trust_before = fs::read(&trust_file).ok();
    offer(&fixture.feed, index("2.0.0", B), B);
    let second = sources.sync(None, &trust).await.unwrap();
    official.fail_next_commit();
    let err = install(row(&second).status.install_token.as_deref().unwrap())
        .await
        .unwrap_err();
    assert!(err.to_string().contains("injected failure"), "{err}");
    assert_eq!(fs::read(&state).unwrap(), before);
    assert_eq!(fs::read(&trust_file).ok(), trust_before);
    assert!(Arc::ptr_eq(
        &driver,
        &registry.local_driver("codex", None).unwrap()
    ));
    assert!(Arc::ptr_eq(
        &snapshot,
        &registry.model_snapshot("codex").unwrap()
    ));
}

#[tokio::test]
async fn model_switch_keeps_efforts_and_another_vendors_selection_independent() {
    let fixture = Fixture::start().await;
    let hub = fixture.model_hub().await;
    let raw = index("1.0.0", A);
    offer(&fixture.feed, raw.clone(), FIRST);
    let catalog = synced(&hub).await;
    let efforts_token = catalog
        .codex_efforts
        .as_ref()
        .unwrap()
        .install_token
        .as_deref();
    let efforts = outcome(install(&hub, efforts_token).await).await;
    let a = update(&fixture, &hub, "1.0.0", A).await;
    let plugins = hub.runtime.plugins();
    let before = plugins.model_snapshot("codex").unwrap();
    assert_eq!(before.local.vendor_efforts, ["low", "high"]);
    assert_eq!(a.codex_efforts.unwrap().current, efforts.current);
    let claude = include_str!("../../../../../plugins/src/model_overlay/fixtures/claude.json");
    offer(&fixture.feed, raw, claude);
    let token = a
        .model_overlays_v1
        .unwrap()
        .into_iter()
        .find(|s| s.name == "claude")
        .unwrap()
        .status
        .install_token
        .unwrap();
    let other = post(
        &hub,
        INSTALL,
        json!({"source_id":"official","name":"models:claude","install_token":token}),
    )
    .await;
    assert_eq!(outcome(other).await.current, version("1.0.0"));
    assert!(Arc::ptr_eq(
        &before,
        &plugins.model_snapshot("codex").unwrap()
    ));
    let claude = plugins.model_snapshot("claude").unwrap();
    assert_eq!(claude.data.as_ref().unwrap().models()[0].id, "demo-c");
    outcome(revert(&hub, &before.revision).await).await;
    assert!(Arc::ptr_eq(
        &claude,
        &plugins.model_snapshot("claude").unwrap()
    ));
    assert_eq!(plugins.config("codex").unwrap().efforts, ["low", "high"]);
    assert_eq!(local_codex(&hub).await.current, efforts.current);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn local_ids_cannot_become_aliases_and_changes_include_both_alias_targets() {
    let fixture = Fixture::start().await;
    let mut config = fixture.config();
    config.plugins.get_mut("codex").unwrap().models = vec!["demo-fast".to_owned()];
    let hub = crate::start_with_sources(config, fixture.sources())
        .await
        .unwrap();
    offer(&fixture.feed, index("1.0.0", A), A);
    let catalog = synced(&hub).await;
    assert!(row(&catalog).notice.as_ref().unwrap().contains("pin"));
    let rejected = apply(&hub, row(&catalog).status.install_token.as_ref().unwrap()).await;
    assert_eq!(rejected.status(), StatusCode::CONFLICT);
    assert!(!root(&fixture).exists());
    let first =
        r#"{"schema":1,"name":"codex","models":[{"id":"a","aliases":["fast"]},{"id":"b"}]}"#;
    let second =
        r#"{"schema":1,"name":"codex","models":[{"id":"a"},{"id":"b","aliases":["fast"]}]}"#;
    update(&fixture, &hub, "1.0.0", first).await;
    let result = update(&fixture, &hub, "2.0.0", second).await;
    let changes = row(&result).changes.as_ref().unwrap();
    assert_eq!(changes.changed, ["a", "b"]);
    assert!(changes.added.is_empty() && changes.removed.is_empty());
    hub.shutdown();
    hub.wait().await.unwrap();
}
