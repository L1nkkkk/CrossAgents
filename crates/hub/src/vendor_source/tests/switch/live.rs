use super::*;
use crossagents_api_types::SendMessageResponse;
use crossagents_core::{Agent, AgentId, AgentStatus, EgressPolicy, Event, EventKind, StopReason};
use crossagents_plugins::PluginConfig;
use std::path::Path;
use tokio::sync::broadcast;

const PACKAGES: [(&str, &str, &[&str]); 2] = [
    ("1.0.0", include_str!("fixtures/a.toml"), &["low", "high"]),
    (
        "2.0.0",
        include_str!("fixtures/b.toml"),
        &["minimal", "medium", "xhigh"],
    ),
];
const BUILT_IN_EFFORTS: &[&str] = &["low", "medium", "high"];
const AGENT: &str = "/v1/agents/live-codex";

async fn start_mock_hub(fixture: &Fixture, mock: &Path) -> crate::RunningHub {
    let mut config = crate::HubConfig::new(crate::Paths::new(fixture.home.path()), 0);
    config
        .egress_by_provider
        .insert("codex".into(), EgressPolicy::AllowDirect);
    config.codex_usage_url = Some(fixture.source.url.clone());
    config.plugins.insert(
        "codex".into(),
        PluginConfig {
            native_command: vec![mock.to_str().unwrap().to_owned(), "app-server".into()],
            ..PluginConfig::default()
        },
    );
    crate::start_with_sources(config, fixture.sources())
        .await
        .unwrap()
}

async fn assert_efforts(hub: &crate::RunningHub, stage: &str, expected: &[&str]) {
    let list: ListPluginsResponse = get_json(hub, "/v1/plugins").await;
    let codex = list.plugins.iter().find(|p| p.name == "codex").unwrap();
    assert_eq!(codex.efforts, expected, "{stage}");
    println!(
        "{stage}: GET /v1/plugins returned efforts={:?}",
        codex.efforts
    );
}

fn export_package(fixture: &Fixture, root: &Path, version: &str) {
    let dir = root.join(version);
    std::fs::create_dir(&dir).unwrap();
    let (index, signature, manifest) = &*fixture.feed.body.lock().unwrap();
    std::fs::write(dir.join("index.json"), index).unwrap();
    std::fs::write(dir.join("index.json.sig"), signature).unwrap();
    let payload = if fixture.home.path().join("test.pub").exists() {
        dir.join("overlays/codex").join(version).join("plugin.toml")
    } else {
        dir.join("plugin.toml")
    };
    std::fs::create_dir_all(payload.parent().unwrap()).unwrap();
    std::fs::write(payload, manifest).unwrap();
    std::fs::write(
        dir.join("minisign.pub"),
        fixture.source.public_key.as_ref().unwrap(),
    )
    .unwrap();
}

async fn install_live(
    fixture: &Fixture,
    hub: &crate::RunningHub,
    version: &str,
    manifest: &str,
) -> VendorSwitchOutcome {
    let root = fixture.home.path();
    if !root.join("test.pub").exists() {
        return install_official(fixture, hub, version, manifest).await;
    }
    let dir = root.join(version);
    let index = std::fs::read(dir.join("index.json")).unwrap();
    let legacy: VendorIndex = serde_json::from_slice(&index).unwrap();
    assert!(legacy.vendors.iter().all(|v| v.name != "codex"));
    *fixture.feed.body.lock().unwrap() = (
        index,
        std::fs::read_to_string(dir.join("index.json.sig")).unwrap(),
        std::fs::read_to_string(dir.join("overlays/codex").join(version).join("plugin.toml"))
            .unwrap(),
    );
    let catalog = sync(hub).await;
    let cache = load_cache(root, &load_sources(root));
    assert_eq!(cache[OFFICIAL_SOURCE_ID].vendors, legacy.vendors);
    println!(
        "signed overlay {version}, legacy vendors: {:?}",
        legacy.vendors.iter().map(|v| &v.name).collect::<Vec<_>>()
    );
    outcome(install(hub, catalog.install_token.as_deref()).await).await
}

pub(super) struct TurnEvents {
    pub(super) agent: AgentId,
    pub(super) rx: broadcast::Receiver<Event>,
    pub(super) seen: Vec<EventKind>,
}

impl TurnEvents {
    pub(super) async fn until(
        &mut self,
        label: &str,
        predicate: impl Fn(&EventKind) -> bool,
    ) -> &EventKind {
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let kind = self.rx.recv().await.unwrap().kind;
                assert!(!matches!(
                    kind,
                    EventKind::HubStarted { .. } | EventKind::HubStopping
                ));
                if kind.agent_id() != Some(self.agent) {
                    continue;
                }
                assert!(
                    !matches!(
                        kind,
                        EventKind::AgentError { .. }
                            | EventKind::AgentExited { .. }
                            | EventKind::AgentAdopted { .. }
                    ),
                    "{label}: {kind:?}"
                );
                let matched = predicate(&kind);
                assert!(
                    matched || !matches!(kind, EventKind::AgentTurnCompleted { .. }),
                    "turn completed before {label}: {kind:?}"
                );
                self.seen.push(kind);
                if matched {
                    return;
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {label}; events: {:?}", self.seen));
        self.seen.last().unwrap()
    }

    pub(super) async fn checkpoint(&mut self, step: usize) -> String {
        let prefix = format!("checkpoint={step} ");
        let EventKind::AgentOutput { text, .. } = self
            .until(
                &prefix,
                |k| matches!(k, EventKind::AgentOutput { text, .. } if text.contains(&prefix)),
            )
            .await
        else {
            unreachable!()
        };
        let identity = text
            .lines()
            .find_map(|line| line.strip_prefix(&prefix))
            .unwrap()
            .to_owned();
        println!("agent={} {prefix}{identity}", self.agent);
        identity
    }
}

#[tokio::test]
#[ignore = "requires the crossagents-mock-agent binary; see docs/CODEX-EFFORTS-UPDATE.md"]
async fn signed_codex_overlay_keeps_one_live_turn_through_update_and_offline_rollback() {
    let mock =
        std::fs::canonicalize(std::env::var_os("CROSSAGENTS_LIVE_MOCK_CODEX").expect(
            "set CROSSAGENTS_LIVE_MOCK_CODEX to the built crossagents-mock-agent executable",
        ))
        .unwrap();
    let export_dir = std::env::var_os("CROSSAGENTS_LIVE_BUNDLE_OUTPUT").map(PathBuf::from);
    let mut fixture = Fixture::start().await;
    if let Some(dir) = std::env::var_os("CROSSAGENTS_TEST_VENDOR_DIR") {
        let script =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/codex-overlay-fixture.mjs");
        assert!(
            std::process::Command::new("node")
                .arg(script)
                .arg(dir)
                .arg(fixture.home.path())
                .arg(crate::VERSION)
                .status()
                .unwrap()
                .success()
        );
        fixture.source.public_key =
            Some(std::fs::read_to_string(fixture.home.path().join("test.pub")).unwrap());
    }
    let hub = start_mock_hub(&fixture, &mock).await;
    let shutdown = hub.shutdown_token();
    let driver = hub.runtime.plugins().local_driver("codex", None).unwrap();
    println!("Hub pid={} addr={}", std::process::id(), hub.addr);

    let (version_a, manifest_a, efforts_a) = PACKAGES[0];
    let (version_b, manifest_b, efforts_b) = PACKAGES[1];
    let release_a = VendorRelease::Official {
        version: version_a.into(),
    };
    let release_b = VendorRelease::Official {
        version: version_b.into(),
    };
    assert_efforts(&hub, "built-in baseline", BUILT_IN_EFFORTS).await;
    let first = install_live(&fixture, &hub, version_a, manifest_a).await;
    assert_eq!(first.current, release_a);
    assert_eq!(first.previous, VendorRelease::BuiltIn);
    assert_efforts(&hub, "first A install", efforts_a).await;
    let built_in = outcome(rollback(&hub, &first.revision).await).await;
    assert_eq!(built_in.current, VendorRelease::BuiltIn);
    assert_efforts(&hub, "first rollback to built-in", BUILT_IN_EFFORTS).await;
    let a = install_live(&fixture, &hub, version_a, manifest_a).await;
    assert_eq!(a.current, release_a);
    if let Some(dir) = &export_dir {
        export_package(&fixture, dir, version_a);
    }

    let account_home = fixture.home.path().join("mock-account");
    std::fs::create_dir(&account_home).unwrap();
    let account = post(
        &hub,
        "/v1/accounts",
        json!({
            "id": "isolated-codex", "provider": "codex", "home": account_home,
        }),
    )
    .await;
    assert_eq!(
        account.status(),
        StatusCode::CREATED,
        "{}",
        account.text().await.unwrap()
    );
    let created = post(
        &hub,
        "/v1/agents",
        json!({
            "name": "live-codex", "plugin": "codex", "model": "mock-codex", "role": "worker",
            "cwd": fixture.home.path(), "config": {"account": "isolated-codex", "effort": "high"},
        }),
    )
    .await;
    assert_eq!(
        created.status(),
        StatusCode::CREATED,
        "{}",
        created.text().await.unwrap()
    );
    let agent: Agent = created.json().await.unwrap();
    let mut events = TurnEvents {
        agent: agent.id,
        rx: hub.bus.subscribe(),
        seen: Vec::new(),
    };
    let input = "live-switch [checkpoints]";
    let accepted = post(&hub, &format!("{AGENT}/messages"), json!({"text": input})).await;
    assert_eq!(
        accepted.status(),
        StatusCode::ACCEPTED,
        "{}",
        accepted.text().await.unwrap()
    );
    let sent: SendMessageResponse = accepted.json().await.unwrap();
    let identity = events.checkpoint(0).await;
    assert_running(&hub, agent.id, "A", efforts_a).await;

    let b = install_live(&fixture, &hub, version_b, manifest_b).await;
    assert_eq!(b.current, release_b);
    assert_eq!(b.previous, release_a);
    if let Some(dir) = &export_dir {
        export_package(&fixture, dir, version_b);
    }
    assert_running(&hub, agent.id, "B", efforts_b).await;
    std::fs::write(account_home.join("checkpoint-0"), []).unwrap();
    assert_eq!(events.checkpoint(1).await, identity);

    fixture.server.abort();
    assert!((&mut fixture.server).await.unwrap_err().is_cancelled());
    let local = local_codex(&hub).await;
    assert_eq!(local.current, release_b);
    assert_eq!(local.rollback_target, Some(release_a.clone()));
    let reverted = outcome(rollback(&hub, local.revision.as_deref().unwrap()).await).await;
    assert_eq!(reverted.current, release_a);
    assert_running(&hub, agent.id, "A after offline rollback", efforts_a).await;
    std::fs::write(account_home.join("checkpoint-1"), []).unwrap();
    assert_eq!(events.checkpoint(2).await, identity);
    std::fs::write(account_home.join("checkpoint-2"), []).unwrap();

    let end = events
        .until("normal turn completion", |kind| {
            matches!(kind, EventKind::AgentTurnCompleted { .. })
        })
        .await;
    assert!(
        matches!(end, EventKind::AgentTurnCompleted { message_id, stop_reason: StopReason::EndTurn, .. }
        if *message_id == sent.message_id),
        "{end:?}"
    );
    let sessions: Vec<_> = events
        .seen
        .iter()
        .filter_map(|kind| match kind {
            EventKind::AgentSessionStarted { session_id, .. } => Some(session_id.as_str()),
            _ => None,
        })
        .collect();
    let starts: Vec<_> = events
        .seen
        .iter()
        .filter_map(|kind| match kind {
            EventKind::AgentTurnStarted { message_id, .. } => Some(*message_id),
            _ => None,
        })
        .collect();
    let output: String = events
        .seen
        .iter()
        .filter_map(|kind| match kind {
            EventKind::AgentOutput { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(starts, [sent.message_id]);
    assert_eq!(sessions.len(), 1, "{sessions:?}");
    let (pid, ids) = identity
        .strip_prefix("pid=")
        .unwrap()
        .split_once(" thread=")
        .unwrap();
    let (thread, turn) = ids.split_once(" turn=").unwrap();
    assert!(pid.parse::<u32>().unwrap() > 0);
    assert_eq!(sessions, [thread]);
    assert!(turn.starts_with(&format!("turn-{pid}-")), "{identity}");
    assert!(
        output.contains(&format!("echo(model=mock-codex,effort=high): {input}")),
        "{output}"
    );
    assert!(Arc::ptr_eq(
        &driver,
        &hub.runtime.plugins().local_driver("codex", None).unwrap()
    ));
    assert!(!shutdown.is_cancelled());
    println!(
        "message={} completed EndTurn in the original session",
        sent.message_id
    );

    hub.shutdown();
    hub.wait().await.unwrap();
    let restarted = start_mock_hub(&fixture, &mock).await;
    let status = local_codex(&restarted).await;
    assert_eq!(status.current, release_a);
    assert!(status.install_token.is_none());
    assert!(status.rollback_target.is_none());
    assert_efforts(
        &restarted,
        "A after Hub restart with source still offline",
        efforts_a,
    )
    .await;
    restarted.shutdown();
    restarted.wait().await.unwrap();
}

async fn assert_running(hub: &crate::RunningHub, id: AgentId, stage: &str, efforts: &[&str]) {
    assert_efforts(hub, stage, efforts).await;
    let agent: Agent = get_json(hub, AGENT).await;
    assert_eq!(agent.id, id, "{stage}");
    assert_eq!(agent.status, AgentStatus::Running, "{stage}");
}
