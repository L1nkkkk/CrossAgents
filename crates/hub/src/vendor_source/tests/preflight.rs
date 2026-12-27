use super::*;
use crossagents_api_types::PluginTrustStatus;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::Notify;

const SOURCE_ID: &str = "test-source";
const VENDOR_NAME: &str = "test-vendor";
const PLUGIN_TOML: &str =
    "name = \"test-vendor\"\nprotocol = \"driver-rpc\"\ncommand = [\"node\", \"driver.mjs\"]\n";

fn config() -> SourceConfig {
    SourceConfig {
        id: SOURCE_ID.into(),
        name: "Test source".into(),
        url: "https://example.test/index.json".into(),
        mirrors: Vec::new(),
        public_key: None,
        enabled: true,
        official: false,
    }
}

fn source_request(src: &SourceConfig) -> SaveVendorSourceRequest {
    SaveVendorSourceRequest {
        id: src.id.clone(),
        name: src.name.clone(),
        url: src.url.clone(),
        mirrors: src.mirrors.clone(),
        public_key: src.public_key.clone(),
        enabled: src.enabled,
    }
}

fn index(version: &str, required: Option<&str>) -> VendorIndex {
    VendorIndex {
        schema: 1,
        generated_at: None,
        vendors: vec![VendorIndexEntry {
            name: VENDOR_NAME.into(),
            version: version.into(),
            display_name: None,
            description: None,
            kind: VendorCatalogKind::Vendor,
            min_hub_version: required.map(str::to_owned),
            files: vec![VendorIndexFile {
                path: "plugin.toml".into(),
                url: "plugin.toml".into(),
                sha256: sha256_hex(PLUGIN_TOML.as_bytes()),
            }],
        }],
    }
}

fn fake_proof() -> std::sync::Arc<Proof> {
    std::sync::Arc::new(Proof {
        index: String::new(),
        signature: String::new(),
    })
}

fn synced(sources: &VendorSources, src: &SourceConfig, required: Option<&str>) {
    let mut state = sources.state.lock().unwrap();
    let sync_id = Uuid::new_v4();
    state.begin_sync(&src.id, sync_id);
    assert!(state.finish_sync(
        &src.id,
        sync_id,
        Ok((
            Url::parse(&src.url).unwrap(),
            index("1.0.0", required),
            src.public_key.as_ref().map(|_| fake_proof())
        )),
    ));
}

fn install_error(sources: &VendorSources) -> String {
    sources
        .prepare_install(SOURCE_ID, VENDOR_NAME)
        .err()
        .unwrap()
        .to_string()
}

#[test]
fn minimum_version_uses_semver_precedence() {
    for (current, required) in [
        ("1.10.0", None),
        ("1.10.0", Some("1.10.0")),
        ("1.10.0", Some("1.9.99")),
        ("1.10.0+local", Some("1.10.0+official")),
        ("1.10.0", Some("1.10.0-rc.1")),
        ("1.10.0-rc.11", Some("1.10.0-rc.2")),
    ] {
        assert!(
            check_hub_version(required, current).is_ok(),
            "{current} {required:?}"
        );
    }
    for (current, required, reason) in [
        ("1.9.99", "1.10.0", "requires Hub"),
        ("1.10.0-rc.1", "1.10.0", "requires Hub"),
        ("1.10.0", "v1.9.0", "invalid min_hub_version"),
        ("1.10.0", "1.9", "invalid min_hub_version"),
        ("1.10.0", "", "invalid min_hub_version"),
    ] {
        let err = check_hub_version(Some(required), current).unwrap_err();
        assert!(
            err.contains(reason) && err.contains(required) && err.contains(current),
            "{err}"
        );
    }
}

#[test]
fn persisted_flags_and_modified_catalog_never_authorize_an_install() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, public_key) = make_minisign_keypair(12);
    let mut signed = config();
    signed.public_key = Some(public_key);
    let source_configs = [
        signed,
        SourceConfig {
            id: "unsigned".into(),
            ..config()
        },
    ];
    fs::write(
        dir.path().join(SOURCES_FILE),
        serde_json::to_vec(&source_configs).unwrap(),
    )
    .unwrap();
    let tampered = serde_json::json!({
        "signature_verified": true,
        "fetched_from": "https://changed.test/index.json",
        "current": {"signature_verified": true},
        "vendors": index("99.0.0", None).vendors,
    });
    let cache = BTreeMap::from([(SOURCE_ID, &tampered), ("unsigned", &tampered)]);
    fs::write(
        dir.path().join(CACHE_FILE),
        serde_json::to_vec(&cache).unwrap(),
    )
    .unwrap();

    let sources = VendorSources::load(dir.path().to_path_buf());
    let trust = PluginTrust::load(dir.path().to_path_buf(), BTreeMap::new());
    let snapshot = sources.snapshot(&trust);
    assert_eq!(snapshot.entries.len(), 2);
    assert!(
        snapshot
            .sources
            .iter()
            .all(|source| !source.signature_verified)
    );
    for entry in snapshot.entries {
        assert!(!entry.signature_verified);
        let reason = entry.blocked_reason.unwrap();
        assert!(reason.contains("needs a successful sync"), "{reason}");
        let err = sources
            .prepare_install(&entry.source_id, &entry.name)
            .err()
            .unwrap();
        assert!(err.to_string().contains(&reason));
    }
}

#[test]
fn official_origin_and_key_are_pinned_and_custom_flags_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, public_key) = make_minisign_keypair(12);
    let impersonator = SourceConfig {
        official: true,
        mirrors: vec!["https://custom.test/index.json".into()],
        public_key: Some(public_key),
        enabled: false,
        ..config()
    };
    let modified_official = SourceConfig {
        id: OFFICIAL_SOURCE_ID.into(),
        ..impersonator.clone()
    };
    let configs = [&impersonator, &modified_official, &modified_official];
    fs::write(
        dir.path().join(SOURCES_FILE),
        serde_json::to_vec(&configs).unwrap(),
    )
    .unwrap();
    let sources = VendorSources::load(dir.path().to_path_buf());
    let trust = PluginTrust::load(dir.path().to_path_buf(), BTreeMap::new());
    let mut req = source_request(&modified_official);
    req.enabled = true;
    sources.save_source(req, &trust).unwrap();

    let state = sources.state.lock().unwrap();
    assert_eq!(state.sources.len(), 2);
    assert_eq!(
        state.source(OFFICIAL_SOURCE_ID).unwrap(),
        &SourceConfig::official_default()
    );
    assert_eq!(
        state.source(SOURCE_ID).unwrap(),
        &SourceConfig {
            official: false,
            ..impersonator
        }
    );
}

#[test]
fn source_changes_invalidate_synced_and_in_flight_catalogs() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, first_key) = make_minisign_keypair(12);
    let (_, _, next_key) = make_minisign_keypair(13);
    let src = SourceConfig {
        public_key: Some(first_key),
        ..config()
    };
    let sources = VendorSources::with_sources(dir.path().to_path_buf(), vec![src.clone()]);
    let trust = PluginTrust::load(dir.path().to_path_buf(), BTreeMap::new());

    for edited in [
        SourceConfig {
            enabled: false,
            ..src.clone()
        },
        SourceConfig {
            url: "https://moved.test/index.json".into(),
            ..src.clone()
        },
        SourceConfig {
            public_key: Some(next_key.clone()),
            ..src.clone()
        },
        SourceConfig {
            mirrors: vec!["https://mirror.test/index.json".into()],
            ..src.clone()
        },
    ] {
        synced(&sources, &src, None);
        assert!(sources.prepare_install(SOURCE_ID, VENDOR_NAME).is_ok());
        let snapshot = sources
            .save_source(source_request(&edited), &trust)
            .unwrap();
        assert!(!snapshot.sources[0].signature_verified);
        if edited.enabled {
            assert!(install_error(&sources).contains("needs a successful sync"));
        } else {
            assert!(install_error(&sources).contains("is disabled"));
        }
        sources.save_source(source_request(&src), &trust).unwrap();
        assert!(install_error(&sources).contains("needs a successful sync"));
    }

    let pending = Uuid::new_v4();
    sources.state.lock().unwrap().begin_sync(SOURCE_ID, pending);
    sources.remove_source(SOURCE_ID, &trust).unwrap();
    assert!(matches!(
        sources.prepare_install(SOURCE_ID, VENDOR_NAME),
        Err(CoreError::NotFound { .. })
    ));
    sources.save_source(source_request(&src), &trust).unwrap();
    assert!(!sources.state.lock().unwrap().finish_sync(
        SOURCE_ID,
        pending,
        Ok((
            Url::parse(&src.url).unwrap(),
            index("2.0.0", None),
            Some(fake_proof())
        )),
    ));
    assert!(install_error(&sources).contains("needs a successful sync"));
}

#[test]
fn newer_sync_failure_blocks_old_success_and_a_subsequent_sync_invalidates_old_plans() {
    let dir = tempfile::tempdir().unwrap();
    let (_, _, public_key) = make_minisign_keypair(16);
    let src = SourceConfig {
        public_key: Some(public_key),
        ..config()
    };
    let sources = VendorSources::with_sources(dir.path().to_path_buf(), vec![src.clone()]);
    let trust = PluginTrust::load(dir.path().to_path_buf(), BTreeMap::new());
    synced(&sources, &src, None);
    let plan = sources.prepare_install(SOURCE_ID, VENDOR_NAME).unwrap();
    let older = Uuid::new_v4();
    let newer = Uuid::new_v4();
    {
        let mut state = sources.state.lock().unwrap();
        state.begin_sync(SOURCE_ID, older);
        state.begin_sync(SOURCE_ID, newer);
        assert!(state.finish_sync(SOURCE_ID, newer, Err(anyhow!("server unavailable"))));
        assert!(!state.finish_sync(
            SOURCE_ID,
            older,
            Ok((
                Url::parse(&src.url).unwrap(),
                index("2.0.0", None),
                Some(fake_proof())
            )),
        ));
    }
    let snapshot = sources.snapshot(&trust);
    assert_eq!(snapshot.entries[0].version, "1.0.0");
    assert!(!snapshot.entries[0].signature_verified);
    assert!(!snapshot.sources[0].signature_verified);
    let reason = snapshot.entries[0].blocked_reason.as_deref().unwrap();
    assert!(reason.contains("server unavailable"));
    assert!(install_error(&sources).contains(reason));

    synced(&sources, &src, None);
    let err = sources
        .with_current_install(&plan, || -> Result<(), CoreError> {
            panic!("must not switch using an older sync")
        })
        .unwrap_err();
    assert!(err.to_string().contains("changed since install preflight"));
}

#[tokio::test]
async fn install_preflight_blocks_downloads_and_preserves_unsigned_approval() {
    let index_body = Arc::new(Mutex::new(
        serde_json::to_string(&index("1.0.0", Some("9999.0.0"))).unwrap(),
    ));
    let downloads = Arc::new(AtomicUsize::new(0));
    let pause_download = Arc::new(AtomicBool::new(false));
    let started_download = Arc::new(Notify::new());
    let resume_download = Arc::new(Notify::new());
    let app = Router::new()
        .route(
            "/index.json",
            get({
                let index_body = index_body.clone();
                move || async move { index_body.lock().unwrap().clone() }
            }),
        )
        .route(
            "/plugin.toml",
            get({
                let downloads = downloads.clone();
                let pause_download = pause_download.clone();
                let started_download = started_download.clone();
                let resume_download = resume_download.clone();
                move || async move {
                    downloads.fetch_add(1, Ordering::Relaxed);
                    if pause_download.swap(false, Ordering::Relaxed) {
                        started_download.notify_one();
                        resume_download.notified().await;
                    }
                    PLUGIN_TOML
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().to_path_buf();
    let src = SourceConfig {
        url: format!("http://{address}/index.json"),
        ..config()
    };
    let sources = VendorSources::with_sources(home.clone(), vec![src]);
    let trust = PluginTrust::load(home.clone(), BTreeMap::new());
    let registry = PluginRegistry::from_sources(&BTreeMap::new(), &[]);
    let store: Arc<dyn crossagents_core::Store> =
        Arc::new(SqliteStore::open_in_memory().await.unwrap());
    let bus = Arc::new(EventBus::new(store));
    let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));
    let install = || {
        sources.install(
            SOURCE_ID,
            VENDOR_NAME,
            None,
            &trust,
            &registry,
            &accounts,
            &bus,
        )
    };

    let snapshot = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    let reason = snapshot.entries[0].blocked_reason.as_deref().unwrap();
    assert!(reason.contains("9999.0.0") && reason.contains(crate::VERSION));
    assert!(install().await.unwrap_err().to_string().contains(reason));
    assert_eq!(downloads.load(Ordering::Relaxed), 0);
    assert!(!home.join("plugins").exists());

    *index_body.lock().unwrap() = serde_json::to_string(&index("1.0.0", Some("1.0"))).unwrap();
    let snapshot = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    let reason = snapshot.entries[0].blocked_reason.as_deref().unwrap();
    assert!(reason.contains("invalid min_hub_version") && reason.contains(crate::VERSION));
    assert!(install().await.unwrap_err().to_string().contains(reason));
    assert_eq!(downloads.load(Ordering::Relaxed), 0);

    let mut vendor_index = index("1.0.0", None);
    let builtin_overlay = VendorIndexEntry {
        name: "qoder-cn".into(),
        kind: VendorCatalogKind::Overlay,
        ..vendor_index.vendors[0].clone()
    };
    vendor_index.vendors.push(builtin_overlay);
    *index_body.lock().unwrap() = serde_json::to_string(&vendor_index).unwrap();
    let snapshot = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    assert!(snapshot.entries[0].blocked_reason.is_none());
    let reason = snapshot.entries[1].blocked_reason.as_deref().unwrap();
    assert!(reason.contains("overriding built-in vendor"));
    let err = sources
        .prepare_install(SOURCE_ID, "qoder-cn")
        .err()
        .unwrap();
    assert!(err.to_string().contains(reason));

    pause_download.store(true, Ordering::Relaxed);
    let (stale_install, ()) = tokio::join!(install(), async {
        tokio::time::timeout(Duration::from_secs(5), started_download.notified())
            .await
            .unwrap();
        sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
        resume_download.notify_one();
    });
    assert!(
        stale_install
            .unwrap_err()
            .to_string()
            .contains("changed since install preflight")
    );
    assert!(!home.join("plugins").exists());

    let installed = install().await.unwrap();
    let entry = &installed.entries[0];
    assert_eq!(entry.installed_version.as_deref(), Some("1.0.0"));
    assert_eq!(
        entry.trust.as_ref().unwrap().status,
        PluginTrustStatus::Pending
    );
    assert!(!registry.contains(VENDOR_NAME));

    *index_body.lock().unwrap() = serde_json::to_string(&index("2.0.0", None)).unwrap();
    let snapshot = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    let reason = snapshot.entries[0].blocked_reason.as_deref().unwrap();
    assert!(reason.contains("replacing it requires a verified index signature"));
    assert!(install().await.unwrap_err().to_string().contains(reason));
    assert_eq!(downloads.load(Ordering::Relaxed), 2);
    assert_eq!(
        scan_installed_markers(&home.join("plugins"))[VENDOR_NAME].version,
        "1.0.0"
    );
}

#[test]
fn relative_downloads_use_the_index_directory_but_local_paths_cannot_escape() {
    let base = Url::parse("https://example.test/overlays/catalog/index.json").unwrap();
    let mut catalog = index("1.0.0", None);
    let mut dirty = Vec::new();
    for (path, url) in [
        ("plugin.toml", "../codex/1.0.0/plugin.toml"),
        ("plugin.toml", "%2e%2E/models/v1/claude/plugin.toml"),
        ("plugin.toml", ".%2e/codex/1.0.0/plugin.toml"),
        ("../plugin.toml", "../../vendors/test/plugin.toml"),
    ] {
        let file = &mut catalog.vendors[0].files[0];
        file.path = path.into();
        file.url = url.into();
        assert!(parse_index(&serde_json::to_vec(&catalog).unwrap(), false, &base).is_err());
        dirty.push(catalog.vendors[0].clone());
    }
    let mut safe = index("1.0.0", None).vendors.remove(0);
    safe.files[0].url = "../../vendors/test/plugin.toml".into();
    dirty.push(safe.clone());
    let dir = tempfile::tempdir().unwrap();
    let sources = [SourceConfig {
        url: base.into(),
        ..config()
    }];
    let path = dir.path().join(CACHE_FILE);
    fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({
            "test-source": {
                "vendors": dirty,
                "fetched_from": "https://example.test/index.json",
                "display_base": "https://example.test/index.json"
            }
        }))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        load_cache(dir.path(), &sources)[SOURCE_ID].vendors,
        [safe.clone()]
    );
    let repaired: BTreeMap<String, CachedSource> =
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(repaired[SOURCE_ID].vendors, [safe]);
}

#[tokio::test]
async fn ordinary_parent_urls_survive_sync_downgrade_restart_and_install() {
    let (key, key_id, public_key) = make_minisign_keypair(73);
    const QODER: &str = "name = \"qoder-cn\"\napi_host = \"patched.example.test\"\n";
    let mut catalog = index("1.0.0", None);
    let mut qoder = catalog.vendors[0].clone();
    qoder.name = "qoder-cn".into();
    qoder.kind = VendorCatalogKind::Overlay;
    qoder.files[0].url = "../vendors/qoder-cn/plugin.toml".into();
    qoder.files[0].sha256 = sha256_hex(QODER.as_bytes());
    catalog.vendors.push(qoder);
    let bytes = serde_json::to_vec(&catalog).unwrap();
    let sig = sign_minisign(&key, key_id, &bytes, true);
    let app = Router::new()
        .route("/catalog/index.json", get(move || async move { bytes }))
        .route("/catalog/index.json.sig", get(move || async move { sig }))
        .route("/catalog/plugin.toml", get(|| async { PLUGIN_TOML }))
        .route("/vendors/qoder-cn/plugin.toml", get(|| async { QODER }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let server = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async { stopped.await.unwrap() })
            .await
            .unwrap()
    });

    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().to_path_buf();
    let source = SourceConfig {
        url: format!("http://{addr}/catalog/index.json"),
        public_key: Some(public_key),
        ..config()
    };
    let trust = PluginTrust::load(home.clone(), BTreeMap::new());
    let sources = VendorSources::with_sources(home.clone(), vec![source.clone()]);
    let synced = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    assert!(synced.sources[0].signature_verified);
    assert_eq!(synced.entries.len(), 2);
    let old: BTreeMap<String, CachedSource> =
        serde_json::from_slice(&fs::read(home.join(CACHE_FILE)).unwrap()).unwrap();
    assert_eq!(old[SOURCE_ID].vendors, catalog.vendors);
    drop(sources);
    let restarted = VendorSources::load(home.clone());
    assert_eq!(restarted.snapshot(&trust).entries.len(), 2);
    assert!(restarted.prepare_install(SOURCE_ID, "qoder-cn").is_err());
    restarted.sync(Some(SOURCE_ID), &trust).await.unwrap();
    let registry = PluginRegistry::from_sources(&BTreeMap::new(), &[]);
    let bus = Arc::new(EventBus::new(Arc::new(
        SqliteStore::open_in_memory().await.unwrap(),
    )));
    let accounts = Arc::new(Accounts::new(bus.clone(), vec![], home.join("accounts")));
    for (name, expected) in [("qoder-cn", QODER), (VENDOR_NAME, PLUGIN_TOML)] {
        restarted
            .install(SOURCE_ID, name, None, &trust, &registry, &accounts, &bus)
            .await
            .unwrap();
        assert_eq!(
            fs::read_to_string(home.join("plugins").join(name).join("plugin.toml")).unwrap(),
            expected
        );
    }

    // The missing primary would put both relative URLs under overlays/models.
    // The actual mirror is safe. Old Hubs must not rebase its URLs on the primary.
    let mirror_home = tempfile::tempdir().unwrap();
    let home = mirror_home.path().to_path_buf();
    let trust = PluginTrust::load(home.clone(), BTreeMap::new());
    let mirrored = SourceConfig {
        url: format!("http://{addr}/overlays/models/catalog/index.json"),
        mirrors: vec![source.url.clone()],
        ..source
    };
    let sources = VendorSources::with_sources(home.clone(), vec![mirrored]);
    let synced = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    assert!(synced.sources[0].signature_verified);
    assert_eq!(synced.entries.len(), 2);
    let plan = sources.prepare_install(SOURCE_ID, "qoder-cn").unwrap();
    assert_eq!(plan.base_url().path(), "/catalog/index.json");
    assert_eq!(plan.entry().files[0].url, "../vendors/qoder-cn/plugin.toml");
    let mut expected = catalog.vendors;
    expected[0].files[0].url = format!("http://{addr}/catalog/plugin.toml");
    expected[1].files[0].url = format!("http://{addr}/vendors/qoder-cn/plugin.toml");
    let check_legacy = || {
        let old: BTreeMap<String, CachedSource> =
            serde_json::from_slice(&fs::read(home.join(CACHE_FILE)).unwrap()).unwrap();
        assert_eq!(old[SOURCE_ID].vendors, expected);
        assert!(old[SOURCE_ID].current.is_none());
        assert!(old[SOURCE_ID].display_base.is_none());
    };
    check_legacy();

    stop.send(()).unwrap();
    server.await.unwrap();
    let offline = sources.sync(Some(SOURCE_ID), &trust).await.unwrap();
    assert!(offline.sources[0].last_error.is_some());
    assert!(!offline.sources[0].signature_verified);
    assert_eq!(offline.entries.len(), 2);
    assert!(sources.with_current_install(&plan, || Ok(())).is_err());
    check_legacy();
    let restarted = VendorSources::load(home.clone());
    assert_eq!(restarted.snapshot(&trust).entries.len(), 2);
    assert_eq!(
        restarted.state.lock().unwrap().cache[SOURCE_ID].vendors,
        expected
    );
    for name in [VENDOR_NAME, "qoder-cn"] {
        assert!(sources.prepare_install(SOURCE_ID, name).is_err());
        assert!(restarted.prepare_install(SOURCE_ID, name).is_err());
    }
}

#[test]
fn repairs_downgrade_cache_without_granting_an_install_or_hiding_qoder() {
    let dir = tempfile::tempdir().unwrap();
    let mut qoder = index("1.0.0", None).vendors.remove(0);
    qoder.name = "qoder-cn".into();
    qoder.files[0].url = "qoder-cn/plugin.toml".into();
    let mut polluted = vec![qoder.clone()];
    for (name, path, url) in [
        ("codex", "plugin.toml", "plugin.toml"),
        ("models:codex", "plugin.toml", "plugin.toml"),
        ("claude", "models.json", "x.json"),
        (
            "parent",
            "plugin.toml",
            "overlays/tmp/../codex/1.0.0/plugin.toml",
        ),
        (
            "encoded",
            "plugin.toml",
            "overlays/tmp/%2E%2e/models/v1/plugin.toml",
        ),
        (
            "spoof",
            "plugin.toml",
            "overlays/models/v1/claude/1.0.0/plugin.toml",
        ),
        (
            "renamed",
            "plugin.toml",
            "https://example.test/overlays/codex/1.0.0/plugin.toml",
        ),
        (
            "payload",
            "plugin.toml",
            "https://example.test/other/models.json?x=1",
        ),
    ] {
        let mut item = qoder.clone();
        item.name = name.into();
        item.files[0].path = path.into();
        item.files[0].url = url.into();
        polluted.push(item);
    }
    let path = dir.path().join(CACHE_FILE);
    fs::write(
        &path,
        serde_json::to_vec(&serde_json::json!({
            "official":{"vendors":polluted, "signature_verified":true, "model_overlays_v1":[{}]}
        }))
        .unwrap(),
    )
    .unwrap();
    let home = dir.path().to_path_buf();
    let sources = VendorSources::load(home.clone());
    let trust = PluginTrust::load(home, BTreeMap::new());
    let snapshot = sources.snapshot(&trust);
    assert_eq!(snapshot.entries.len(), 1);
    assert_eq!(snapshot.entries[0].name, "qoder-cn");
    assert!(
        sources
            .prepare_install(OFFICIAL_SOURCE_ID, "qoder-cn")
            .is_err()
    );
    let raw = fs::read_to_string(path).unwrap();
    assert!(!raw.contains("models") && !raw.contains("codex"));
    let legacy: BTreeMap<String, CachedSource> = serde_json::from_str(&raw).unwrap();
    sources
        .save_cache(
            &BTreeMap::from([(
                OFFICIAL_SOURCE_ID.into(),
                CachedSource {
                    vendors: polluted,
                    ..Default::default()
                },
            )]),
            &[SourceConfig::official_default()],
        )
        .unwrap();
    let saved: BTreeMap<String, CachedSource> =
        serde_json::from_slice(&fs::read(dir.path().join(CACHE_FILE)).unwrap()).unwrap();
    assert_eq!(saved["official"].vendors, legacy["official"].vendors);
    assert_eq!(legacy["official"].vendors, [qoder]);
    assert!(legacy["official"].current.is_none());
}
