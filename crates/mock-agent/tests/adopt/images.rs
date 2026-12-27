//! Exercise both delivery paths against the requests received by the mock CLI.
use super::*;
use crossagents_api_types::SendMessageResponse;

const DEFAULT: &str = "mock-codex";
const MINI: &str = "mock-codex-mini";
const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async fn photo(t: &TestHub, steer: bool) -> reqwest::Response {
    t.post(
        "/v1/agents/cx/messages",
        json!({
            "text":"photo", "steer":steer,
            "attachments":[{"name":"photo.png","mime":"image/png","data":PNG}]
        }),
    )
    .await
}

async fn transcript_image(t: &TestHub) -> bool {
    let transcript: Value = t
        .get("/v1/agents/cx/transcript")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    transcript["capabilities"]["attachments"]["image"]
        .as_bool()
        .unwrap()
}

async fn transcript_images(t: &TestHub, expected: bool) {
    assert_eq!(transcript_image(t).await, expected);
    let agent = t.agent("cx").await;
    assert_eq!(
        t.hub
            .runtime
            .attachment_support(&agent)
            .await
            .unwrap()
            .unwrap()
            .image,
        expected
    );
}

async fn steer_photo(t: &TestHub, allowed: bool) {
    let response = photo(t, true).await;
    if allowed {
        let receipt: SendMessageResponse =
            response.error_for_status().unwrap().json().await.unwrap();
        assert!(receipt.steered && !receipt.queued);
    } else {
        assert_eq!(response.status(), 400);
        assert!(response.text().await.unwrap().contains("photo.png"));
    }
}

pub(super) async fn finish(t: TestHub) {
    t.post("/v1/shutdown?stop_agents=true", json!({}))
        .await
        .error_for_status()
        .unwrap();
    t.hub.wait().await.unwrap();
}

fn requests(dir: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(dir.join("mock-turns.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn assert_photo(request: &Value, method: &str) {
    use base64::Engine as _;
    assert_eq!(request["method"], method);
    let item = &request["params"]["input"][1];
    assert_eq!(item["type"], "localImage");
    assert_eq!(
        std::fs::read(item["path"].as_str().unwrap()).unwrap(),
        base64::engine::general_purpose::STANDARD
            .decode(PNG)
            .unwrap()
    );
}

#[tokio::test]
async fn reading_a_cold_acp_transcript_does_not_negotiate_a_session() {
    let _serial = SERIAL.lock().await;
    let t = with_acp(false).await;
    add(&t, "cx", "with", "mock-opus").await;
    let id = t.agent("cx").await.id;
    let transcript: Value = t
        .get("/v1/agents/cx/transcript")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(transcript["capabilities"]["attachments"].is_null());
    assert!(!t.hub.runtime.is_live(id).await);
    assert!(
        t.hub
            .bus
            .store()
            .last_session_id(id)
            .await
            .unwrap()
            .is_none()
    );
    finish(t).await;
}

#[tokio::test]
async fn acp_transcript_uses_committed_permissions_while_switch_waits_for_prompt() {
    pending_acp_switch(false).await;
}

#[tokio::test]
async fn stopping_one_acp_session_releases_the_prompt_and_finishes_its_switch() {
    pending_acp_switch(true).await;
}

async fn pending_acp_switch(stop: bool) {
    let _serial = SERIAL.lock().await;
    let t = with_acp(false).await;
    publish_models(
        &t,
        "with",
        "1.0.0",
        json!([
            {"id":"mock-opus","image":true}, {"id":"mock-haiku","image":false}
        ]),
    );
    add(&t, "cx", "with", "mock-opus").await;
    let key = crossagents_core::AgentKey::Id(t.agent("cx").await.id);
    let mut w = t.watch().await;
    t.send("cx", "[slow]").await;
    w.until(
        "ACP prompt",
        |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("working")),
    )
    .await;
    transcript_images(&t, true).await;

    let during = {
        let switch = t.post("/v1/agents/cx/model", json!({"model":"mock-haiku"}));
        tokio::pin!(switch);
        assert!(
            tokio::time::timeout(Duration::from_millis(500), &mut switch)
                .await
                .is_err()
        );
        let during = tokio::time::timeout(Duration::from_secs(2), transcript_image(&t)).await;
        if stop {
            tokio::time::timeout(Duration::from_secs(10), t.hub.runtime.stop(&key))
                .await
                .expect("stop waited for the prompt it should interrupt")
                .unwrap();
        } else {
            t.hub.runtime.cancel(&key).await.unwrap();
        }
        switch.await.error_for_status().unwrap();
        during
    };
    if stop {
        let stored = t.agent("cx").await;
        assert!(!t.hub.runtime.is_live(stored.id).await);
        assert_eq!(stored.model.as_deref(), Some("mock-haiku"));
    } else {
        transcript_images(&t, false).await;
    }
    finish(t).await;
    assert!(during.expect("transcript waited for the ACP turn to finish"));
}

#[tokio::test]
async fn antigravity_stop_and_stop_all_interrupt_the_turn_blocking_a_switch() {
    let _serial = SERIAL.lock().await;
    for (builtin, all) in [(false, false), (false, true), (true, false), (true, true)] {
        let t = TestHub::start_with(|c| {
            c.detect_accounts = false;
            c.builtin_node = builtin;
            c.mcp_command = Some(Vec::new());
            isolate(c);
            c.plugins.insert(
                "antigravity".into(),
                PluginConfig {
                    driver: Some(DriverKind::ANTIGRAVITY_NATIVE),
                    native_command: vec![MOCK_AGENT.into(), "antigravity".into()],
                    models: vec!["mock-vision".into(), "mock-text".into()],
                    ..Default::default()
                },
            );
        })
        .await;
        publish_models(
            &t,
            "antigravity",
            "1.0.0",
            json!([
                {"id":"mock-vision","image":true}, {"id":"mock-text","image":false}
            ]),
        );
        add(&t, "cx", "antigravity", "mock-vision").await;
        let id = t.agent("cx").await.id;
        let mut w = t.watch().await;
        t.send("cx", "[slow]").await;
        w.until("Antigravity working", |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("working mock-vision"))).await;
        transcript_images(&t, true).await;
        {
            let switch = t.post("/v1/agents/cx/model", json!({"model":"mock-text"}));
            tokio::pin!(switch);
            assert!(
                tokio::time::timeout(Duration::from_millis(400), &mut switch)
                    .await
                    .is_err()
            );
            tokio::time::timeout(Duration::from_secs(5), async {
                if all {
                    t.hub.runtime.stop_all().await;
                } else {
                    assert_eq!(t.post("/v1/agents/cx/stop", json!({})).await.status(), 204);
                }
                switch.await.error_for_status().unwrap();
            })
            .await
            .expect("stop and model change blocked each other");
        }
        assert!(!t.hub.runtime.is_live(id).await);
        assert_eq!(t.agent("cx").await.model.as_deref(), Some("mock-text"));
        let mut w = t.watch().await;
        t.send("cx", "next").await;
        w.until("reopened Antigravity", |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("echo mock-text"))).await;
        transcript_images(&t, false).await;
        assert_eq!(photo(&t, false).await.status(), 400);
        finish(t).await;
    }
}

async fn applied_model(cwd: &std::path::Path, target: &str) {
    tokio::time::timeout(wait_limit(), async {
        while std::fs::read_to_string(cwd.join("mock-applied-model"))
            .ok()
            .as_deref()
            != Some(target)
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("CLI did not apply the model");
}

#[tokio::test]
async fn a_failed_adoption_marker_write_prevents_the_cli_control() {
    use crossagents_store_sqlite::{SqliteStore, sqlx};
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    std::fs::write(t.home.path().join("mock-delay-model"), []).unwrap();
    publish_models(
        &t,
        "claude",
        "1.0.0",
        json!([
            {"id":"mock-claude","image":true}, {"id":"mock-text","image":false}
        ]),
    );
    add(&t, "cx", "claude", "mock-claude").await;
    t.hub
        .runtime
        .start(&crossagents_core::AgentKey::parse("cx"))
        .await
        .unwrap();
    let db = SqliteStore::open(&t.paths.db()).await.unwrap();
    sqlx::query("CREATE TRIGGER reject_marker BEFORE UPDATE OF config ON agents BEGIN SELECT RAISE(ABORT, 'failed marker'); END")
        .execute(db.pool()).await.unwrap();
    let response = t
        .post("/v1/agents/cx/model", json!({"model":"mock-text"}))
        .await;
    assert!(response.status().is_server_error());
    assert!(!t.home.path().join("mock-applied-model").exists());
    assert_eq!(t.agent("cx").await.model.as_deref(), Some("mock-claude"));
    transcript_images(&t, true).await;
    db.close().await;
    finish(t).await;
}

#[test]
fn takeover_blocks_photos_until_the_cli_confirms_its_model() {
    use crossagents_core::driver::VERIFIED_MODEL;
    let _serial = SERIAL.blocking_lock();
    let runtime = || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
    };
    for (builtin, queued) in [(false, false), (true, false), (true, true)] {
        let target = if queued { "mock-vision" } else { "mock-text" };
        let models = json!([
            {"id":"mock-claude","image":true}, {"id":"mock-text","image":false},
            {"id":"mock-vision","image":true}
        ]);
        // Drop the entire runtime, including the detached model transaction,
        // before starting the adopter against the same temporary database.
        let (home, receipt) = runtime().block_on(async {
            let t = start(tempfile::tempdir().unwrap(), builtin).await;
            let cwd = t.home.path();
            std::fs::write(cwd.join("mock-turns.jsonl"), []).unwrap();
            std::fs::write(cwd.join("mock-delay-model"), []).unwrap();
            publish_models(&t, "claude", "1.0.0", models.clone());
            add(&t, "cx", "claude", "mock-claude").await;
            let mut w = t.watch().await;
            let receipt = if queued {
                t.send("cx", "[slow]").await;
                w.until("busy", |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("working"))).await;
                let sent: SendMessageResponse = photo(&t, false).await.error_for_status().unwrap().json().await.unwrap();
                assert!(sent.queued);
                Some(sent.message_id)
            } else {
                t.send("cx", "warmup").await;
                w.until("ready", |e| matches!(e.kind, EventKind::AgentTurnCompleted{..})).await;
                None
            };
            transcript_images(&t, true).await;
            tokio::select! {
                _ = applied_model(cwd, target) => {}
                r = t.post("/v1/agents/cx/model", json!({"model":target})) => panic!("unexpected early reply: {:?}",r.status()),
            }
            (leave(t).await, receipt)
        });
        runtime().block_on(async {
            let t = start(home, builtin).await;
            let agent = t.agent("cx").await;
            assert_eq!(agent.model.as_deref(), Some("mock-claude"));
            assert_eq!(agent.config[VERIFIED_MODEL].get("image"), Some(&Value::Null));
            if queued {
                assert_eq!(agent.config[VERIFIED_MODEL]["turn"][2], true);
            }
            assert!(history(&t).await.iter().any(|e| matches!(e.kind, EventKind::AgentAdopted{id,..} if id==agent.id)));
            transcript_images(&t, false).await;
            assert_eq!(photo(&t, false).await.status(), 400);
            let mut w = t.watch().await;
            if queued {
                t.post("/v1/agents/cx/cancel", json!({})).await.error_for_status().unwrap();
                w.until("old turn ended", |e| matches!(e.kind, EventKind::AgentTurnCompleted{stop_reason:StopReason::Cancelled,..})).await;
                assert!(t.hub.runtime.has_queued(agent.id).await);
            } else {
                t.send("cx", "plain").await;
                w.until("text only", |e| matches!(e.kind, EventKind::AgentTurnCompleted{..})).await;
                assert!(w.output().contains("echo(model=mock-text)"), "{}", w.output());
            }
            let users = requests(t.home.path());
            assert!(users.iter().all(|u| u["message"]["content"].is_string()));
            publish_models(&t, "claude", "1.0.0", models);
            t.post("/v1/agents/cx/model", json!({"model":"mock-claude"})).await.error_for_status().unwrap();
            transcript_images(&t, true).await;
            assert_eq!(t.agent("cx").await.config[VERIFIED_MODEL]["image"], true);
            let id = match receipt {
                Some(id) => id,
                None => photo(&t, false).await.error_for_status().unwrap().json::<SendMessageResponse>().await.unwrap().message_id,
            };
            w.until("confirmed image", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id==id)).await;
            assert!(w.output().contains("echo(model=mock-claude): photo"), "{}", w.output());
            let after = requests(t.home.path());
            assert_eq!(after.len(), users.len()+1);
            assert_eq!(after[users.len()]["message"]["content"][1]["source"]["data"], PNG);
            finish(t).await;
        });
    }
}

#[tokio::test]
async fn archive_veto_does_not_cancel_an_applied_claude_switch() {
    let _serial = SERIAL.lock().await;
    for builtin_node in [false, true] {
        let t = start(tempfile::tempdir().unwrap(), builtin_node).await;
        test_login(&t).await;
        let cwd = t.home.path();
        std::fs::write(cwd.join("mock-turns.jsonl"), []).unwrap();
        std::fs::write(cwd.join("mock-delay-model"), []).unwrap();
        publish_models(
            &t,
            "claude",
            "1.0.0",
            json!([
                {"id":"mock-claude","image":true}, {"id":"mock-text","image":false}
            ]),
        );
        add(&t, "cx", "claude", "mock-claude").await;
        let root = t.agent("cx").await;
        publish_models(&t, "codex", "1.0.0", json!([{"id":DEFAULT}]));
        t.hub
            .orchestrator
            .call_tool(
                &root,
                "agent_spawn",
                json!({"name":"peer","plugin":"codex","model":DEFAULT}),
            )
            .await
            .unwrap();
        let peer = t.agent("peer").await;
        assert_eq!(peer.recruiter(), Some(root.id));
        let mut w = t.watch().await;
        t.send("cx", "warmup").await;
        w.until(
            "Claude ready",
            |e| matches!(e.kind, EventKind::AgentTurnCompleted{id,..} if id == root.id),
        )
        .await;
        transcript_images(&t, true).await;
        t.send("peer", "[slow]").await;
        w.until("busy Codex", |e| matches!(&e.kind, EventKind::AgentOutput{id,text,..} if *id == peer.id && text.contains("working"))).await;

        let archive = || t.post("/v1/agents/cx/archive", json!({"archived":true}));
        let switch = t.post("/v1/agents/cx/model", json!({"model":"mock-text"}));
        let veto = async {
            applied_model(cwd, "mock-text").await;
            assert!(transcript_image(&t).await);
            archive().await
        };
        let (switched, refused) = tokio::join!(switch, veto);
        assert_eq!(refused.status(), 409);
        assert_eq!(switched.status(), 200, "{}", switched.text().await.unwrap());
        // Even once the switch is committed the busy peer still vetoes.
        assert_eq!(archive().await.status(), 409);
        assert_eq!(t.agent("cx").await.model.as_deref(), Some("mock-text"));
        transcript_images(&t, false).await;
        let response = photo(&t, false).await;
        assert_eq!(response.status(), 400, "{}", response.text().await.unwrap());
        t.send("cx", "plain").await;
        w.until(
            "plain Claude turn",
            |e| matches!(e.kind, EventKind::AgentTurnCompleted{id,..} if id == root.id),
        )
        .await;
        assert!(
            w.output().contains("echo(model=mock-text)"),
            "{}",
            w.output()
        );
        let users = requests(cwd);
        assert_eq!(users.len(), 2);
        assert!(users.iter().all(|u| u["message"]["content"].is_string()));
        finish(t).await;
    }
}

#[tokio::test]
async fn claude_image_steer_stays_in_the_hub_until_the_next_turn() {
    let _serial = SERIAL.lock().await;
    for switch_first in [true, false] {
        let t = start(tempfile::tempdir().unwrap(), true).await;
        std::fs::write(t.home.path().join("mock-turns.jsonl"), []).unwrap();
        publish_models(
            &t,
            "claude",
            "1.0.0",
            json!([
                {"id":"mock-claude","image":true}, {"id":"mock-text","image":false}
            ]),
        );
        add(&t, "cx", "claude", "mock-claude").await;
        let key = crossagents_core::AgentKey::Id(t.agent("cx").await.id);
        let mut w = t.watch().await;
        t.send("cx", "[slow]").await;
        w.until(
            "Claude prompt",
            |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("working")),
        )
        .await;
        let switch = t.post("/v1/agents/cx/model", json!({"model":"mock-text"}));
        let queued = if switch_first {
            switch.await.error_for_status().unwrap();
            steer_photo(&t, false).await;
            None
        } else {
            let receipt: SendMessageResponse = photo(&t, true)
                .await
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert!(receipt.queued && !receipt.steered);
            let response = switch.await;
            assert_eq!(response.status(), 409);
            assert!(response.text().await.unwrap().contains("图片"));
            Some(receipt.message_id)
        };
        transcript_images(&t, !switch_first).await;
        assert_eq!(requests(t.home.path()).len(), 1);
        t.hub.runtime.cancel(&key).await.unwrap();
        w.until("cancel first turn", |e| {
            matches!(
                e.kind,
                EventKind::AgentTurnCompleted {
                    stop_reason: StopReason::Cancelled,
                    ..
                }
            )
        })
        .await;
        if let Some(id) = queued {
            w.until("queued photo", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id, stop_reason:StopReason::EndTurn,..} if message_id == id)).await;
            assert!(
                w.output().contains("echo(model=mock-claude): photo"),
                "{}",
                w.output()
            );
        } else {
            t.send("cx", "plain").await;
            w.until("text-only turn", |e| {
                matches!(
                    e.kind,
                    EventKind::AgentTurnCompleted {
                        stop_reason: StopReason::EndTurn,
                        ..
                    }
                )
            })
            .await;
            assert!(
                w.output().contains("echo(model=mock-text)"),
                "{}",
                w.output()
            );
        }
        let users = requests(t.home.path());
        assert_eq!(users.len(), 2);
        assert!(users[0]["message"]["content"].is_string());
        let content = &users[1]["message"]["content"];
        if let Some(id) = queued {
            // A normal prompt gets a fresh CLI turn UUID. A steer would
            // have written the hub receipt's message ID directly to stdin.
            let uuid = users[1]["uuid"].as_str().unwrap();
            assert!(!uuid.is_empty());
            assert_ne!(uuid, id.to_string());
            assert_ne!(users[0]["uuid"], uuid);
            assert_eq!(content[1]["type"], "image");
            assert_eq!(content[1]["source"]["media_type"], "image/png");
            assert_eq!(content[1]["source"]["data"], PNG);
        } else {
            assert!(content.as_str().unwrap().contains("plain"));
        }
        finish(t).await;
    }
}

#[tokio::test]
async fn steer_uses_the_running_turn_in_both_directions_even_after_adoption() {
    let _serial = SERIAL.lock().await;
    for (initial, target, images) in [
        (DEFAULT, Some(MINI), false),
        (MINI, Some(DEFAULT), true),
        (MINI, None, true),
        (MINI, None, false),
    ] {
        let builtin_node = target != Some(DEFAULT);
        let t = start(tempfile::tempdir().unwrap(), builtin_node).await;
        let login = test_login(&t).await;
        std::fs::write(login.join("mock-turns.jsonl"), []).unwrap();
        publish_models(
            &t,
            "codex",
            "1.0.0",
            json!([
                {"id": initial, "image": images},
                {"id": target.unwrap_or(DEFAULT), "image": !images}
            ]),
        );
        add(&t, "cx", "codex", initial).await;
        let id = t.agent("cx").await.id;
        transcript_images(&t, images).await;
        assert!(!t.hub.runtime.is_live(id).await);
        assert!(
            t.hub
                .bus
                .store()
                .last_session_id(id)
                .await
                .unwrap()
                .is_none()
        );
        let mut w = t.watch().await;
        t.send("cx", "[checkpoints]").await;
        w.until(
            "started",
            |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=0")),
        )
        .await;
        let pid = pid_in(&w.output());
        transcript_images(&t, images).await;
        let response = t.post("/v1/agents/cx/model", json!({"model":target})).await;
        assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
        transcript_images(&t, !images).await;
        steer_photo(&t, images).await;
        if images {
            image_is_rejected(&t).await;
        }
        let t = start(leave(t).await, builtin_node).await;
        assert!(t.hub.runtime.is_live(id).await);
        transcript_images(&t, !images).await;
        // Before its first item the adopted driver does not know the native
        // turn id. A declined steer must be rechecked as a next-turn send.
        if images {
            let response = photo(&t, true).await;
            assert_eq!(response.status(), 409, "{}", response.text().await.unwrap());
            assert!(response.text().await.unwrap().contains("photo.png"));
        }
        let mut w = t.watch().await;
        std::fs::write(login.join("checkpoint-0"), []).unwrap();
        w.until(
            "adopted",
            |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=1")),
        )
        .await;
        assert_eq!(pid_in(&w.output()), pid);
        steer_photo(&t, images).await;
        let queued = if !images {
            let receipt: SendMessageResponse = photo(&t, false)
                .await
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert!(receipt.queued && !receipt.steered);
            Some(receipt.message_id)
        } else {
            None
        };
        for step in 1..3 {
            std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
        }
        w.until("first turn", |e| {
            matches!(
                e.kind,
                EventKind::AgentTurnCompleted {
                    stop_reason: StopReason::EndTurn,
                    ..
                }
            )
        })
        .await;
        assert!(
            w.output().contains(&format!("echo(model={initial},")),
            "{}",
            w.output()
        );
        if let Some(queued) = queued {
            w.until("next turn", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id, stop_reason:StopReason::EndTurn,..} if message_id == queued)).await;
        } else {
            image_is_rejected(&t).await;
            assert!(
                completed_codex_turn(&t)
                    .await
                    .contains("echo(model=mock-codex,")
            );
        }
        let calls = requests(&login);
        assert_eq!(calls.len(), if images { 4 } else { 2 }, "{calls:?}");
        assert_eq!(calls[0]["method"], "turn/start");
        let next = calls.last().unwrap();
        assert_eq!(next["params"]["model"], target.unwrap_or(DEFAULT));
        if images {
            for req in &calls[1..3] {
                assert_photo(req, "turn/steer");
            }
            assert_eq!(
                calls[1]["params"]["expectedTurnId"],
                calls[2]["params"]["expectedTurnId"]
            );
            assert!(!next.to_string().contains("localImage"));
        } else {
            assert_photo(next, "turn/start");
        }
        finish(t).await;
    }
}

#[tokio::test]
async fn now_before_adopted_turn_id_cannot_grant_image_steer_to_the_old_turn() {
    interrupt_before_adopted_turn_id(true).await;
}

#[tokio::test]
async fn cancel_before_adopted_turn_id_keeps_the_photo_queued_until_completion() {
    interrupt_before_adopted_turn_id(false).await;
}

struct BusyCodex {
    t: TestHub,
    login: std::path::PathBuf,
    old_message: crossagents_api_types::MessageId,
    old_turn: String,
    pid: String,
}

enum Takeover {
    None,
    Adopt,
    StaleMessage,
    StaleThread,
}

async fn busy_codex(takeover: Takeover, initial: &str) -> BusyCodex {
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    std::fs::write(login.join("mock-turns.jsonl"), []).unwrap();
    let models = json!([{"id":DEFAULT,"image":false}, {"id":MINI,"image":true}]);
    publish_models(&t, "codex", "1.0.0", models.clone());
    add(&t, "cx", "codex", initial).await;
    let mut w = t.watch().await;
    let first = t.send("cx", "[checkpoints] [hold-interrupt]").await;
    let old_message: crossagents_api_types::MessageId =
        serde_json::from_value(first["message_id"].clone()).unwrap();
    w.until(
        "old turn",
        |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=0")),
    )
    .await;
    let output = w.output();
    let old_turn = output
        .split("turn=")
        .nth(1)
        .unwrap()
        .split_whitespace()
        .next()
        .unwrap();
    let next = if initial == DEFAULT { MINI } else { DEFAULT };
    t.post("/v1/agents/cx/model", json!({"model":next}))
        .await
        .error_for_status()
        .unwrap();
    let t = if matches!(takeover, Takeover::None) {
        t
    } else {
        let file = t
            .paths
            .runtimes()
            .join(format!("{}.turn", t.agent("cx").await.id));
        let home = leave(t).await;
        let mut saved: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        assert_eq!(saved[2], old_turn);
        // A stale checkpoint must not be used to address an interrupt.
        match takeover {
            Takeover::StaleMessage => saved[1] = json!(crossagents_api_types::MessageId::new()),
            Takeover::StaleThread => saved[0] = json!("other-thread"),
            _ => {}
        }
        if !matches!(takeover, Takeover::Adopt) {
            std::fs::write(file, saved.to_string()).unwrap();
        }
        let t = start(home, true).await;
        publish_models(&t, "codex", "1.0.0", models);
        t
    };
    transcript_images(&t, next == MINI).await;
    BusyCodex {
        t,
        login,
        old_message,
        old_turn: old_turn.to_owned(),
        pid: pid_in(&output),
    }
}

async fn interrupt_before_adopted_turn_id(now: bool) {
    let _serial = SERIAL.lock().await;
    let BusyCodex {
        t,
        login,
        old_message,
        old_turn,
        ..
    } = busy_codex(
        if now {
            Takeover::StaleMessage
        } else {
            Takeover::StaleThread
        },
        DEFAULT,
    )
    .await;
    let mut w = t.watch().await;
    let response = if now {
        t.post(
            "/v1/agents/cx/messages",
            json!({"text":"next text","now":true}),
        )
        .await
    } else {
        photo(&t, false).await
    };
    let queued: SendMessageResponse = response.error_for_status().unwrap().json().await.unwrap();
    assert!(queued.queued && !queued.steered);
    if !now {
        let cancel = t.post("/v1/agents/cx/cancel", json!({})).await;
        assert_eq!(cancel.status(), 204);
    }
    w.until("pending cancellation", |e| matches!(&e.kind, EventKind::AgentWarning{message,..} if message.contains("取消请求待投递"))).await;
    let stop = t.post("/v1/agents/cx/stop", json!({})).await;
    assert_eq!(stop.status(), 409);
    assert!(stop.text().await.unwrap().contains("无需重复操作"));
    // With no native id the hub must keep the adopted waiter and its image
    // restriction. No synthetic completion or even a text start is safe.
    steer_photo(&t, false).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert_eq!(calls[0]["method"], "turn/start");
    assert!(!calls[0].to_string().contains("localImage"));

    // The next item supplies the native id. The CLI acknowledges the
    // interrupt but deliberately withholds turn/completed at checkpoint 1.
    std::fs::write(login.join("checkpoint-0"), []).unwrap();
    w.until("deferred interrupt", |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("interrupt received"))).await;
    steer_photo(&t, false).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 2, "{calls:?}");
    assert_eq!(calls[1]["method"], "turn/interrupt");
    assert_eq!(calls[1]["params"]["turnId"], old_turn);
    assert!(!w.seen.iter().any(|e| matches!(
        e.kind,
        EventKind::AgentTurnCompleted { .. } | EventKind::AgentTurnStarted { .. }
    )));

    std::fs::write(login.join("checkpoint-1"), []).unwrap();
    w.until("actual cancellation", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::Cancelled,..} if message_id == old_message)).await;
    w.until("queued message", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id == queued.message_id)).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 3, "{calls:?}");
    let next = &calls[2];
    assert_eq!(next["method"], "turn/start");
    assert_eq!(next["params"]["model"], MINI);
    assert!(
        w.output().contains("echo(model=mock-codex-mini,"),
        "{}",
        w.output()
    );
    if now {
        assert!(
            next["params"]["input"][0]["text"]
                .as_str()
                .unwrap()
                .contains("next text")
        );
        assert!(!next.to_string().contains("localImage"));
    } else {
        assert_eq!(next["params"]["input"].as_array().unwrap().len(), 2);
        assert_photo(next, "turn/start");
    }
    finish(t).await;
}

#[tokio::test]
async fn silent_adopted_turn_is_cancelled_by_its_saved_id_before_photo_delivery() {
    cancel_silent_turn(false).await;
}

#[tokio::test]
async fn start_reply_timeout_keeps_the_started_turn_and_its_queued_photo() {
    cancel_silent_turn(true).await;
}

async fn cancel_silent_turn(delayed_reply: bool) {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    std::fs::write(login.join("mock-turns.jsonl"), []).unwrap();
    let models = json!([{"id":DEFAULT,"image":false},{"id":MINI,"image":true}]);
    publish_models(&t, "codex", "1.0.0", models.clone());
    add_codex(&t).await;
    let mut w = t.watch().await;
    let input = if delayed_reply {
        "[slow] [start-reply 130000] [hold-interrupt]"
    } else {
        "[slow]"
    };
    let first = t.send("cx", input).await;
    w.until(
        "working",
        |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("working")),
    )
    .await;
    t.post("/v1/agents/cx/model", json!({"model":MINI}))
        .await
        .error_for_status()
        .unwrap();
    let checkpoint = t
        .paths
        .runtimes()
        .join(format!("{}.turn", t.agent("cx").await.id));
    let saved: Value = serde_json::from_slice(&std::fs::read(&checkpoint).unwrap()).unwrap();
    assert_eq!(saved[1], first["message_id"]);
    let t = if delayed_reply {
        t
    } else {
        let t = start(leave(t).await, true).await;
        publish_models(&t, "codex", "1.0.0", models);
        t
    };
    let mut w = t.watch().await;
    let queued: SendMessageResponse = photo(&t, false)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(queued.queued && !queued.steered);
    if delayed_reply {
        // Advance only the in-process Hub beyond the 120s RPC timeout.
        // The mock CLI still has the original turn and hasn't answered.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(121)).await;
        tokio::time::resume();
        w.until("start timeout", |e| matches!(&e.kind, EventKind::AgentWarning{message,..} if message.contains("turn/start 回执超时"))).await;
        steer_photo(&t, false).await;
    }
    assert_eq!(requests(&login).len(), 1);
    assert_eq!(
        t.post("/v1/agents/cx/cancel", json!({})).await.status(),
        204
    );
    if delayed_reply {
        w.until("interrupt acknowledged", |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("interrupt received"))).await;
        steer_photo(&t, false).await;
        let calls = requests(&login);
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert_eq!(calls[1]["method"], "turn/interrupt");
        assert_eq!(calls[1]["params"]["turnId"], saved[2]);
        std::fs::write(login.join("checkpoint-0"), []).unwrap();
    }
    // The mock only wakes for the exact (thread, turn) pair. No more
    // output or user input will supply an ID after adoption.
    w.until("silent cancellation", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::Cancelled,..} if json!(message_id) == first["message_id"])).await;
    assert!(
        !w.seen
            .iter()
            .any(|e| matches!(e.kind, EventKind::AgentTurnStarted { .. }))
    );
    w.until("queued image", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id == queued.message_id)).await;
    assert!(!checkpoint.exists());
    let calls = requests(&login);
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[1]["method"], "turn/interrupt");
    assert_eq!(
        calls[1]["params"]["threadId"],
        calls[0]["params"]["threadId"]
    );
    assert_eq!(calls[1]["params"]["turnId"], saved[2]);
    assert_eq!(calls[2]["params"]["model"], MINI);
    assert_eq!(
        calls[2]["params"]["threadId"],
        calls[0]["params"]["threadId"]
    );
    assert!(w.output().contains("echo(model=mock-codex-mini,"));
    assert_eq!(calls[2]["params"]["input"].as_array().unwrap().len(), 2);
    assert_photo(&calls[2], "turn/start");
    finish(t).await;
}

pub(super) async fn shared_peer(
    t: &TestHub,
    pid: &str,
) -> (crossagents_api_types::AgentId, common::Watcher) {
    add(t, "peer", "codex", DEFAULT).await;
    let peer = t.agent("peer").await.id;
    let mut peer_events = t.watch().await;
    t.send("peer", "[checkpoints] peer").await;
    peer_events.until("shared process", |e| matches!(&e.kind, EventKind::AgentOutput{id,text,..} if *id == peer && text.contains("checkpoint=0"))).await;
    assert_eq!(pid_in(&peer_events.output()), pid);
    (peer, peer_events)
}

#[tokio::test]
async fn stopping_a_live_image_turn_preserves_only_its_own_steer_permission() {
    let _serial = SERIAL.lock().await;
    let BusyCodex {
        t,
        login,
        old_turn,
        old_message,
        pid,
    } = busy_codex(Takeover::None, MINI).await;
    let (peer, mut peer_events) = shared_peer(&t, &pid).await;
    let mut w = t.watch().await;
    assert_eq!(t.post("/v1/agents/cx/stop", json!({})).await.status(), 409);
    steer_photo(&t, true).await;
    image_is_rejected(&t).await;
    let queued = t.send("cx", "next text").await;
    for step in 0..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    w.until("image turn", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id == old_message)).await;
    w.until("text turn", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if json!(message_id) == queued["message_id"])).await;
    peer_events.until("peer completion", |e| matches!(e.kind, EventKind::AgentTurnCompleted{id,stop_reason:StopReason::EndTurn,..} if id == peer)).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 4);
    assert_photo(&calls[2], "turn/steer");
    assert_eq!(calls[2]["params"]["expectedTurnId"], old_turn);
    assert_eq!(calls[3]["method"], "turn/start");
    assert_eq!(calls[3]["params"]["model"], DEFAULT);
    assert!(!calls[3].to_string().contains("localImage"));
    finish(t).await;
}

#[tokio::test]
async fn stop_cannot_reopen_a_shared_busy_thread_for_text_then_image_steer() {
    stop_shared_turn(false, true).await;
}

#[tokio::test]
async fn stop_cannot_reopen_a_shared_busy_thread_for_an_ordinary_image() {
    stop_shared_turn(true, true).await;
}

#[tokio::test]
async fn stop_keeps_live_shared_thread_until_completion_before_text_then_image_steer() {
    stop_shared_turn(false, false).await;
}

#[tokio::test]
async fn stop_keeps_live_shared_thread_until_completion_before_an_ordinary_image() {
    stop_shared_turn(true, false).await;
}

async fn stop_shared_turn(image: bool, adopt: bool) {
    let _serial = SERIAL.lock().await;
    let BusyCodex {
        t,
        login,
        old_message,
        old_turn,
        pid,
    } = busy_codex(
        if adopt {
            Takeover::Adopt
        } else {
            Takeover::None
        },
        DEFAULT,
    )
    .await;
    let cx = t.agent("cx").await.id;
    let (peer, mut peer_events) = shared_peer(&t, &pid).await;
    let mut w = t.watch().await;
    let initial = requests(&login);
    assert_eq!(initial.len(), 2);
    let thread = &initial[0]["params"]["threadId"];
    assert!(thread.is_string());
    assert_ne!(thread, &initial[1]["params"]["threadId"]);

    async fn reject_stop(t: &TestHub) {
        let stop = t.post("/v1/agents/cx/stop", json!({})).await;
        assert_eq!(stop.status(), 409);
        assert!(stop.text().await.unwrap().contains("Codex 轮次尚未结束"));
    }
    reject_stop(&t).await;
    let response = if image {
        photo(&t, false).await
    } else {
        t.post("/v1/agents/cx/messages", json!({"text":"next text"}))
            .await
    };
    let queued: SendMessageResponse = response.error_for_status().unwrap().json().await.unwrap();
    assert!(queued.queued && !queued.steered);
    steer_photo(&t, false).await;
    assert_eq!(requests(&login), initial);

    // Even after the native id arrives the turn is still busy. A repeat
    // stop must leave both the queued message and the old route intact.
    std::fs::write(login.join("checkpoint-0"), []).unwrap();
    w.until("old turn id", |e| matches!(&e.kind, EventKind::AgentOutput{id,text,..} if *id == cx && text.contains("checkpoint=1"))).await;
    reject_stop(&t).await;
    steer_photo(&t, false).await;
    let steer: SendMessageResponse = t
        .post(
            "/v1/agents/cx/messages",
            json!({"text":"old text","steer":true}),
        )
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(steer.steered);
    let busy = requests(&login);
    assert_eq!(busy.len(), 3);
    assert_eq!(busy[2]["method"], "turn/steer");
    assert_eq!(busy[2]["params"]["expectedTurnId"], old_turn);
    assert!(!busy.iter().any(|r| r.to_string().contains("localImage")));

    if !adopt {
        assert_eq!(
            t.post("/v1/agents/cx/cancel", json!({})).await.status(),
            204
        );
        w.until("acknowledged interrupt", |e| matches!(&e.kind, EventKind::AgentOutput{id,text,..} if *id == cx && text.contains("interrupt received"))).await;
        reject_stop(&t).await;
        steer_photo(&t, false).await;
        let calls = requests(&login);
        assert_eq!(calls.len(), 4);
        assert_eq!(calls[3]["method"], "turn/interrupt");
        assert_eq!(calls[3]["params"]["turnId"], old_turn);
        assert_eq!(&calls[3]["params"]["threadId"], thread);
    }
    let expected = if adopt {
        StopReason::EndTurn
    } else {
        StopReason::Cancelled
    };
    for step in 1..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    w.until("old completion", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason,..} if message_id == old_message && stop_reason == expected)).await;
    w.until("original queued delivery", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id == queued.message_id)).await;
    peer_events.until("peer completion", |e| matches!(e.kind, EventKind::AgentTurnCompleted{id,stop_reason:StopReason::EndTurn,..} if id == peer)).await;
    let calls = requests(&login);
    let count = if adopt { 4 } else { 5 };
    assert_eq!(calls.len(), count);
    let next = calls.last().unwrap();
    assert_eq!(next["method"], "turn/start");
    assert_eq!(&next["params"]["threadId"], thread);
    assert_eq!(next["params"]["model"], MINI);
    if image {
        assert_photo(next, "turn/start");
    } else {
        assert!(
            next["params"]["input"][0]["text"]
                .as_str()
                .unwrap()
                .contains("next text")
        );
        assert!(!next.to_string().contains("localImage"));
    }

    // The guard expires with this specific turn. With the peer still live
    // the same process can now safely resume the original thread.
    assert_eq!(t.post("/v1/agents/cx/stop", json!({})).await.status(), 204);
    let reopened: SendMessageResponse = photo(&t, false)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    w.until("resumed photo", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if message_id == reopened.message_id)).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), count + 1);
    assert_eq!(&calls[count]["params"]["threadId"], thread);
    assert_photo(&calls[count], "turn/start");
    finish(t).await;
}

#[tokio::test]
async fn disconnected_switch_commits_before_an_idle_photo_can_be_sent() {
    disconnected_switch(false, false).await;
}

#[tokio::test]
async fn disconnected_switch_commits_before_a_photo_can_queue() {
    disconnected_switch(true, false).await;
}

#[tokio::test]
async fn disconnected_switch_rolls_back_a_failed_save_before_photo_delivery() {
    disconnected_switch(true, true).await;
}

async fn disconnected_switch(busy: bool, fail_save: bool) {
    use crossagents_store_sqlite::{SqliteStore, sqlx};
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    std::fs::write(login.join("mock-turns.jsonl"), []).unwrap();
    publish_models(
        &t,
        "codex",
        "1.0.0",
        json!([
            {"id": DEFAULT, "image": false}, {"id": MINI, "image": true}
        ]),
    );
    add(&t, "cx", "codex", MINI).await;
    let mut w = t.watch().await;
    if busy {
        t.send("cx", "[checkpoints]").await;
        w.until(
            "held turn",
            |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=0")),
        )
        .await;
    } else {
        completed_codex_turn(&t).await;
    }
    transcript_images(&t, true).await;
    let agent = t.agent("cx").await;
    let db = SqliteStore::open(&t.paths.db()).await.unwrap();
    if fail_save {
        sqlx::query("CREATE TRIGGER reject_switch BEFORE UPDATE OF model ON agents BEGIN SELECT RAISE(ABORT, 'failed save'); END")
            .execute(db.pool()).await.unwrap();
    }
    let mut lock = db.pool().acquire().await.unwrap();
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *lock)
        .await
        .unwrap();
    // Drop the HTTP client while the switch is waiting for SQLite.
    let error = t
        .client
        .post(format!("{}/v1/agents/cx/model", t.base))
        .bearer_auth(&t.hub.token)
        .json(&json!({"model": DEFAULT}))
        .timeout(Duration::from_millis(900))
        .send()
        .await
        .unwrap_err();
    assert!(error.is_timeout(), "{error}");
    // A second admission must still be waiting for the decision.
    {
        let support = t.hub.runtime.attachment_support(&agent);
        tokio::pin!(support);
        let blocked = tokio::time::timeout(Duration::from_millis(400), &mut support).await;
        sqlx::query("ROLLBACK").execute(&mut *lock).await.unwrap();
        drop(lock);
        assert!(blocked.is_err(), "model lock released on disconnect");
        assert_eq!(support.await.unwrap().unwrap().image, fail_save);
    }
    let expected = if fail_save { MINI } else { DEFAULT };
    let saved = t.agent("cx").await;
    assert_eq!(saved.model.as_deref(), Some(expected));
    assert_eq!(
        saved.config[crossagents_core::driver::VERIFIED_MODEL]["image"],
        fail_save
    );
    transcript_images(&t, fail_save).await;
    let response = photo(&t, false).await;
    let message = if fail_save {
        let receipt: SendMessageResponse =
            response.error_for_status().unwrap().json().await.unwrap();
        assert!(receipt.queued && !receipt.steered);
        json!(receipt.message_id)
    } else {
        assert_eq!(response.status(), 400);
        assert!(response.text().await.unwrap().contains("photo.png"));
        t.send("cx", "next text").await["message_id"].clone()
    };
    if busy {
        assert_eq!(requests(&login).len(), 1);
        for step in 0..3 {
            std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
        }
    }
    w.until("next turn", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if json!(message_id) == message)).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1]["method"], "turn/start");
    assert_eq!(calls[1]["params"]["model"], expected);
    if fail_save {
        assert_photo(&calls[1], "turn/start");
    } else {
        assert!(!calls[1].to_string().contains("localImage"));
    }
    db.close().await;
    finish(t).await;
}

#[tokio::test]
async fn queued_image_prevents_switch_and_reset_until_consumed() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    let login = test_login(&t).await;
    std::fs::write(login.join("mock-turns.jsonl"), []).unwrap();
    let models = json!([{"id":DEFAULT, "image":false}, {"id":MINI, "image":true}]);
    publish_models(&t, "codex", "1.0.0", models.clone());
    add(&t, "cx", "codex", MINI).await;
    let mut w = t.watch().await;
    t.send("cx", "[checkpoints]").await;
    w.until(
        "started",
        |e| matches!(&e.kind, EventKind::AgentOutput{text,..} if text.contains("checkpoint=0")),
    )
    .await;
    let queued: SendMessageResponse = photo(&t, false)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(queued.queued && !queued.steered);
    let before = t.agent("cx").await;
    async fn reject(t: &TestHub, target: Option<&str>) {
        let response = t.post("/v1/agents/cx/model", json!({"model":target})).await;
        assert_eq!(response.status(), 409, "{}", response.text().await.unwrap());
        assert!(response.text().await.unwrap().contains("图片"));
    }
    reject(&t, Some(DEFAULT)).await;
    reject(&t, None).await;
    let t = start(leave(t).await, true).await;
    publish_models(&t, "codex", "1.0.0", models);
    reject(&t, None).await;
    let after = t.agent("cx").await;
    assert_eq!(after.model, before.model);
    assert_eq!(after.config, before.config);
    transcript_images(&t, true).await;
    let mut w = t.watch().await;
    for step in 0..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    w.until("queued image", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id, stop_reason:StopReason::EndTurn,..} if message_id == queued.message_id)).await;
    let calls = requests(&login);
    assert_eq!(calls.len(), 2);
    assert_photo(&calls[1], "turn/start");
    assert_eq!(calls[1]["params"]["model"], MINI);
    t.post("/v1/agents/cx/model", json!({"model":null}))
        .await
        .error_for_status()
        .unwrap();
    transcript_images(&t, false).await;
    t.hub
        .runtime
        .stop(&crossagents_core::AgentKey::Id(before.id))
        .await
        .unwrap();
    transcript_images(&t, false).await;
    assert!(!t.hub.runtime.is_live(before.id).await);
    finish(t).await;
}
