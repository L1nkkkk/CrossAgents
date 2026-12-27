use super::super::super::live::TurnEvents;
use super::*;
use crossagents_api_types::SendMessageResponse;
use crossagents_core::{EgressPolicy, EventKind, StopReason};
use std::path::Path;

#[test]
#[ignore = "build crossagents-mock-agent first"]
fn isolated_model_processes() {
    let exe = std::env::current_exe().unwrap();
    let mock = exe.parent().unwrap().parent().unwrap().join(format!(
        "crossagents-mock-agent{}",
        std::env::consts::EXE_SUFFIX
    ));
    assert!(
        mock.is_file(),
        "Missing {}. Build the mock first with `cargo build -p crossagents-mock-agent -j 4` through the same executor and target directory (see scripts/live-models.md).",
        mock.display()
    );
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../scripts/live-models.mjs");
    assert!(
        std::process::Command::new("node")
            .arg(script)
            .arg(exe)
            .arg(mock)
            .status()
            .unwrap()
            .success()
    );
}

async fn account(home: &Path, hub: &crate::RunningHub, id: &str, data: Value) {
    let dir = home.join(id);
    fs::create_dir(&dir).unwrap();
    fs::write(
        dir.join("auth.json"),
        r#"{"OPENAI_API_KEY":"temporary-test-key"}"#,
    )
    .unwrap();
    fs::write(dir.join("mock-list.json"), json!({"data":data}).to_string()).unwrap();
    fs::write(dir.join("mock-models.jsonl"), []).unwrap();
    post(
        hub,
        "/v1/accounts",
        json!({"id":id,"provider":"codex","home":dir}),
    )
    .await
    .error_for_status()
    .unwrap();
}

async fn publish(f: &Fixture, hub: &crate::RunningHub, label: &str, v: &str) {
    let dir = Path::new(label);
    *f.feed.body.lock().unwrap() = (
        fs::read(dir.join("index.json")).unwrap(),
        fs::read_to_string(dir.join("index.json.sig")).unwrap(),
        fs::read_to_string(dir.join(format!("overlays/models/v1/codex/{v}/models.json"))).unwrap(),
    );
    let sync = synced(hub).await;
    assert!(sync.entries.iter().any(|e| e.name == "qoder-cn"));
    let token = row(&sync).status.install_token.as_deref().unwrap();
    let response = apply(hub, token).await;
    let code = response.status();
    let text = response.text().await.unwrap();
    assert_eq!(code, StatusCode::OK, "{text}");
    let result: VendorSourcesResponse = serde_json::from_str(&text).unwrap();
    assert_eq!(row(&result).status.current, version(v));
    if label == "B" {
        assert_eq!(
            row(&result).changes.as_ref().unwrap().removed,
            ["demo-a", "demo-old"]
        );
    }
}

async fn inspect(hub: &crate::RunningHub, stage: &str, root: &Path) {
    use crossagents_plugins::model_overlay::{MergeInputs, ModelScope, merge_models};
    let b = stage == "B";
    let base = stage == "builtin";
    let sources: VendorSourcesResponse = get_json(hub, LIST).await;
    // Exercise the same verified publication without any discovery evidence.
    let snapshot = hub.runtime.plugins().model_snapshot("codex").unwrap();
    let fallback = merge_models(
        snapshot.data.as_deref(),
        ModelScope {
            plugin: "codex".into(),
            driver: "codex-native".into(),
            account: None,
            node: None,
            revision: snapshot.revision.clone(),
        },
        &MergeInputs::default(),
    )
    .unwrap();
    let demo: Vec<_> = fallback
        .models()
        .map(|m| m.info.id.as_str())
        .filter(|id| id.starts_with("demo-"))
        .collect();
    assert_eq!(
        demo,
        if base {
            vec![]
        } else if b {
            vec!["demo-b"]
        } else {
            vec!["demo-a", "demo-old"]
        }
    );
    if base {
        assert!(
            sources
                .model_overlays_v1
                .as_ref()
                .is_none_or(|rows| rows.iter().all(|r| r.name != "codex"))
        );
    } else {
        let status = &row(&sources).status;
        assert_eq!(status.current, version(if b { "2.0.0" } else { "1.0.0" }));
        assert!(sources.entries.iter().any(|v| v.name == "qoder-cn"));
        if stage == "restart" {
            assert!(status.install_token.is_none());
        }
    }
    let main: Vec<ModelInfo> = get_json(hub, "/v1/accounts/primary/models").await;
    let limited: Vec<ModelInfo> = get_json(hub, "/v1/accounts/limited/models").await;
    let plugins: ListPluginsResponse = get_json(hub, "/v1/plugins").await;
    for p in &plugins.plugins {
        if let Some(path) = p.cli.as_ref().and_then(|c| c.path.as_deref()) {
            assert!(Path::new(path).starts_with(root), "{} {path}", p.name);
        }
    }
    let codex = plugins.plugins.iter().find(|p| p.name == "codex").unwrap();
    let ordinary = plugins
        .plugins
        .iter()
        .find(|p| p.name == "qoder-cn")
        .unwrap();
    assert!(ordinary.model_details.is_none());
    let ordinary_state = json!([ordinary.models, ordinary.efforts]);
    if base {
        fs::write("ordinary.json", ordinary_state.to_string()).unwrap();
    }
    assert_eq!(
        ordinary_state.to_string(),
        fs::read_to_string("ordinary.json").unwrap()
    );
    println!(
        "{stage} plugins={:?} primary={} limited={} qoder-cn unchanged",
        codex.models,
        json!(main),
        json!(limited)
    );
    let ids: Vec<_> = main.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        if b {
            vec!["demo-b"]
        } else {
            vec!["demo-a", "demo-b"]
        }
    );
    assert_eq!(codex.models, ids);
    assert_eq!(limited.len(), if b { 0 } else { 1 });
    if !b {
        assert_eq!(limited[0].id, "demo-a");
        assert_eq!(limited[0].efforts, Some(vec![]));
        let other = &main[1];
        assert!(other.aliases.is_none() && other.image.is_none() && other.context_window.is_none());
        if base {
            assert!(other.efforts.is_none());
        } else {
            assert_eq!(other.efforts.as_ref().unwrap(), &["low", "medium", "high"]);
        }
    }
    let m = &main[0];
    if base {
        assert!(
            m.aliases.is_none()
                && m.image.is_none()
                && m.context_window.is_none()
                && m.efforts.is_none()
        );
        return;
    }
    assert_eq!(m.aliases.as_ref().unwrap(), &["demo-fast"]);
    assert_eq!(m.image, Some(!b));
    assert_eq!(m.context_window, Some(if b { 128000 } else { 64000 }));
    assert_eq!(
        m.efforts.as_ref().unwrap(),
        &if b {
            vec!["medium"]
        } else {
            vec!["low", "high"]
        }
    );
    if b {
        for (id, model) in [
            ("limited", "demo-fast"),
            ("primary", "demo-a"),
            ("primary", "demo-old"),
        ] {
            assert!(create(hub, id, model, "").await.status().is_client_error());
        }
    } else {
        assert_eq!(limited[0].image, m.image);
        assert_eq!(limited[0].context_window, m.context_window);
        assert!(
            create(hub, "limited", "demo-fast", "high")
                .await
                .status()
                .is_client_error()
        );
    }
}

async fn send(
    hub: &crate::RunningHub,
    home: &Path,
    model: &str,
    text: &str,
) -> (TurnEvents, SendMessageResponse) {
    let effort = if model == "demo-a" { "high" } else { "medium" };
    let agent:Agent=post(hub,"/v1/agents",json!({"plugin":"codex","model":"demo-fast","role":"worker","cwd":home,"config":{"account":"primary","effort":effort}})).await.error_for_status().unwrap().json().await.unwrap();
    assert_eq!(agent.model.as_deref(), Some(model));
    let events = TurnEvents {
        agent: agent.id,
        rx: hub.bus.subscribe(),
        seen: vec![],
    };
    let sent = post(
        hub,
        &format!("/v1/agents/{}/messages", agent.id),
        json!({"text":text}),
    )
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    (events, sent)
}

fn has_echo(output: &str, model: &str, effort: &str) -> bool {
    output.contains(&format!("echo(model={model},effort={effort}):"))
}

#[test]
fn echo_rejects_wrong_or_missing_effort_for_the_right_model() {
    let expected = |output| has_echo(output, "demo-a", "high");
    assert!(expected("echo(model=demo-a,effort=high): probe"));
    assert!(!expected("echo(model=demo-a,effort=medium): probe"));
    assert!(!expected("echo(model=demo-a,effort=): probe"));
    assert!(!expected("echo(model=demo-b,effort=high): probe"));
}

async fn finish(
    events: &mut TurnEvents,
    sent: SendMessageResponse,
    model: &str,
    effort: &str,
) -> String {
    let end = events
        .until("EndTurn", |k| {
            matches!(k, EventKind::AgentTurnCompleted { .. })
        })
        .await;
    assert!(
        matches!(end,EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if *message_id==sent.message_id),
        "{end:?}"
    );
    let mut starts = vec![];
    let mut sessions = vec![];
    let mut output = String::new();
    for kind in &events.seen {
        match kind {
            EventKind::AgentTurnStarted { message_id, .. } => starts.push(*message_id),
            EventKind::AgentSessionStarted { session_id, .. } => sessions.push(session_id.clone()),
            EventKind::AgentOutput { text, .. } => output.push_str(text),
            _ => {}
        }
    }
    assert_eq!(starts, [sent.message_id]);
    assert_eq!(sessions.len(), 1);
    assert!(
        has_echo(&output, model, effort),
        "expected {model}/{effort}, got {output}"
    );
    println!(
        "agent={} message={} EndTurn {output}",
        events.agent, sent.message_id
    );
    sessions.pop().unwrap()
}

fn wire(home: &Path, thread: &str, model: &str) -> u64 {
    let log = fs::read_to_string(home.join("primary/mock-models.jsonl")).unwrap();
    let rows: Vec<Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let turns: Vec<_> = rows
        .iter()
        .filter(|r| r["method"] == "turn/start" && r["params"]["threadId"] == thread)
        .collect();
    assert_eq!(turns.len(), 1, "{log}");
    let t = turns[0];
    let i = rows.iter().position(|r| r == t).unwrap();
    let start = &rows[i - 1];
    assert_eq!(start["method"], "thread/start");
    assert_eq!(start["pid"], t["pid"]);
    assert_eq!(start["params"]["model"], model);
    // A first turn may inherit thread/start. finish also checks the CLI's effective model.
    let explicit = t["params"].get("model");
    if let Some(value) = explicit {
        assert_eq!(value, model);
    }
    println!("thread={thread} thread/start={model} turn/start model={explicit:?}");
    t["pid"].as_u64().unwrap()
}

async fn probe(hub: &crate::RunningHub, home: &Path, model: &str, effort: &str) {
    let (mut events, sent) = send(hub, home, model, "probe").await;
    let thread = finish(&mut events, sent, model, effort).await;
    wire(home, &thread, model);
}

#[tokio::test]
#[ignore = "child of scripts/live-models.mjs"]
async fn isolated_model_child() {
    let Some(phase) = std::env::var_os("LIVE_PHASE") else {
        // A broad --ignored filter can select this entry outside the Node harness.
        return;
    };
    let phase = phase.into_string().expect("invalid LIVE_PHASE");
    let root = std::env::current_dir().unwrap();
    assert_eq!(std::env::var_os("PATH").unwrap(), root.as_os_str());
    let mut f = Fixture::start().await;
    let restart = phase == "restart";
    let home = if restart {
        f.server.abort();
        assert!((&mut f.server).await.unwrap_err().is_cancelled());
        f.source.url = fs::read_to_string("offline.url").unwrap();
        PathBuf::from(fs::read_to_string("switch.ok").unwrap())
    } else {
        assert_eq!(phase, "switch");
        fs::write("offline.url", &f.source.url).unwrap();
        f.home.disable_cleanup(true);
        f.home.path().to_owned()
    };
    assert!(home.starts_with(&root));
    f.source.public_key = Some(fs::read_to_string("test.pub").unwrap());
    let mut config = f.config();
    config.paths = crate::Paths::new(&home);
    config
        .egress_by_provider
        .insert("codex".into(), EgressPolicy::AllowDirect);
    config.codex_usage_url = Some(f.source.url.clone());
    let mock = PathBuf::from(std::env::var_os("LIVE_MOCK").unwrap());
    assert!(mock.starts_with(&root));
    config.plugins.get_mut("codex").unwrap().native_command =
        vec![mock.display().to_string(), "app-server".into()];
    assert!(!config.detect_accounts && !config.probe_defaults);
    for (name, p) in &config.plugins {
        if name != "codex" {
            assert_eq!(
                Path::new(&p.native_command[0]),
                f.home.path().join("no-real-cli")
            );
        }
    }
    let sources = VendorSources::with_sources(home.clone(), vec![f.source.clone()]);
    if restart {
        // with_sources injects the test key but skips the display cache read in load().
        let mut state = sources.state.lock().unwrap();
        state.cache = load_cache(&home, &state.sources);
    }
    let hub = crate::start_with_sources(config, sources).await.unwrap();
    println!(
        "{phase} Hub pid={} addr={} home={} source={} probe_defaults=false detect_accounts=false PATH=temp only",
        std::process::id(),
        hub.addr,
        home.display(),
        f.source.url
    );
    if restart {
        inspect(&hub, "restart", &root).await;
        probe(&hub, &home, "demo-a", "high").await;
    } else {
        account(
            &home,
            &hub,
            "primary",
            json!([{"id":"demo-a"},{"id":"demo-b"}]),
        )
        .await;
        account(
            &home,
            &hub,
            "limited",
            json!([{"id":"demo-a","supportedReasoningEfforts":[]}]),
        )
        .await;
        inspect(&hub, "builtin", &root).await;
        publish(&f, &hub, "A", "1.0.0").await;
        inspect(&hub, "A", &root).await;
        let (mut events, sent) = send(&hub, &home, "demo-a", "long [checkpoints]").await;
        let identity = events.checkpoint(0).await;
        probe(&hub, &home, "demo-a", "high").await;
        let gate = |n| fs::write(home.join(format!("primary/checkpoint-{n}")), []).unwrap();
        publish(&f, &hub, "B", "2.0.0").await;
        inspect(&hub, "B", &root).await;
        probe(&hub, &home, "demo-b", "medium").await;
        gate(0);
        assert_eq!(events.checkpoint(1).await, identity);
        f.server.abort();
        assert!((&mut f.server).await.unwrap_err().is_cancelled());
        let local: VendorSourcesResponse = get_json(&hub, LIST).await;
        let status = &row(&local).status;
        assert_eq!(status.rollback_target, Some(version("1.0.0")));
        let result = outcome(revert(&hub, status.revision.as_deref().unwrap()).await).await;
        assert_eq!(result.current, version("1.0.0"));
        inspect(&hub, "rollback", &root).await;
        probe(&hub, &home, "demo-a", "high").await;
        gate(1);
        assert_eq!(events.checkpoint(2).await, identity);
        gate(2);
        let thread = finish(&mut events, sent, "demo-a", "high").await;
        let pid = wire(&home, &thread, "demo-a");
        assert!(identity.starts_with(&format!("pid={pid} thread={thread} turn=turn-{pid}-")));
    }
    hub.shutdown();
    hub.wait().await.unwrap();
    fs::write(format!("{phase}.ok"), home.to_str().unwrap()).unwrap();
}
