mod live;
mod model_switch;

use super::*;
use crossagents_api_types::{ListPluginsResponse, PluginTrustStatus, RollbackVendorRequest};
use reqwest::StatusCode;
use serde_json::{Value, json};
use std::sync::atomic::AtomicUsize;
use tokio::sync::Notify;

#[derive(Default)]
struct Feed {
    body: Mutex<(Vec<u8>, String, String)>,
    downloads: AtomicUsize,
    pause: AtomicBool,
    started: Notify,
    resume: Notify,
}

impl Feed {
    fn offer(&self, version: &str, manifest: &str, paths: &[&str]) {
        self.offer_vendor(
            "codex",
            VendorCatalogKind::Overlay,
            version,
            manifest,
            paths,
        );
    }

    fn offer_vendor(
        &self,
        name: &str,
        kind: VendorCatalogKind,
        version: &str,
        manifest: &str,
        paths: &[&str],
    ) {
        let index = VendorIndex {
            schema: 1,
            generated_at: None,
            vendors: vec![VendorIndexEntry {
                name: name.into(),
                version: version.into(),
                display_name: None,
                description: None,
                kind,
                min_hub_version: None,
                files: paths
                    .iter()
                    .map(|path| VendorIndexFile {
                        path: (*path).into(),
                        url: "plugin.toml".into(),
                        sha256: sha256_hex(manifest.as_bytes()),
                    })
                    .collect(),
            }],
        };
        let (key, id, _) = make_minisign_keypair(117);
        let bytes = serde_json::to_vec(&index).unwrap();
        let sig = sign_minisign(&key, id, &bytes, true);
        *self.body.lock().unwrap() = (bytes, sig, manifest.to_owned());
    }
}

struct Fixture {
    home: tempfile::TempDir,
    source: SourceConfig,
    feed: Arc<Feed>,
    server: tokio::task::JoinHandle<()>,
}

impl Fixture {
    async fn start() -> Self {
        let feed = Arc::new(Feed::default());
        let app = Router::new()
            .route(
                "/index.json",
                get({
                    let feed = feed.clone();
                    move || async move { feed.body.lock().unwrap().0.clone() }
                }),
            )
            .route(
                "/index.json.sig",
                get({
                    let feed = feed.clone();
                    move || async move { feed.body.lock().unwrap().1.clone() }
                }),
            )
            .route(
                "/overlays/codex/{version}/plugin.toml",
                get({
                    let feed = feed.clone();
                    move |axum::extract::Path(version): axum::extract::Path<String>| async move {
                        let body = feed.body.lock().unwrap();
                        let index: Value = serde_json::from_slice(&body.0).unwrap();
                        assert_eq!(index["codex_efforts"]["version"], version);
                        body.2.clone()
                    }
                }),
            )
            .route(
                "/overlays/models/v1/{vendor}/{version}/models.json",
                get({
                    let feed = feed.clone();
                    move || async move {
                        let payload = feed.body.lock().unwrap().2.clone();
                        feed.downloads.fetch_add(1, Ordering::Relaxed);
                        if feed.pause.swap(false, Ordering::SeqCst) {
                            feed.started.notify_one();
                            feed.resume.notified().await;
                        }
                        payload
                    }
                }),
            )
            .route(
                "/plugin.toml",
                get({
                    let feed = feed.clone();
                    move || async move {
                        let manifest = feed.body.lock().unwrap().2.clone();
                        feed.downloads.fetch_add(1, Ordering::Relaxed);
                        if feed.pause.swap(false, Ordering::SeqCst) {
                            feed.started.notify_one();
                            feed.resume.notified().await;
                        }
                        manifest
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let source = SourceConfig {
            url: format!("http://{}/index.json", listener.local_addr().unwrap()),
            mirrors: vec![],
            public_key: Some(make_minisign_keypair(117).2),
            ..SourceConfig::official_default()
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            home: tempfile::tempdir().unwrap(),
            feed,
            source,
            server,
        }
    }

    fn sources(&self) -> VendorSources {
        VendorSources::with_sources(self.home.path().to_path_buf(), vec![self.source.clone()])
    }

    async fn hub(&self) -> crate::RunningHub {
        self.hub_with(self.sources()).await
    }

    async fn hub_with(&self, sources: VendorSources) -> crate::RunningHub {
        let config = crate::HubConfig::new(crate::Paths::new(self.home.path()), 0);
        crate::start_with_sources(config, sources).await.unwrap()
    }

    fn legacy_sources(&self) -> VendorSources {
        let legacy = SourceConfig {
            id: "legacy".into(),
            official: false,
            ..self.source.clone()
        };
        VendorSources::with_sources(self.home.path().to_path_buf(), vec![legacy])
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

const FIRST: &str = "name = 'codex'\nefforts = ['low', 'high']\n";
const SECOND: &str = "name = 'codex'\nefforts = ['minimal', 'medium', 'xhigh']\n";
const ROLLBACK: &str = "/v1/vendor-sources/rollback";

async fn post(hub: &crate::RunningHub, path: &str, body: Value) -> reqwest::Response {
    reqwest::Client::new()
        .post(format!("http://{}{path}", hub.addr))
        .bearer_auth(&hub.token)
        .json(&body)
        .send()
        .await
        .unwrap()
}

async fn get_json<T: serde::de::DeserializeOwned>(hub: &crate::RunningHub, path: &str) -> T {
    reqwest::Client::new()
        .get(format!("http://{}{path}", hub.addr))
        .bearer_auth(&hub.read_token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap()
}

async fn sync(hub: &crate::RunningHub) -> VendorSwitchStatus {
    let response = post(hub, "/v1/vendor-sources/sync", json!({})).await;
    response
        .error_for_status()
        .unwrap()
        .json::<VendorSourcesResponse>()
        .await
        .unwrap()
        .codex_efforts
        .unwrap()
}

async fn install(hub: &crate::RunningHub, token: Option<&str>) -> reqwest::Response {
    post(
        hub,
        "/v1/vendor-sources/install",
        json!({
            "source_id": "official", "name": "codex", "install_token": token,
        }),
    )
    .await
}

async fn rollback(hub: &crate::RunningHub, revision: &str) -> reqwest::Response {
    post(
        hub,
        ROLLBACK,
        json!({ "source_id": "official", "name": "codex", "revision": revision }),
    )
    .await
}

async fn outcome(response: reqwest::Response) -> VendorSwitchOutcome {
    let status = response.status();
    let text = response.text().await.unwrap();
    assert!(status.is_success(), "{status}: {text}");
    serde_json::from_str::<VendorSourcesResponse>(&text)
        .unwrap()
        .operation
        .unwrap()
}

async fn install_official(
    fixture: &Fixture,
    hub: &crate::RunningHub,
    version: &str,
    manifest: &str,
) -> VendorSwitchOutcome {
    fixture.feed.offer(version, manifest, &["plugin.toml"]);
    let catalog = sync(hub).await;
    outcome(install(hub, catalog.install_token.as_deref()).await).await
}

async fn local_codex(hub: &crate::RunningHub) -> VendorSwitchStatus {
    get_json::<VendorSourcesResponse>(hub, "/v1/vendor-sources")
        .await
        .codex_efforts
        .unwrap()
}

#[test]
fn managed_entry_is_invisible_to_legacy_and_custom_catalogs() {
    let mut data = json!({
        "schema":1, "vendors":[{"name":"qoder-cn","version":"1.0.2"}],
        "codex_efforts":{"name":"codex","kind":"overlay","version":"1.0.0","min_hub_version":"0.4.10"}
    });
    let bytes = serde_json::to_vec(&data).unwrap();
    let legacy: VendorIndex = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(legacy.vendors.len(), 1);
    assert_eq!(legacy.vendors[0].name, "qoder-cn");
    let base = Url::parse(OFFICIAL_SOURCE_URL).unwrap();
    assert_eq!(parse_index(&bytes, false, &base).unwrap(), legacy);
    assert_eq!(parse_index(&bytes, true, &base).unwrap().vendors.len(), 2);
    for (field, bad) in [
        ("name", json!("other")),
        ("kind", json!("vendor")),
        ("min_hub_version", Value::Null),
    ] {
        let mut invalid = data.clone();
        invalid["codex_efforts"][field] = bad;
        assert!(parse_index(&serde_json::to_vec(&invalid).unwrap(), true, &base).is_err());
    }
    data["vendors"][0]["name"] = json!("codex");
    assert!(parse_index(&serde_json::to_vec(&data).unwrap(), true, &base).is_err());
}

async fn cli_origin(hub: &crate::RunningHub) -> String {
    let response: ListPluginsResponse = get_json(hub, "/v1/plugins?plugin=codex").await;
    response
        .plugins
        .into_iter()
        .find(|plugin| plugin.name == "codex")
        .unwrap()
        .cli
        .unwrap()
        .described_by
        .unwrap()
}

#[tokio::test]
async fn official_http_switch_rolls_back_offline_with_restart_and_current_cli_origin() {
    let fixture = Fixture::start().await;
    fixture.feed.offer("1.0.0", FIRST, &["plugin.toml"]);
    let hub = fixture.hub().await;
    let before = hub.runtime.plugins().local_driver("codex", None).unwrap();
    let baseline = cli_origin(&hub).await;
    assert_eq!(baseline, crossagents_plugins::BUILT_IN_ORIGIN);
    let synced = sync(&hub).await;
    assert_eq!(install(&hub, None).await.status(), StatusCode::CONFLICT);
    let first = outcome(install(&hub, synced.install_token.as_deref()).await).await;
    assert_eq!(first.previous, VendorRelease::BuiltIn);
    assert!(Arc::ptr_eq(
        &before,
        &hub.runtime.plugins().local_driver("codex", None).unwrap()
    ));
    assert_eq!(
        before.cli_status().await.unwrap().described_by.as_deref(),
        Some(baseline.as_str())
    );
    assert!(cli_origin(&hub).await.ends_with("plugin.toml"));

    let endpoint = format!("http://{}{ROLLBACK}", hub.addr);
    let response = reqwest::Client::new()
        .post(endpoint)
        .bearer_auth(&hub.read_token)
        .json(&json!({ "source_id": "official", "name": "codex", "revision": first.revision }))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let built_in = outcome(rollback(&hub, &first.revision).await).await;
    assert_eq!(built_in.current, VendorRelease::BuiltIn);
    assert_eq!(cli_origin(&hub).await, baseline);
    assert_eq!(
        rollback(&hub, &first.revision).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        install(&hub, synced.install_token.as_deref())
            .await
            .status(),
        StatusCode::CONFLICT
    );
    let first_again = sync(&hub).await;
    outcome(install(&hub, first_again.install_token.as_deref()).await).await;

    fixture.feed.offer("2.0.0", SECOND, &["plugin.toml"]);
    let second = sync(&hub).await;
    let updated = outcome(install(&hub, second.install_token.as_deref()).await).await;
    assert_eq!(
        updated.current,
        VendorRelease::Official {
            version: "2.0.0".into()
        }
    );
    hub.shutdown();
    hub.wait().await.unwrap();

    fixture.server.abort();
    let hub = fixture.hub().await;
    let status = sync(&hub).await;
    assert!(status.install_token.is_none());
    assert_eq!(status.current, updated.current);
    assert_eq!(status.rollback_target, Some(updated.previous.clone()));
    let reverted = outcome(rollback(&hub, status.revision.as_deref().unwrap()).await).await;
    assert_eq!(reverted.current, updated.previous);
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["low", "high"]
    );
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.hub().await;
    let response: VendorSourcesResponse = get_json(&hub, "/v1/vendor-sources").await;
    let status = response.codex_efforts.unwrap();
    assert_eq!(status.current, reverted.current);
    assert!(status.rollback_target.is_none());
    assert!(status.blocked_reason.is_some());
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn official_rejects_duplicate_files_executable_fields_and_local_collision() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub().await;
    for paths in [&["plugin.toml", "plugin.toml"][..], &["../plugin.toml"][..]] {
        fixture.feed.offer("1.0.0", FIRST, paths);
        let status = sync(&hub).await;
        assert!(
            status
                .blocked_reason
                .unwrap()
                .contains("exactly one plugin.toml")
        );
        assert_eq!(install(&hub, None).await.status(), StatusCode::CONFLICT);
    }
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), 0);

    fixture.feed.offer(
        "1.0.0",
        "name='codex'\nefforts=['high']\nbinary_name='untrusted'\n",
        &["plugin.toml"],
    );
    let status = sync(&hub).await;
    assert_eq!(
        install(&hub, status.install_token.as_deref())
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert!(!fixture.home.path().join("vendor-overlays").exists());

    let target = fixture.home.path().join("plugins/codex");
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("plugin.toml"), FIRST).unwrap();
    fixture.feed.offer("1.0.0", SECOND, &["plugin.toml"]);
    assert!(
        sync(&hub)
            .await
            .blocked_reason
            .unwrap()
            .contains("locally managed")
    );
    assert_eq!(install(&hub, None).await.status(), StatusCode::CONFLICT);
    let response = post(
        &hub,
        "/v1/vendor-sources/uninstall",
        json!({ "name": "codex", "uninstall_token": "unmanaged" }),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        fs::read_to_string(target.join("plugin.toml")).unwrap(),
        FIRST
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn concurrent_reload_and_uninstall_invalidate_downloading_update() {
    let fixture = Fixture::start().await;
    fixture.feed.offer("1.0.0", FIRST, &["plugin.toml"]);
    let hub = fixture.hub().await;
    let first = sync(&hub).await;
    let installed = outcome(install(&hub, first.install_token.as_deref()).await).await;
    fixture.feed.offer("2.0.0", SECOND, &["plugin.toml"]);
    let second = sync(&hub).await;
    fixture.feed.pause.store(true, Ordering::SeqCst);
    let (response, removed) = tokio::join!(install(&hub, second.install_token.as_deref()), async {
        tokio::time::timeout(Duration::from_secs(5), fixture.feed.started.notified())
            .await
            .unwrap();
        let refresh = post(&hub, "/v1/plugins/refresh?plugin=codex", json!({})).await;
        assert!(refresh.status().is_success(), "{:?}", refresh.text().await);
        let removed = outcome(
            post(
                &hub,
                "/v1/vendor-sources/uninstall",
                json!({
                    "name": "codex", "revision": installed.revision,
                }),
            )
            .await,
        )
        .await;
        fixture.feed.resume.notify_one();
        removed
    });
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(removed.current, VendorRelease::BuiltIn);
    assert_eq!(cli_origin(&hub).await, crossagents_plugins::BUILT_IN_ORIGIN);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn auto_trust_cannot_authorize_overwriting_legacy_local_changes() {
    let fixture = Fixture::start().await;
    let home = fixture.home.path();
    let path = home.join("plugins/legacy-driver");
    fs::create_dir_all(&path).unwrap();
    let manifest = r#"name = "legacy-driver"
protocol = "driver-rpc"
command = ["node", "driver.mjs"]
"#;
    fs::write(path.join("plugin.toml"), manifest).unwrap();
    fs::write(path.join("driver.mjs"), "// initially installed").unwrap();
    fs::write(
        path.join(SOURCE_MARKER_FILE),
        serde_json::to_vec(&json!({
            "source_id": "legacy", "version": "1.0.0", "installed_at": Utc::now(),
            "signature_verified": true,
        }))
        .unwrap(),
    )
    .unwrap();
    fixture.feed.offer_vendor(
        "legacy-driver",
        VendorCatalogKind::Vendor,
        "2.0.0",
        manifest,
        &["plugin.toml"],
    );
    let hub = fixture.hub_with(fixture.legacy_sources()).await;
    fs::write(path.join("driver.mjs"), "// local edit").unwrap();
    let approved = post(
        &hub,
        "/v1/plugins/legacy-driver/auto-trust",
        json!({ "auto_trust": true }),
    )
    .await;
    assert!(
        approved.status().is_success(),
        "{:?}",
        approved.text().await
    );
    let catalog: VendorSourcesResponse = post(&hub, "/v1/vendor-sources/sync", json!({}))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let entry = &catalog.entries[0];
    assert_eq!(
        entry.trust.as_ref().unwrap().status,
        PluginTrustStatus::Approved
    );
    assert!(
        entry
            .blocked_reason
            .as_deref()
            .unwrap()
            .contains("install fingerprint")
    );
    let update = post(
        &hub,
        "/v1/vendor-sources/install",
        json!({
            "source_id": "legacy", "name": "legacy-driver",
        }),
    )
    .await;
    assert_eq!(update.status(), StatusCode::CONFLICT);
    let uninstall = post(
        &hub,
        "/v1/vendor-sources/uninstall",
        json!({ "name": "legacy-driver", "uninstall_token": "unrecorded" }),
    )
    .await;
    assert_eq!(uninstall.status(), StatusCode::CONFLICT);
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), 0);
    assert_eq!(
        fs::read_to_string(path.join("driver.mjs")).unwrap(),
        "// local edit"
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn stale_uninstall_cannot_remove_a_replacement_from_another_source() {
    let fixture = Fixture::start().await;
    let home = fixture.home.path();
    let manifest = r#"name = "legacy-driver"
protocol = "driver-rpc"
command = ["node", "driver.mjs"]
"#;
    fixture.feed.offer_vendor(
        "legacy-driver",
        VendorCatalogKind::Vendor,
        "1.0.0",
        manifest,
        &["plugin.toml"],
    );
    let sources = ["source-a", "source-b"].map(|id| SourceConfig {
        id: id.into(),
        official: false,
        ..fixture.source.clone()
    });
    let sources = VendorSources::with_sources(home.to_path_buf(), sources.into());
    let hub = fixture.hub_with(sources).await;
    sync(&hub).await;

    let install = |source: &str| {
        post(
            &hub,
            "/v1/vendor-sources/install",
            json!({
                "source_id": source, "name": "legacy-driver",
            }),
        )
    };
    let uninstall = |request| post(&hub, "/v1/vendor-sources/uninstall", request);
    let a: VendorSourcesResponse = install("source-a")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let a = a.installed.unwrap().pop().unwrap();
    assert_eq!(a.source_id, "source-a");
    let request_a = json!({ "name": a.name, "uninstall_token": a.uninstall_token.unwrap() });
    assert!(uninstall(request_a.clone()).await.status().is_success());

    let b: VendorSourcesResponse = install("source-b")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let b = b.installed.unwrap().pop().unwrap();
    assert_eq!(b.source_id, "source-b");
    let request_b =
        json!({ "name": b.name, "uninstall_token": b.uninstall_token.as_deref().unwrap() });
    let approved = post(
        &hub,
        "/v1/plugins/legacy-driver/auto-trust",
        json!({ "auto_trust": true }),
    )
    .await;
    assert!(
        approved.status().is_success(),
        "{:?}",
        approved.text().await
    );
    let marker_path = home.join("plugins/legacy-driver").join(SOURCE_MARKER_FILE);
    let trust_path = home.join("plugins-trust.json");
    let marker = fs::read(&marker_path).unwrap();
    let trusted = fs::read(&trust_path).unwrap();
    let config = hub.runtime.plugins().config("legacy-driver").unwrap();
    assert_eq!(uninstall(request_a).await.status(), StatusCode::CONFLICT);
    assert_eq!(
        uninstall(json!({ "name": "legacy-driver" })).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(fs::read(&marker_path).unwrap(), marker);
    assert_eq!(fs::read(&trust_path).unwrap(), trusted);
    assert_eq!(
        hub.runtime.plugins().config("legacy-driver").unwrap(),
        config
    );
    assert!(uninstall(request_b.clone()).await.status().is_success());
    assert!(!hub.runtime.plugins().contains("legacy-driver"));

    install("source-b").await.error_for_status().unwrap();
    assert_eq!(uninstall(request_b).await.status(), StatusCode::CONFLICT);
    let local: VendorSourcesResponse = get_json(&hub, "/v1/vendor-sources").await;
    let replacement = local.installed.unwrap().pop().unwrap();
    assert_eq!(replacement.source_id, b.source_id);
    assert_eq!(replacement.version, b.version);
    assert_ne!(replacement.uninstall_token, b.uninstall_token);
    assert!(
        uninstall(json!({
            "name": replacement.name, "uninstall_token": replacement.uninstall_token,
        }))
        .await
        .status()
        .is_success()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn rollback_revision_rejects_a_different_signed_target() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub().await;
    let state = fixture.home.path().join("vendor-overlays/codex.json");
    let third = "name = 'codex'\nefforts = ['high', 'xhigh']\n";
    fixture.feed.offer("1.0.0", FIRST, &["plugin.toml"]);
    let v1 = sync(&hub).await;
    outcome(install(&hub, v1.install_token.as_deref()).await).await;
    let initial: Value = serde_json::from_slice(&fs::read(&state).unwrap()).unwrap();
    let first_dir = hub
        .runtime
        .plugins()
        .config("codex")
        .unwrap()
        .plugin_dir
        .unwrap();
    fixture.feed.offer("2.0.0", SECOND, &["plugin.toml"]);
    let v2 = sync(&hub).await;
    outcome(install(&hub, v2.install_token.as_deref()).await).await;
    fs::write(first_dir.join("hand-edit"), "keep this backup").unwrap();
    fixture.feed.offer("3.0.0", third, &["plugin.toml"]);
    let v3 = sync(&hub).await;
    let installed = outcome(install(&hub, v3.install_token.as_deref()).await).await;
    let catalog: VendorSourcesResponse = get_json(&hub, "/v1/vendor-sources").await;
    let local = catalog.codex_efforts.unwrap();
    assert_eq!(local.revision.as_deref(), Some(installed.revision.as_str()));
    assert_eq!(
        local.rollback_target,
        Some(VendorRelease::Official {
            version: "2.0.0".into()
        })
    );

    assert_eq!(
        fs::read_to_string(first_dir.join("hand-edit")).unwrap(),
        "keep this backup"
    );
    fs::remove_file(first_dir.join("hand-edit")).unwrap();
    let original = fs::read(&state).unwrap();
    let mut changed: Value = serde_json::from_slice(&original).unwrap();
    changed["previous"] = json!({ "Official": initial["active"] });
    let changed = serde_json::to_vec(&changed).unwrap();
    fs::write(&state, &changed).unwrap();
    assert_eq!(
        rollback(&hub, &installed.revision).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(fs::read(&state).unwrap(), changed);
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["high", "xhigh"]
    );
    fs::write(&state, original).unwrap();
    let reverted = outcome(rollback(&hub, &installed.revision).await).await;
    assert_eq!(
        reverted.current,
        VendorRelease::Official {
            version: "2.0.0".into()
        }
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn oversized_signed_version_preserves_the_pointer_and_maximum_versions_restart() {
    let fixture = Fixture::start().await;
    let state_path = fixture.home.path().join("vendor-overlays/codex.json");
    let max_version = |prefix: &str| {
        format!(
            "{prefix}{}",
            "a".repeat(official::MAX_VERSION_BYTES - prefix.len())
        )
    };
    let v1 = max_version("1.0.0+");
    let v2 = max_version("2.0.0+");
    let oversized = format!("2.0.0+{}", "a".repeat(4096));
    assert!(semver::Version::parse(&oversized).is_ok());
    fixture.feed.offer(&v1, FIRST, &["plugin.toml"]);
    let hub = fixture.hub().await;
    let initial = sync(&hub).await;
    let first = outcome(install(&hub, initial.install_token.as_deref()).await).await;
    let original = fs::read(&state_path).unwrap();
    let downloads = fixture.feed.downloads.load(Ordering::Relaxed);
    fixture.feed.offer(&oversized, SECOND, &["plugin.toml"]);
    let rejected = sync(&hub).await;
    assert!(rejected.install_token.is_none());
    assert!(rejected.blocked_reason.unwrap().contains("version exceeds"));
    assert_eq!(install(&hub, None).await.status(), StatusCode::CONFLICT);
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), downloads);
    assert_eq!(fs::read(&state_path).unwrap(), original);
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["low", "high"]
    );
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.hub().await;
    let local: VendorSourcesResponse = get_json(&hub, "/v1/vendor-sources").await;
    assert_eq!(local.codex_efforts.unwrap().current, first.current);
    fixture.feed.offer(&v2, SECOND, &["plugin.toml"]);
    let catalog = sync(&hub).await;
    let updated = outcome(install(&hub, catalog.install_token.as_deref()).await).await;
    let state: Value = serde_json::from_slice(&fs::read(&state_path).unwrap()).unwrap();
    assert_eq!(state["active"]["version"], v2);
    assert_eq!(state["high_water"]["version"], v2);
    assert_eq!(state["previous"]["Official"]["version"], v1);
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.hub().await;
    let local: VendorSourcesResponse = get_json(&hub, "/v1/vendor-sources").await;
    let local = local.codex_efforts.unwrap();
    assert_eq!(local.current, updated.current);
    assert_eq!(local.rollback_target, Some(first.current.clone()));
    let reverted = outcome(rollback(&hub, local.revision.as_deref().unwrap()).await).await;
    assert_eq!(reverted.current, first.current);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn oversized_legacy_marker_cannot_create_or_replace_a_plugin() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub_with(fixture.legacy_sources()).await;
    let manifest = r#"name = "legacy-driver"
protocol = "driver-rpc"
command = ["node", "driver.mjs"]
"#;
    let update = |version: &str| {
        fixture.feed.offer_vendor(
            "legacy-driver",
            VendorCatalogKind::Vendor,
            version,
            manifest,
            &["plugin.toml"],
        );
        sync(&hub)
    };
    let apply = || {
        post(
            &hub,
            "/v1/vendor-sources/install",
            json!({
                "source_id": "legacy", "name": "legacy-driver",
            }),
        )
    };
    let target = fixture.home.path().join("plugins/legacy-driver");
    update(&"a".repeat(9000)).await;
    assert_eq!(apply().await.status(), StatusCode::CONFLICT);
    assert!(!target.exists());
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), 0);

    update("1.0.0").await;
    let installed: VendorSourcesResponse = apply()
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let uninstall_token = installed.installed.as_ref().unwrap()[0]
        .uninstall_token
        .as_deref()
        .unwrap();
    let marker_path = target.join(SOURCE_MARKER_FILE);
    let installed = fs::read(&marker_path).unwrap();
    // The version itself fits. Its JSON encoding and the marker's other fields do not.
    update(&"\"".repeat(MAX_SOURCE_MARKER_BYTES / 2)).await;
    let result = apply().await;
    assert_eq!(result.status(), StatusCode::CONFLICT);
    assert!(
        result
            .text()
            .await
            .unwrap()
            .contains("source marker exceeds")
    );
    assert_eq!(fixture.feed.downloads.load(Ordering::Relaxed), 2);
    assert_eq!(fs::read(&marker_path).unwrap(), installed);
    assert_eq!(
        fs::read_to_string(target.join("plugin.toml")).unwrap(),
        manifest
    );
    assert!(
        post(
            &hub,
            "/v1/vendor-sources/uninstall",
            json!({ "name": "legacy-driver", "uninstall_token": uninstall_token })
        )
        .await
        .status()
        .is_success()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn damaged_active_release_recovers_previous_offline_during_startup() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub().await;
    let first = install_official(&fixture, &hub, "1.0.0", FIRST).await;
    let first_origin = cli_origin(&hub).await;
    let second = install_official(&fixture, &hub, "2.0.0", SECOND).await;
    let path = hub
        .runtime
        .plugins()
        .config("codex")
        .unwrap()
        .plugin_dir
        .unwrap();
    let manifest = path.join("plugin.toml");
    fs::write(&manifest, "damaged content").unwrap();
    fixture.server.abort();
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.hub().await;
    let offline = sync(&hub).await;
    assert_eq!(offline.current, first.current);
    assert_ne!(offline.revision.as_deref(), Some(second.revision.as_str()));
    assert!(offline.install_token.is_none() && offline.rollback_target.is_none());
    assert_eq!(
        rollback(&hub, &second.revision).await.status(),
        StatusCode::CONFLICT
    );
    assert_eq!(cli_origin(&hub).await, first_origin);
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["low", "high"]
    );
    assert_eq!(fs::read_to_string(&manifest).unwrap(), "damaged content");
    let state = fixture.sources().official_store().read().unwrap();
    assert_eq!(state.active.as_ref().unwrap().public(), first.current);
    assert_eq!(state.high_water.as_ref().unwrap().public(), second.current);
    assert_eq!(offline.revision.as_deref(), Some(state.token().as_str()));
    hub.shutdown();
    hub.wait().await.unwrap();

    let hub = fixture.hub().await;
    let restarted = local_codex(&hub).await;
    assert_eq!(restarted.current, first.current);
    assert_eq!(restarted.revision, offline.revision);
    assert_eq!(cli_origin(&hub).await, first_origin);
    assert_eq!(fs::read_to_string(manifest).unwrap(), "damaged content");
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn refresh_recovers_codex_and_uses_the_signed_floor_without_the_damaged_bundle() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub().await;
    let first = install_official(&fixture, &hub, "1.0.0", FIRST).await;
    let first_origin = cli_origin(&hub).await;
    let second = install_official(&fixture, &hub, "2.0.0", SECOND).await;
    let path = hub
        .runtime
        .plugins()
        .config("codex")
        .unwrap()
        .plugin_dir
        .unwrap();
    let manifest = path.join("plugin.toml");
    let marker = path.parent().unwrap().join(SOURCE_MARKER_FILE);
    let third = "name = 'codex'\nefforts = ['high', 'xhigh']\n";
    fixture.feed.offer("3.0.0", third, &["plugin.toml"]);
    let old_token = sync(&hub).await.install_token.unwrap();
    fs::write(&manifest, "damaged manifest").unwrap();
    fs::write(&marker, "damaged signature proof").unwrap();
    let refresh = post(&hub, "/v1/plugins/refresh?plugin=codex", json!({})).await;
    assert!(refresh.status().is_success(), "{:?}", refresh.text().await);

    let current = local_codex(&hub).await;
    assert_eq!(current.current, first.current);
    assert_ne!(current.revision.as_deref(), Some(second.revision.as_str()));
    assert_eq!(cli_origin(&hub).await, first_origin);
    assert_ne!(current.install_token.as_deref(), Some(old_token.as_str()));
    assert_eq!(
        install(&hub, Some(&old_token)).await.status(),
        StatusCode::CONFLICT
    );
    fixture.feed.offer("1.5.0", SECOND, &["plugin.toml"]);
    let downgrade = sync(&hub).await;
    assert!(downgrade.blocked_reason.unwrap().contains("downgrade"));
    assert!(downgrade.install_token.is_none());
    let updated = install_official(&fixture, &hub, "3.0.0", third).await;
    assert_eq!(updated.previous, first.current);
    assert_eq!(
        updated.current,
        VendorRelease::Official {
            version: "3.0.0".into()
        }
    );
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["high", "xhigh"]
    );
    assert_eq!(fs::read_to_string(manifest).unwrap(), "damaged manifest");
    assert_eq!(
        fs::read_to_string(marker).unwrap(),
        "damaged signature proof"
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn recovery_without_a_valid_backup_preserves_local_priority_and_falls_back_to_builtin() {
    let fixture = Fixture::start().await;
    let hub = fixture.hub().await;
    let baseline = hub.runtime.plugins().config("codex").unwrap().efforts;
    install_official(&fixture, &hub, "1.0.0", FIRST).await;
    let first = hub
        .runtime
        .plugins()
        .config("codex")
        .unwrap()
        .plugin_dir
        .unwrap()
        .join("plugin.toml");
    let second = install_official(&fixture, &hub, "2.0.0", SECOND).await;
    let latest = hub
        .runtime
        .plugins()
        .config("codex")
        .unwrap()
        .plugin_dir
        .unwrap()
        .join("plugin.toml");
    fs::write(&first, "damaged backup").unwrap();
    fs::write(&latest, "damaged active").unwrap();
    hub.shutdown();
    hub.wait().await.unwrap();

    let local_dir = fixture.home.path().join("plugins").join("codex");
    fs::create_dir_all(&local_dir).unwrap();
    let local_manifest = local_dir.join("plugin.toml");
    fs::write(&local_manifest, FIRST).unwrap();
    let hub = fixture.hub().await;
    let status = local_codex(&hub).await;
    assert_eq!(status.current, VendorRelease::Local);
    assert!(status.revision.is_none());
    assert!(status.blocked_reason.unwrap().contains("locally managed"));
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        ["low", "high"]
    );
    assert_eq!(cli_origin(&hub).await, local_manifest.display().to_string());
    let state = fixture.sources().official_store().read().unwrap();
    assert!(state.active.is_none() && state.previous.is_none());
    assert_eq!(state.high_water.unwrap().public(), second.current);
    assert_eq!(fs::read_to_string(&local_manifest).unwrap(), FIRST);
    hub.shutdown();
    hub.wait().await.unwrap();

    fs::remove_file(local_manifest).unwrap();
    fs::remove_dir(local_dir).unwrap();
    let hub = fixture.hub().await;
    let status = local_codex(&hub).await;
    assert_eq!(status.current, VendorRelease::BuiltIn);
    assert_ne!(status.revision.as_deref(), Some(second.revision.as_str()));
    assert_eq!(
        hub.runtime.plugins().config("codex").unwrap().efforts,
        baseline
    );
    assert_eq!(cli_origin(&hub).await, crossagents_plugins::BUILT_IN_ORIGIN);
    assert_eq!(fs::read_to_string(first).unwrap(), "damaged backup");
    assert_eq!(fs::read_to_string(latest).unwrap(), "damaged active");
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn failed_commit_and_corrupt_releases_preserve_active_and_block_bypass() {
    let fixture = Fixture::start().await;
    let sources = fixture.sources();
    let home = fixture.home.path();
    let official = sources.official_store();
    let trust = PluginTrust::with_official(home.to_path_buf(), BTreeMap::new(), official.clone());
    let registry = PluginRegistry::from_sources(&BTreeMap::new(), &[]);
    let store = Arc::new(SqliteStore::open_in_memory().await.unwrap());
    let bus = Arc::new(EventBus::new(store));
    let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));
    let apply = |token: String| {
        let sources = &sources;
        let trust = &trust;
        let registry = &registry;
        let accounts = &accounts;
        let bus = &bus;
        async move {
            sources
                .install(
                    "official",
                    "codex",
                    Some(&token),
                    trust,
                    registry,
                    accounts,
                    bus,
                )
                .await
        }
    };
    let offer = |version, manifest| {
        fixture.feed.offer(version, manifest, &["plugin.toml"]);
        sources.sync(None, &trust)
    };
    let first = offer("1.0.0", FIRST).await.unwrap().codex_efforts.unwrap();
    apply(first.install_token.unwrap()).await.unwrap();
    let old = registry.config("codex").unwrap().plugin_dir.unwrap();
    let second = offer("2.0.0", SECOND).await.unwrap().codex_efforts.unwrap();
    let token = second.install_token.unwrap();
    let release_count = || {
        fs::read_dir(home.join("vendor-overlays"))
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_type().unwrap().is_dir())
            .count()
    };
    for _ in 0..3 {
        official.fail_next_commit();
        assert!(
            apply(token.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("injected failure")
        );
        assert_eq!(release_count(), 1);
    }
    assert_eq!(
        registry.config("codex").unwrap().plugin_dir,
        Some(old.clone())
    );
    assert!(!home.join("plugins-trust.json").exists());
    let restart = PluginTrust::with_official(home.to_path_buf(), BTreeMap::new(), official.clone());
    let (initial, warnings) = restart.initial_scan();
    assert!(warnings.is_empty());
    assert_eq!(initial[0].2, old.join("plugin.toml"));

    let updated = apply(token).await.unwrap().operation.unwrap();
    let current = registry.config("codex").unwrap().plugin_dir.unwrap();
    let request = || RollbackVendorRequest {
        source_id: "official".into(),
        name: "codex".into(),
        revision: updated.revision.clone(),
    };
    fs::write(old.join("extra.toml"), "local addition").unwrap();
    let snapshot = sources.snapshot(&trust).codex_efforts.unwrap();
    assert!(snapshot.rollback_target.is_none());
    assert!(
        snapshot
            .rollback_blocked_reason
            .unwrap()
            .contains("only a regular plugin.toml")
    );
    assert!(
        sources
            .rollback(request(), &trust, &registry, &accounts, &bus)
            .await
            .is_err()
    );
    assert!(old.join("extra.toml").is_file());
    fs::remove_file(old.join("extra.toml")).unwrap();

    let proof = old.parent().unwrap().join(SOURCE_MARKER_FILE);
    let original = fs::read(&proof).unwrap();
    let mut corrupted: Proof = serde_json::from_slice(&original).unwrap();
    corrupted.signature = "invalid signature".into();
    fs::write(&proof, serde_json::to_vec(&corrupted).unwrap()).unwrap();
    assert!(
        sources
            .snapshot(&trust)
            .codex_efforts
            .unwrap()
            .rollback_blocked_reason
            .unwrap()
            .contains("signature verification failed")
    );
    assert!(
        sources
            .rollback(request(), &trust, &registry, &accounts, &bus)
            .await
            .is_err()
    );
    fs::write(proof, original).unwrap();

    fs::write(current.join("plugin.toml"), FIRST).unwrap();
    assert!(
        sources
            .rollback(request(), &trust, &registry, &accounts, &bus)
            .await
            .is_err()
    );
    assert_eq!(
        registry.config("codex").unwrap().efforts,
        ["minimal", "medium", "xhigh"]
    );
    let pointer = home.join("vendor-overlays/codex.json");
    let original = fs::read(&pointer).unwrap();
    official.fail_next_commit();
    let (_, warnings) = trust.apply_reload(&registry, &accounts);
    assert!(
        warnings
            .iter()
            .any(|warning| warning.contains("injected failure"))
    );
    assert_eq!(fs::read(&pointer).unwrap(), original);
    assert_eq!(
        registry.config("codex").unwrap().efforts,
        ["minimal", "medium", "xhigh"]
    );
    fs::write(current.join("plugin.toml"), SECOND).unwrap();
    sources
        .rollback(request(), &trust, &registry, &accounts, &bus)
        .await
        .unwrap();
    let lower = offer("1.1.0", SECOND).await.unwrap().codex_efforts.unwrap();
    assert!(lower.blocked_reason.unwrap().contains("downgrade"));
    let substituted = offer("2.0.0", FIRST).await.unwrap().codex_efforts.unwrap();
    assert!(
        substituted
            .blocked_reason
            .unwrap()
            .contains("different signed content")
    );

    for _ in 0..3 {
        let status = offer("2.0.0", SECOND).await.unwrap().codex_efforts.unwrap();
        let installed = apply(status.install_token.unwrap())
            .await
            .unwrap()
            .operation
            .unwrap();
        assert_eq!(
            registry.config("codex").unwrap().plugin_dir.as_ref(),
            Some(&current)
        );
        let status = sources
            .uninstall(
                "codex",
                Some(&installed.revision),
                None,
                &trust,
                &registry,
                &accounts,
                &bus,
            )
            .await
            .unwrap();
        assert_eq!(status.operation.unwrap().current, VendorRelease::BuiltIn);
        assert_eq!(release_count(), 1);
    }

    let highest = official.read().unwrap().high_water.unwrap();
    assert_eq!(
        official.verify(&highest).unwrap().2,
        current.join("plugin.toml")
    );
}
