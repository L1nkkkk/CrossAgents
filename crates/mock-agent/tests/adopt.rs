//! Agents outlive the hub (docs/PROCESS-SUPERVISION.md): a restarted hub takes over the
//! codex app-server left running in its runtime host, the turn that was running finishes,
//! and the same process serves the next turn. A host that died meanwhile is not taken
//! over: its turn is closed as `interrupted`.

mod common;
#[path = "adopt/images.rs"]
mod images;
#[path = "adopt/lifecycle.rs"]
mod lifecycle;

use std::time::Duration;

use common::{MOCK_AGENT, TestHub, crossagents_hub_bin, hub_permit, mock_plugins, wait_limit};
use crossagents_api_types::{Event, EventKind, StopReason};
use crossagents_core::DriverKind;
use crossagents_hub::{HubConfig, Paths};
use crossagents_plugins::PluginConfig;
use serde_json::{Value, json};

fn isolate(config: &mut HubConfig) {
    config.probe_defaults = false;
    config.codex_usage_url = Some("http://127.0.0.1:1/unused".into());
    for (name, _) in crossagents_plugins::builtin::all() {
        config
            .plugins
            .entry(name.clone())
            .or_default()
            .native_command = vec![config.paths.home.join("no-real-cli").display().to_string()];
    }
}

fn config(paths: &Paths, builtin_node: bool) -> HubConfig {
    let mut config = HubConfig::new(paths.clone(), 0);
    config.plugins = mock_plugins();
    config.detect_accounts = false;
    isolate(&mut config);
    config.egress_default = Some(crossagents_core::EgressPolicy::AllowDirect);
    config.plugins.insert(
        "codex".into(),
        PluginConfig {
            driver: Some(DriverKind::CODEX_NATIVE),
            native_command: vec![MOCK_AGENT.into(), "app-server".into()],
            ..PluginConfig::default()
        },
    );
    // Claude Code and CodeBuddy speak the same stream-json protocol; the drivers differ in
    // flags, environment and how they hand the process over.
    for (plugin, driver) in [
        ("claude", DriverKind::CLAUDE_NATIVE),
        ("codebuddy", DriverKind::CODEBUDDY_NATIVE),
    ] {
        config.plugins.insert(
            plugin.into(),
            PluginConfig {
                driver: Some(driver),
                native_command: vec![MOCK_AGENT.into(), "stream-json".into()],
                models: vec![format!("mock-{plugin}")],
                ..PluginConfig::default()
            },
        );
    }
    // No collaboration tools: nothing here calls them.
    config.mcp_command = Some(Vec::new());
    // The hub runs its own node or drives the drivers directly (B1.2); each scenario runs both ways.
    config.builtin_node = builtin_node;
    config.runtime_host = Some(vec![
        crossagents_hub_bin().display().to_string(),
        "runtime-host".into(),
    ]);
    config
}

async fn start(home: tempfile::TempDir, builtin_node: bool) -> TestHub {
    let paths = Paths::new(home.path());
    let permit = hub_permit().await;
    let hub = crossagents_hub::start(config(&paths, builtin_node))
        .await
        .unwrap();
    let base = format!("http://{}", hub.addr);
    TestHub {
        hub,
        client: reqwest::Client::new(),
        base,
        paths,
        home,
        permit,
    }
}

/// Stops the hub, leaving agents in runtime hosts running; returns the home.
async fn leave(t: TestHub) -> tempfile::TempDir {
    t.hub.shutdown();
    t.hub.wait().await.unwrap();
    t.home
}

/// Every event so far.
async fn history(t: &TestHub) -> Vec<Event> {
    let text = t
        .get("/v1/events?since=0&follow=false")
        .await
        .text()
        .await
        .unwrap();
    text.lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .filter_map(|d| serde_json::from_str(d.trim_start()).ok())
        .collect()
}

fn pid_in(output: &str) -> String {
    output
        .split("pid=")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .unwrap_or_else(|| panic!("no pid in {output}"))
        .to_owned()
}

async fn add_codex(t: &TestHub) {
    add(t, "cx", "codex", "mock-codex").await;
}

async fn add(t: &TestHub, name: &str, plugin: &str, model: &str) {
    let resp = t
        .post(
            "/v1/agents",
            json!({ "name": name, "plugin": plugin, "model": model, "role": "worker",
                    "cwd": t.home.path().display().to_string(),
                    "config": { "proxy": "direct" } }),
        )
        .await;
    assert_eq!(resp.status(), 201, "{}", resp.text().await.unwrap());
}

/// Runtime host settings are process-wide: these tests take turns.
static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// Each scenario runs with the hub's built-in node on (the default) and off (B1.2): the
// same takeover must work either way.

#[tokio::test]
async fn a_restarted_hub_takes_over_running_agents() {
    takes_over(
        "codex",
        "mock-codex",
        "echo(model=mock-codex,effort=medium): [sleep 6000] long",
        true,
    )
    .await;
}

#[tokio::test]
async fn a_restarted_hub_takes_over_running_agents_without_the_built_in_node() {
    takes_over(
        "codex",
        "mock-codex",
        "echo(model=mock-codex,effort=medium): [sleep 6000] long",
        false,
    )
    .await;
}

#[tokio::test]
async fn a_restarted_hub_takes_over_claude_code() {
    takes_over(
        "claude",
        "mock-claude",
        "echo(model=mock-claude): [sleep 6000] long",
        true,
    )
    .await;
}

#[tokio::test]
async fn a_restarted_hub_takes_over_claude_code_without_the_built_in_node() {
    takes_over(
        "claude",
        "mock-claude",
        "echo(model=mock-claude): [sleep 6000] long",
        false,
    )
    .await;
}

#[tokio::test]
async fn a_restarted_hub_takes_over_codebuddy() {
    takes_over(
        "codebuddy",
        "mock-codebuddy",
        "echo(model=mock-codebuddy): [sleep 6000] long",
        true,
    )
    .await;
}

#[tokio::test]
async fn a_restarted_hub_takes_over_codebuddy_without_the_built_in_node() {
    takes_over(
        "codebuddy",
        "mock-codebuddy",
        "echo(model=mock-codebuddy): [sleep 6000] long",
        false,
    )
    .await;
}

#[tokio::test]
async fn a_turn_whose_host_died_is_interrupted() {
    host_died_is_interrupted(true).await;
}

#[tokio::test]
async fn a_turn_whose_host_died_is_interrupted_without_the_built_in_node() {
    host_died_is_interrupted(false).await;
}

/// A hub stops while the agent's long turn runs; the next hub takes the process over, the
/// turn ends there with the answer `echo`, and the same process serves the next turn.
async fn takes_over(plugin: &str, model: &str, echo: &str, builtin_node: bool) {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), builtin_node).await;
    if plugin == "codex" {
        test_login(&t).await;
    }
    let name = "worker";
    add(&t, name, plugin, model).await;

    let mut w = t.watch().await;
    t.send(name, "[pid]").await;
    w.until("first turn", |e| {
        matches!(e.kind, EventKind::AgentTurnCompleted { .. })
    })
    .await;
    let pid = pid_in(&w.output());

    // A long turn is running when the hub goes.
    let sent = t.send(name, "[sleep 6000] long").await;
    let long: crossagents_api_types::MessageId =
        serde_json::from_value(sent["message_id"].clone()).unwrap();
    w.until("long turn started", |e| {
        matches!(&e.kind, EventKind::AgentTurnStarted { message_id, .. } if *message_id == long)
    })
    .await;
    let runtimes = t.paths.runtimes();
    let home = leave(t).await;
    assert_eq!(
        crossagents_drivers::host::records(&runtimes).len(),
        1,
        "the {plugin} process's host keeps running"
    );

    // The next hub takes it over; the long turn ends there.
    let t = start(home, builtin_node).await;
    let agent: Value = t
        .get(&format!("/v1/agents/{name}"))
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(agent["status"], "running", "{agent}");
    let deadline = std::time::Instant::now() + wait_limit();
    let (events, completed) = loop {
        let events = history(&t).await;
        let completed = events.iter().find_map(|e| match &e.kind {
            EventKind::AgentTurnCompleted {
                message_id,
                stop_reason,
                ..
            } if *message_id == long => Some(*stop_reason),
            _ => None,
        });
        if completed.is_some() {
            break (events, completed);
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the long turn did not end"
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    assert_eq!(completed, Some(StopReason::EndTurn));
    assert!(
        events
            .iter()
            .any(|e| matches!(&e.kind, EventKind::AgentAdopted { message_id, .. } if *message_id == Some(long)))
    );
    let output: String = events
        .iter()
        .filter_map(|e| match &e.kind {
            EventKind::AgentOutput { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert!(output.contains(echo), "{output}");

    // Same process for the next turn.
    let mut w = t.watch().await;
    t.send(name, "[pid]").await;
    w.until("turn after takeover", |e| {
        matches!(e.kind, EventKind::AgentTurnCompleted { .. })
    })
    .await;
    assert_eq!(pid_in(&w.output()), pid);

    // Stopping with the agents ends the host too.
    let resp = t.post("/v1/shutdown?stop_agents=true", json!({})).await;
    assert_eq!(resp.status(), 202);
    let runtimes = t.paths.runtimes();
    t.hub.wait().await.unwrap();
    let deadline = std::time::Instant::now() + wait_limit();
    while !crossagents_drivers::host::records(&runtimes).is_empty() {
        assert!(std::time::Instant::now() < deadline, "host still running");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn host_died_is_interrupted(builtin_node: bool) {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), builtin_node).await;
    test_login(&t).await;
    add_codex(&t).await;
    let mut w = t.watch().await;
    let sent = t.send("cx", "[slow]").await;
    let slow: crossagents_api_types::MessageId =
        serde_json::from_value(sent["message_id"].clone()).unwrap();
    w.until("slow turn started", |e| {
        matches!(&e.kind, EventKind::AgentTurnStarted { message_id, .. } if *message_id == slow)
    })
    .await;
    let runtimes = t.paths.runtimes();
    let home = leave(t).await;

    // The host is killed from outside while no hub is there.
    let records = crossagents_drivers::host::records(&runtimes);
    assert_eq!(records.len(), 1);
    kill(records[0].host_pid);
    if let Some(pid) = records[0].child_pid {
        kill(pid);
    }
    tokio::time::sleep(Duration::from_millis(500)).await;

    let t = start(home, builtin_node).await;
    let events = history(&t).await;
    let completed = events.iter().find_map(|e| match &e.kind {
        EventKind::AgentTurnCompleted {
            message_id,
            stop_reason,
            ..
        } if *message_id == slow => Some(*stop_reason),
        _ => None,
    });
    assert_eq!(completed, Some(StopReason::Interrupted));
    let agent: Value = t.get("/v1/agents/cx").await.json().await.unwrap();
    assert_eq!(agent["status"], "stopped", "{agent}");
    assert!(crossagents_drivers::host::records(&runtimes).is_empty());

    // The agent works again: it resumes its thread in a new process.
    let mut w = t.watch().await;
    t.send("cx", "again").await;
    let done = w
        .until("turn after the loss", |e| {
            matches!(e.kind, EventKind::AgentTurnCompleted { .. })
        })
        .await;
    assert!(matches!(
        done.kind,
        EventKind::AgentTurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    ));
    let resp = t.post("/v1/shutdown?stop_agents=true", json!({})).await;
    assert_eq!(resp.status(), 202);
    t.hub.wait().await.unwrap();
    let deadline = std::time::Instant::now() + wait_limit();
    while !crossagents_drivers::host::records(&runtimes).is_empty() {
        assert!(std::time::Instant::now() < deadline, "host still running");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn kill(pid: u32) {
    let status = if cfg!(windows) {
        std::process::Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
    } else {
        std::process::Command::new("kill")
            .args(["-KILL", &pid.to_string()])
            .status()
    };
    let _ = status;
}

// Inject only parsed test data at the publication boundary. Signature verification
// and durable activation are covered by the loopback source tests in the Hub.
fn publish_models(t: &TestHub, plugin: &str, version: &str, models: Value) {
    use crossagents_plugins::model_overlay::{
        ModelSnapshot, parse_model_index, parse_model_overlay,
    };
    use sha2::{Digest, Sha256};
    let payload = serde_json::to_vec(&json!({"schema":1,"name":plugin,"models":models})).unwrap();
    let index = json!({"schema":1,"vendors":[],"model_overlays_v1":[{
        "name":plugin,"version":version,"kind":"overlay","min_hub_version":"0.4.9",
        "files":[{"path":"models.json","url":format!("overlays/models/v1/{plugin}/{version}/models.json"),
        "sha256":format!("{:x}",Sha256::digest(&payload))}]
    }]});
    let entries = parse_model_index(&serde_json::to_vec(&index).unwrap()).unwrap();
    let data = parse_model_overlay(&entries[0], &payload).unwrap();
    t.hub.runtime.plugins().publish_model_snapshot(
        plugin,
        std::sync::Arc::new(ModelSnapshot {
            revision: version.into(),
            data: Some(std::sync::Arc::new(data)),
            local: Default::default(),
        }),
    );
}

async fn image_is_rejected(t: &TestHub) {
    let response = t.post("/v1/agents/cx/messages",json!({
        "text":"photo", "attachments":[{"name":"limit.png","mime":"image/png","data":"iVBORw=="}]
    })).await;
    assert_eq!(response.status(), 400);
    let reason = response.text().await.unwrap();
    assert!(
        reason.contains("limit.png") && reason.contains("images"),
        "{reason}"
    );
}

#[tokio::test]
async fn adoption_keeps_the_open_time_image_limit_for_the_same_thread_and_process() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    // Keep both model discovery and the mock thread in the temporary account.
    test_login(&t).await;
    publish_models(
        &t,
        "codex",
        "1.0.0",
        json!([{"id":"mock-codex","image":true}]),
    );
    add_codex(&t).await;
    let created = t.agent("cx").await;
    assert_eq!(
        created.config[crossagents_core::driver::VERIFIED_MODEL]["image"],
        true
    );
    publish_models(
        &t,
        "codex",
        "2.0.0",
        json!([{"id":"mock-codex","image":false}]),
    );
    let mut w = t.watch().await;
    t.send("cx", "[pid]").await;
    w.until("first turn", |e| {
        matches!(e.kind, EventKind::AgentTurnCompleted { .. })
    })
    .await;
    let pid = pid_in(&w.output());
    let thread = t
        .hub
        .bus
        .store()
        .last_session_id(created.id)
        .await
        .unwrap()
        .unwrap();
    publish_models(
        &t,
        "codex",
        "3.0.0",
        json!([{"id":"mock-codex","image":true}]),
    );
    assert!(
        !t.hub
            .runtime
            .attachment_support(&created)
            .await
            .unwrap()
            .unwrap()
            .image
    );
    image_is_rejected(&t).await;
    let t = start(leave(t).await, true).await;
    assert!(t.hub.runtime.is_live(created.id).await);
    image_is_rejected(&t).await;
    assert!(
        history(&t)
            .await
            .iter()
            .any(|e| matches!(e.kind,EventKind::AgentAdopted {id,..} if id==created.id))
    );
    assert!(
        !t.hub
            .runtime
            .attachment_support(&t.agent("cx").await)
            .await
            .unwrap()
            .unwrap()
            .image
    );
    let mut w = t.watch().await;
    t.send("cx", "[pid]").await;
    w.until("adopted turn", |e| {
        matches!(e.kind, EventKind::AgentTurnCompleted { .. })
    })
    .await;
    assert_eq!(pid_in(&w.output()), pid);
    assert_eq!(
        t.hub
            .bus
            .store()
            .last_session_id(created.id)
            .await
            .unwrap()
            .unwrap(),
        thread
    );
    t.post("/v1/shutdown?stop_agents=true", json!({}))
        .await
        .error_for_status()
        .unwrap();
    t.hub.wait().await.unwrap();
}

async fn with_acp(offer_default_ids: bool) -> TestHub {
    TestHub::start_with(move |c| {
        c.detect_accounts = false;
        isolate(c);
        let mut command = vec![MOCK_AGENT.into(), "--efforts".into()];
        if offer_default_ids {
            command.push("--offer-default-ids".into());
        }
        c.plugins.insert(
            "with".into(),
            PluginConfig {
                driver: Some(DriverKind::ACP_GENERIC),
                command,
                native_command: vec![MOCK_AGENT.into()],
                ..Default::default()
            },
        );
    })
    .await
}

#[tokio::test]
async fn acp_alias_to_a_default_id_requires_the_exact_option() {
    use crossagents_core::driver::VERIFIED_MODEL;
    let _serial = SERIAL.lock().await;
    for offered in [false, true] {
        let t = with_acp(offered).await;
        for (version, id) in [("1.0.0", "auto"), ("1.0.1", "default")] {
            publish_models(
                &t,
                "with",
                version,
                json!([{"id":id,"aliases":["demo-fast"]}]),
            );
            for (name, requested) in [("mapped", "demo-fast"), ("raw", id)] {
                let name = format!("{name}-{id}");
                add(&t, &name, "with", requested).await;
                let agent = t.agent(&name).await;
                assert_eq!(agent.model.as_deref(), Some(id));
                let mapped = requested != id;
                assert_eq!(agent.config[VERIFIED_MODEL]["id"] == id, mapped);
                let key = crossagents_core::AgentKey::Id(agent.id);
                let result = t.hub.runtime.start(&key).await;
                if mapped && !offered {
                    let err = result.unwrap_err().to_string();
                    assert!(err.contains(id) && err.contains("not offered"), "{err}");
                    assert!(!t.hub.runtime.is_live(agent.id).await);
                    assert_eq!(t.agent(&name).await.config, agent.config);
                    continue;
                }
                result.unwrap();
                let mut w = t.watch().await;
                t.send(&name, "next").await;
                w.until("ACP selected model", |e| {
                    matches!(e.kind, EventKind::AgentTurnCompleted { .. })
                })
                .await;
                let expected = if offered { id } else { "mock-opus" };
                assert!(
                    w.output().contains(&format!("echo(model={expected},")),
                    "{}",
                    w.output()
                );
                t.hub.runtime.stop(&key).await.unwrap();
            }
        }
        t.hub.shutdown();
        t.hub.wait().await.unwrap();
    }
}

#[tokio::test]
async fn a_failed_settings_write_restores_both_real_acp_values_through_the_node() {
    let _serial = SERIAL.lock().await;
    let t = with_acp(false).await;
    publish_models(
        &t,
        "with",
        "1.0.0",
        json!([{"id":"mock-opus","efforts":["low","high"]},{"id":"mock-haiku","efforts":["low","high"]}]),
    );
    let res = t.post("/v1/agents", json!({"name":"acptest","plugin":"with","role":"worker","cwd":t.home.path(),"config":{"effort":"high"}})).await;
    assert_eq!(res.status(), 201, "{}", res.text().await.unwrap());
    let agent = t.agent("acptest").await;
    let key = crossagents_core::AgentKey::Id(agent.id);
    t.hub.runtime.start(&key).await.unwrap();
    let db = crossagents_store_sqlite::SqliteStore::open(&t.paths.db())
        .await
        .unwrap();
    crossagents_store_sqlite::sqlx::query("CREATE TRIGGER fail_model BEFORE UPDATE OF model ON agents BEGIN SELECT RAISE(ABORT, 'test settings failure'); END").execute(db.pool()).await.unwrap();
    let error = t
        .hub
        .runtime
        .set_model(&key, Some("mock-haiku".into()), Some(String::new()))
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("test settings failure"),
        "{error}"
    );
    let saved = t.agent("acptest").await;
    assert_eq!(saved.model, agent.model);
    assert_eq!(saved.config["effort"], "high");
    let mut w = t.watch().await;
    t.send("acptest", "next").await;
    w.until("after failed save", |e| {
        matches!(e.kind, EventKind::AgentTurnCompleted { .. })
    })
    .await;
    assert!(
        w.output().contains("effort=high echo(model=mock-opus"),
        "{}",
        w.output()
    );
    t.hub.shutdown();
    t.hub.wait().await.unwrap();
}

async fn test_login(t: &TestHub) -> std::path::PathBuf {
    let login = t.home.path().join("test");
    std::fs::create_dir(&login).unwrap();
    std::fs::write(
        login.join("auth.json"),
        r#"{"OPENAI_API_KEY":"fixture-key"}"#,
    )
    .unwrap();
    t.post(
        "/v1/accounts",
        json!({"provider":"codex","id":"test","home":login}),
    )
    .await
    .error_for_status()
    .unwrap();
    login
}

async fn second_login(t: &TestHub) {
    let other = t.home.path().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(
        other.join("auth.json"),
        r#"{"OPENAI_API_KEY":"other-fixture"}"#,
    )
    .unwrap();
    t.post(
        "/v1/accounts",
        json!({"provider":"codex","id":"other","home":other}),
    )
    .await
    .error_for_status()
    .unwrap();
}

async fn legacy_codex(t: &TestHub) {
    add_codex(t).await;
    publish_models(
        t,
        "codex",
        "1.0.0",
        json!([
            {"id":"mock-codex"}, {"id":"mock-codex-mini","aliases":["demo-fast"]}
        ]),
    );
}

async fn completed_codex_turn(t: &TestHub) -> String {
    let mut w = t.watch().await;
    t.send("cx", "[pid] [env CODEX_HOME]").await;
    w.until("Codex turn", |e| {
        matches!(
            e.kind,
            EventKind::AgentTurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            }
        )
    })
    .await;
    w.output()
}

#[tokio::test]
async fn implicit_reopen_keeps_the_explicit_selection_on_its_confirmed_login() {
    use crossagents_core::driver::VERIFIED_MODEL;
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    legacy_codex(&t).await;
    let id = t.agent("cx").await.id;
    let key = crossagents_core::AgentKey::Id(id);
    let runtime = &t.hub.runtime;
    runtime.start(&key).await.unwrap();
    runtime
        .set_model(&key, Some("demo-fast".into()), None)
        .await
        .unwrap();
    second_login(&t).await;
    let db = t.hub.bus.store();
    let thread = db.last_session_id(id).await.unwrap().unwrap();
    runtime.stop(&key).await.unwrap();
    runtime.start(&key).await.unwrap();
    let output = completed_codex_turn(&t).await;
    assert!(
        output.contains(&format!("env CODEX_HOME={} ", login.display())),
        "{output}"
    );
    assert!(output.contains("echo(model=mock-codex-mini,"), "{output}");
    assert_eq!(db.last_session_id(id).await.unwrap().unwrap(), thread);
    let saved = t.agent("cx").await;
    assert!(saved.config.get("account").is_none());
    assert_eq!(saved.config[VERIFIED_MODEL]["account"], "test");
    assert_eq!(saved.config[VERIFIED_MODEL]["efforts"], json!([]));
    runtime.stop(&key).await.unwrap();
    db.record_unavailable_model("codex", "test", "mock-codex-mini", "unsupported model")
        .await
        .unwrap();
    let err = runtime.start(&key).await.unwrap_err();
    assert!(err.to_string().contains("重新选择"), "{err}");
    assert!(!runtime.is_live(id).await);
    assert_eq!(t.agent("cx").await.config, saved.config);
    db.delete_account("test").await.unwrap();
    // The other login is now the sole login. It must not inherit the selection.
    let err = runtime.start(&key).await.unwrap_err();
    assert!(err.to_string().contains("重新选择"), "{err}");
    assert!(!runtime.is_live(id).await);
    assert_eq!(t.agent("cx").await.config, saved.config);
    t.hub.shutdown();
    t.hub.wait().await.unwrap();
}

#[tokio::test]
async fn stopped_codex_switch_after_reset_requires_the_original_login() {
    use crossagents_core::driver::VERIFIED_MODEL;
    let _serial = SERIAL.lock().await;
    for (removed, denied) in [(false, false), (true, false), (false, true)] {
        let t = start(tempfile::tempdir().unwrap(), true).await;
        let login = test_login(&t).await;
        legacy_codex(&t).await;
        let id = t.agent("cx").await.id;
        let key = crossagents_core::AgentKey::Id(id);
        let runtime = &t.hub.runtime;
        runtime.start(&key).await.unwrap();
        runtime
            .set_model(&key, Some("demo-fast".into()), None)
            .await
            .unwrap();
        second_login(&t).await;
        let db = t.hub.bus.store();
        let thread = db.last_session_id(id).await.unwrap().unwrap();
        runtime.set_model(&key, None, None).await.unwrap();
        runtime.stop(&key).await.unwrap();
        let saved = t.agent("cx").await;
        assert!(saved.model.is_none() && saved.config.get("account").is_none());
        assert_eq!(saved.config[VERIFIED_MODEL]["account"], "test");
        if removed {
            db.delete_account("test").await.unwrap();
        } else if denied {
            db.record_unavailable_model("codex", "test", "mock-codex-mini", "unsupported model")
                .await
                .unwrap();
        }
        let response = t
            .post("/v1/agents/cx/model", json!({"model":"demo-fast"}))
            .await;
        if removed || denied {
            assert_eq!(response.status(), 409);
            assert!(response.text().await.unwrap().contains("重新选择"));
            let unchanged = t.agent("cx").await;
            assert_eq!(unchanged.model, saved.model);
            assert_eq!(unchanged.config, saved.config);
            assert!(!runtime.is_live(id).await);
        } else {
            assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
            let output = completed_codex_turn(&t).await;
            assert!(
                output.contains(&format!("env CODEX_HOME={} ", login.display())),
                "{output}"
            );
            assert!(output.contains("echo(model=mock-codex-mini,"), "{output}");
            runtime.stop(&key).await.unwrap();
        }
        assert_eq!(db.last_session_id(id).await.unwrap().unwrap(), thread);
        t.hub.shutdown();
        t.hub.wait().await.unwrap();
    }
}

#[tokio::test]
async fn implicit_recruitment_keeps_the_confirmed_login_in_chat_and_work() {
    let _serial = SERIAL.lock().await;
    for work in [false, true] {
        let t = start(tempfile::tempdir().unwrap(), true).await;
        test_login(&t).await;
        legacy_codex(&t).await;
        let key = crossagents_core::AgentKey::Id(t.agent("cx").await.id);
        t.hub.runtime.start(&key).await.unwrap();
        let caller = t
            .hub
            .runtime
            .set_model(&key, Some("demo-fast".into()), None)
            .await
            .unwrap();
        assert!(caller.config.get("account").is_none());
        second_login(&t).await;
        let db = t.hub.bus.store();
        let run_id = crossagents_core::RunId::new();
        if work {
            let now = chrono::Utc::now();
            let run: crossagents_core::Run = serde_json::from_value(json!({
                "id":run_id, "title":"recruit", "request":"fixture", "planner":caller.id,
                "status":"running", "config":{"worker":caller.id,"max_parallel":1,"max_attempts":1},
                "repo":t.home.path(),"base_branch":"","branch":"","in_place":true,
                "created_at":now,"updated_at":now
            }))
            .unwrap();
            db.insert_run(&run).await.unwrap();
        }
        for request in [json!({}), json!({"model":"demo-fast"})] {
            let result = t
                .hub
                .orchestrator
                .call_tool(&caller, "agent_spawn", request)
                .await
                .unwrap();
            let child = t.agent(result["agent"].as_str().unwrap()).await;
            assert_eq!(child.config["account"], "test");
            assert_eq!(child.model.as_deref(), Some("mock-codex-mini"));
            if work {
                assert!(
                    db.get_run(run_id)
                        .await
                        .unwrap()
                        .config
                        .team
                        .contains(&child.id)
                );
            }
        }
        let before = db.list_agents().await.unwrap().len();
        for deleted in [false, true] {
            if deleted {
                db.delete_account("test").await.unwrap();
            } else {
                db.record_unavailable_model(
                    "codex",
                    "test",
                    "mock-codex-mini",
                    "unsupported model",
                )
                .await
                .unwrap();
            }
            for request in [json!({}), json!({"model":"demo-fast"})] {
                let err = t
                    .hub
                    .orchestrator
                    .call_tool(&caller, "agent_spawn", request)
                    .await
                    .unwrap_err();
                assert!(
                    err.to_string().contains("重新选择"),
                    "work={work}, deleted={deleted}: {err}"
                );
                assert_eq!(db.list_agents().await.unwrap().len(), before);
            }
        }
        t.hub.runtime.plugins().publish_model_snapshot(
            "codex",
            std::sync::Arc::new(crossagents_plugins::model_overlay::ModelSnapshot {
                revision: "built-in".into(),
                data: None,
                local: Default::default(),
            }),
        );
        let err = t
            .hub
            .orchestrator
            .call_tool(&caller, "agent_spawn", json!({}))
            .await
            .unwrap_err();
        assert!(err.to_string().contains("重新选择"), "{err}");
        assert_eq!(db.list_agents().await.unwrap().len(), before);
        t.post("/v1/shutdown?stop_agents=true", json!({}))
            .await
            .error_for_status()
            .unwrap();
        t.hub.wait().await.unwrap();
    }
}

async fn rejected_codex_turn(t: &TestHub) -> String {
    let mut w = t.watch().await;
    t.send("cx", "[pid] [reject-model]").await;
    w.until("rejection", |e| {
        matches!(
            e.kind,
            EventKind::AgentTurnCompleted {
                stop_reason: StopReason::Error,
                ..
            }
        )
    })
    .await;
    let output = w.output();
    assert!(output.contains("rejected-model=mock-codex "), "{output}");
    let db = t.hub.bus.store();
    assert!(
        db.unavailable_model("codex", "test", "mock-codex")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db.unavailable_model("codex", "test", "mock-codex-mini")
            .await
            .unwrap()
            .is_none()
    );
    output
}

// No catalog. Even a legacy session that never needed an adoption marker
// must retain an unsent reset or explicit selection on its own thread.
#[tokio::test]
async fn codex_reset_matches_the_control_after_adoption() {
    let _serial = SERIAL.lock().await;
    enum Path {
        Control,
        Adopt,
        Resume,
        Stopped,
    }
    for (builtin, path, explicit) in [
        (true, Path::Control, false),
        (true, Path::Adopt, false),
        (false, Path::Adopt, false),
        (true, Path::Resume, false),
        (true, Path::Stopped, false),
        (true, Path::Control, true),
        (true, Path::Adopt, true),
        (false, Path::Adopt, true),
    ] {
        let t = start(tempfile::tempdir().unwrap(), builtin).await;
        test_login(&t).await;
        t.post(
            "/v1/agents",
            json!({
                "name":"cx","plugin":"codex","model":"mock-codex-mini","role":"worker",
                "cwd":t.home.path(),"config":{"account":"test","proxy":"direct"}
            }),
        )
        .await
        .error_for_status()
        .unwrap();
        let first = completed_codex_turn(&t).await;
        assert!(first.contains("echo(model=mock-codex-mini,"), "{first}");
        let agent = t.agent("cx").await;
        assert!(agent.config[crossagents_core::driver::VERIFIED_MODEL].is_null());
        let id = agent.id;
        let key = crossagents_core::AgentKey::Id(id);
        let thread = t
            .hub
            .bus
            .store()
            .last_session_id(id)
            .await
            .unwrap()
            .unwrap();
        if matches!(path, Path::Stopped) {
            t.hub.runtime.stop(&key).await.unwrap();
        }
        let wanted = explicit.then(|| "mock-codex".to_owned());
        t.hub
            .runtime
            .set_model(&key, wanted.clone(), None)
            .await
            .unwrap();
        let t = match path {
            Path::Control => t,
            Path::Adopt => start(leave(t).await, builtin).await,
            Path::Resume | Path::Stopped => {
                if matches!(path, Path::Resume) {
                    t.hub.runtime.stop(&key).await.unwrap();
                }
                t.hub.runtime.start(&key).await.unwrap();
                t
            }
        };
        assert!(t.hub.runtime.is_live(id).await);
        let next = if explicit {
            rejected_codex_turn(&t).await
        } else {
            let output = completed_codex_turn(&t).await;
            assert!(output.contains("echo(model=mock-codex,"), "{output}");
            output
        };
        if matches!(path, Path::Control | Path::Adopt) {
            assert_eq!(pid_in(&next), pid_in(&first));
        }
        assert_eq!(
            t.hub
                .bus
                .store()
                .last_session_id(id)
                .await
                .unwrap()
                .unwrap(),
            thread
        );
        assert_eq!(t.agent("cx").await.model, wanted);
        t.post("/v1/shutdown?stop_agents=true", json!({}))
            .await
            .error_for_status()
            .unwrap();
        t.hub.wait().await.unwrap();
    }
}

#[tokio::test]
async fn codex_without_an_explicit_reset_still_uses_the_protocol_default() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    test_login(&t).await;
    publish_models(&t, "codex", "1.0.0", json!([{"id":"mock-codex"}]));
    t.post(
        "/v1/agents",
        json!({
            "name":"cx","plugin":"codex","role":"worker","cwd":t.home.path(),
            "config":{"account":"test","proxy":"direct"}
        }),
    )
    .await
    .error_for_status()
    .unwrap();
    let output = completed_codex_turn(&t).await;
    assert!(output.contains("echo(model=mock-default,"), "{output}");
    let agent = t.agent("cx").await;
    assert!(agent.model.is_none());
    assert!(agent.config[crossagents_core::driver::VERIFIED_MODEL].is_null());
    t.hub
        .runtime
        .stop(&crossagents_core::AgentKey::Id(agent.id))
        .await
        .unwrap();
    t.hub.shutdown();
    t.hub.wait().await.unwrap();
}

#[tokio::test]
async fn codex_reset_checks_default_capabilities_before_switch_and_on_resume() {
    use crossagents_core::driver::VERIFIED_MODEL;
    let _serial = SERIAL.lock().await;
    for (started, stopped) in [(false, false), (true, false), (true, true)] {
        let t = start(tempfile::tempdir().unwrap(), true).await;
        test_login(&t).await;
        let package = json!([
            {"id":"mock-codex","image":false},
            {"id":"mock-codex-mini","image":true,"aliases":["demo-fast"]}
        ]);
        publish_models(&t, "codex", "1.0.0", package.clone());
        add(&t, "cx", "codex", "demo-fast").await;
        let first = if started {
            let output = completed_codex_turn(&t).await;
            assert!(output.contains("echo(model=mock-codex-mini,"), "{output}");
            Some(output)
        } else {
            None
        };
        let agent = t.agent("cx").await;
        let key = crossagents_core::AgentKey::Id(agent.id);
        let thread = t.hub.bus.store().last_session_id(agent.id).await.unwrap();
        assert_eq!(thread.is_some(), started);
        if stopped {
            t.hub.runtime.stop(&key).await.unwrap();
        }
        for model in ["mock-codex", ""] {
            let response = t
                .post(
                    "/v1/agents/cx/model",
                    json!({"model":model,"effort":"unsupported"}),
                )
                .await;
            assert_eq!(response.status(), 409, "{}", response.text().await.unwrap());
            let unchanged = t.agent("cx").await;
            assert_eq!(unchanged.model, agent.model);
            assert_eq!(unchanged.config, agent.config);
            assert!(
                t.hub
                    .runtime
                    .attachment_support(&unchanged)
                    .await
                    .unwrap()
                    .unwrap()
                    .image
            );
            assert_eq!(t.hub.runtime.is_live(agent.id).await, started && !stopped);
        }
        if started && !stopped {
            let unchanged = completed_codex_turn(&t).await;
            assert!(
                unchanged.contains("echo(model=mock-codex-mini,"),
                "{unchanged}"
            );
        }
        let response = t
            .post("/v1/agents/cx/model", json!({"model":"","effort":"high"}))
            .await;
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        let saved = t.agent("cx").await;
        assert!(saved.model.is_none());
        assert_eq!(saved.config[VERIFIED_MODEL]["id"], "mock-codex");
        assert_eq!(
            saved.config[VERIFIED_MODEL]["efforts"],
            json!(["high", "ultra"])
        );
        assert_eq!(saved.config[VERIFIED_MODEL]["image"], false);
        image_is_rejected(&t).await;
        let t = if stopped || !started {
            assert!(!t.hub.runtime.is_live(agent.id).await);
            t.hub.runtime.start(&key).await.unwrap();
            t
        } else {
            start(leave(t).await, true).await
        };
        assert!(t.hub.runtime.is_live(agent.id).await);
        image_is_rejected(&t).await;
        if stopped {
            rejected_codex_turn(&t).await;
        } else {
            let next = completed_codex_turn(&t).await;
            if let Some(first) = first {
                assert_eq!(pid_in(&first), pid_in(&next));
            }
            assert!(
                next.contains("echo(model=mock-codex,effort=high)"),
                "{next}"
            );
            publish_models(&t, "codex", "1.0.0", package);
            t.hub.runtime.stop(&key).await.unwrap();
            t.hub.runtime.start(&key).await.unwrap();
            image_is_rejected(&t).await;
            let resumed = completed_codex_turn(&t).await;
            assert!(
                resumed.contains("echo(model=mock-codex,effort=high)"),
                "{resumed}"
            );
        }
        if let Some(thread) = thread {
            assert_eq!(
                t.hub
                    .bus
                    .store()
                    .last_session_id(agent.id)
                    .await
                    .unwrap()
                    .unwrap(),
                thread
            );
        }
        assert!(t.agent("cx").await.model.is_none());
        t.post("/v1/shutdown?stop_agents=true", json!({}))
            .await
            .error_for_status()
            .unwrap();
        t.hub.wait().await.unwrap();
    }
}

#[tokio::test]
async fn codex_reset_keeps_the_adopted_turn_rejection_on_the_old_target() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    add(&t, "cx", "codex", "mock-codex-mini").await;
    let mut w = t.watch().await;
    t.send("cx", "[checkpoints] [reject-model]").await;
    w.until(
        "running on mini",
        |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=0")),
    )
    .await;
    let pid = pid_in(&w.output());
    let key = crossagents_core::AgentKey::Id(t.agent("cx").await.id);
    t.hub.runtime.set_model(&key, None, None).await.unwrap();
    let t = start(leave(t).await, true).await;
    let mut w = t.watch().await;
    for step in 0..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    w.until("old turn rejected", |e| {
        matches!(
            e.kind,
            EventKind::AgentTurnCompleted {
                stop_reason: StopReason::Error,
                ..
            }
        )
    })
    .await;
    let db = t.hub.bus.store();
    assert!(
        db.unavailable_model("codex", "test", "mock-codex-mini")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db.unavailable_model("codex", "test", "mock-codex")
            .await
            .unwrap()
            .is_none()
    );
    let next = completed_codex_turn(&t).await;
    assert_eq!(pid_in(&next), pid);
    assert!(next.contains("echo(model=mock-codex,"), "{next}");
    assert!(
        db.unavailable_model("codex", "test", "mock-codex-mini")
            .await
            .unwrap()
            .is_some()
    );
    t.post("/v1/shutdown?stop_agents=true", json!({}))
        .await
        .error_for_status()
        .unwrap();
    t.hub.wait().await.unwrap();
}

#[tokio::test]
async fn adoption_keeps_implicit_login_and_distinguishes_the_running_and_next_models() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    legacy_codex(&t).await;
    let mut w = t.watch().await;
    t.send("cx", "[checkpoints]").await;
    w.until(
        "mock started the first model",
        |e| matches!(&e.kind, EventKind::AgentOutput {text,..} if text.contains("checkpoint=0")),
    )
    .await;
    let pid = pid_in(&w.output());
    let agent = t.agent("cx").await;
    let key = crossagents_core::AgentKey::Id(agent.id);
    let switched = t
        .hub
        .runtime
        .set_model(&key, Some("demo-fast".into()), None)
        .await
        .unwrap();
    assert_eq!(switched.model.as_deref(), Some("mock-codex-mini"));
    assert!(switched.config.get("account").is_none());
    // A second login makes inferring the original one on recovery impossible.
    second_login(&t).await;
    let t = start(leave(t).await, true).await;
    assert!(t.hub.runtime.is_live(agent.id).await);
    let mut w = t.watch().await;
    let db = t.hub.bus.store();
    for model in ["mock-codex", "mock-codex-mini"] {
        db.record_unavailable_model("codex", "test", model, "unsupported model")
            .await
            .unwrap();
    }
    for step in 0..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    w.until("adopted turn", |e| {
        matches!(
            e.kind,
            EventKind::AgentTurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            }
        )
    })
    .await;
    assert!(w.output().contains("echo(model=mock-codex,"));
    assert!(
        db.unavailable_model("codex", "test", "mock-codex")
            .await
            .unwrap()
            .is_none()
    );
    assert!(
        db.unavailable_model("codex", "test", "mock-codex-mini")
            .await
            .unwrap()
            .is_some()
    );
    let mut w = t.watch().await;
    t.send("cx", "[pid]").await;
    w.until("next turn", |e| {
        matches!(
            e.kind,
            EventKind::AgentTurnCompleted {
                stop_reason: StopReason::EndTurn,
                ..
            }
        )
    })
    .await;
    assert_eq!(pid_in(&w.output()), pid);
    assert!(
        w.output().contains("echo(model=mock-codex-mini,"),
        "{}",
        w.output()
    );
    assert!(
        db.unavailable_model("codex", "test", "mock-codex-mini")
            .await
            .unwrap()
            .is_none()
    );
    assert!(t.agent("cx").await.config.get("account").is_none());
    t.post("/v1/shutdown?stop_agents=true", json!({}))
        .await
        .error_for_status()
        .unwrap();
    t.hub.wait().await.unwrap();
}
