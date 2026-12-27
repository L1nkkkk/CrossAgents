//! Retiring one session must release only its thread. Archiving a team
//! must leave all sessions intact if one of those threads is still busy.
use super::*;
use crossagents_core::AgentKey;
use crossagents_drivers::host;

async fn wait_for_host_exit(t: &TestHub) {
    let runtimes = t.paths.runtimes();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !host::records(&runtimes).is_empty() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("idle dispatcher retained the last Codex session");
}

#[tokio::test]
async fn moving_an_idle_session_releases_the_only_host_just_like_stop() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), false).await;
    test_login(&t).await;
    add_codex(&t).await;
    let key = AgentKey::parse("cx");
    let pid = pid_in(&completed_codex_turn(&t).await);
    assert_eq!(host::records(&t.paths.runtimes()).len(), 1);
    let dir = tempfile::tempdir().unwrap();
    t.hub.runtime.place(&key, dir.path(), false).await.unwrap();
    wait_for_host_exit(&t).await;
    assert_ne!(pid_in(&completed_codex_turn(&t).await), pid);
    t.hub.runtime.stop(&key).await.unwrap();
    wait_for_host_exit(&t).await;
    images::finish(t).await;
}

#[tokio::test]
async fn moving_one_thread_keeps_the_peer_on_its_original_process() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), false).await;
    let login = test_login(&t).await;
    add_codex(&t).await;
    let pid = pid_in(&completed_codex_turn(&t).await);
    let (peer, mut events) = images::shared_peer(&t, &pid).await;
    let dir = tempfile::tempdir().unwrap();
    let key = AgentKey::parse("cx");
    t.hub.runtime.place(&key, dir.path(), false).await.unwrap();
    assert_eq!(pid_in(&completed_codex_turn(&t).await), pid);
    t.hub.runtime.stop(&key).await.unwrap();
    assert_eq!(host::records(&t.paths.runtimes()).len(), 1);
    for step in 0..3 {
        std::fs::write(login.join(format!("checkpoint-{step}")), []).unwrap();
    }
    events
        .until("uninterrupted peer", |e| {
            matches!(e.kind,
                EventKind::AgentTurnCompleted{id,stop_reason:StopReason::EndTurn,..} if id == peer
            )
        })
        .await;
    t.hub.runtime.stop(&AgentKey::Id(peer)).await.unwrap();
    wait_for_host_exit(&t).await;
    images::finish(t).await;
}

#[tokio::test]
async fn disconnected_archive_finishes_stopping_both_members_and_they_can_resume() {
    use crossagents_store_sqlite::{SqliteStore, sqlx};
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    test_login(&t).await;
    legacy_codex(&t).await;
    completed_codex_turn(&t).await;
    let root = t.agent("cx").await;
    let spawned = t
        .hub
        .orchestrator
        .call_tool(&root, "agent_spawn", json!({}))
        .await
        .unwrap();
    let child = t.agent(spawned["agent"].as_str().unwrap()).await;
    let mut w = t.watch().await;
    t.send(&child.id.to_string(), "warmup").await;
    w.until("child ready", |e| matches!(e.kind, EventKind::AgentTurnCompleted{id,stop_reason:StopReason::EndTurn,..} if id == child.id)).await;

    let db = SqliteStore::open(&t.paths.db()).await.unwrap();
    let mut lock = db.pool().acquire().await.unwrap();
    sqlx::query("BEGIN IMMEDIATE")
        .execute(&mut *lock)
        .await
        .unwrap();
    let error = t
        .client
        .post(format!("{}/v1/agents/cx/archive", t.base))
        .bearer_auth(&t.hub.token)
        .json(&json!({"archived":true}))
        .timeout(Duration::from_millis(900))
        .send()
        .await
        .unwrap_err();
    assert!(error.is_timeout(), "{error}");
    // The first stop is blocked publishing its status, the peer is still live.
    assert!(!t.hub.runtime.is_live(root.id).await);
    assert!(t.hub.runtime.is_live(child.id).await);
    tokio::time::sleep(Duration::from_millis(200)).await;
    sqlx::query("ROLLBACK").execute(&mut *lock).await.unwrap();
    drop(lock);
    db.close().await;
    w.until("archive after disconnect", |e| {
        matches!(&e.kind, EventKind::AgentUpdated { agent }
            if agent.id == child.id && agent.archived_at.is_some())
    })
    .await;
    let archived = t.agent("cx").await.archived_at;
    assert!(archived.is_some());
    assert_eq!(t.agent(&child.id.to_string()).await.archived_at, archived);
    for id in [root.id, child.id] {
        assert!(!t.hub.runtime.is_live(id).await);
    }
    t.post("/v1/agents/cx/archive", json!({"archived":false}))
        .await
        .error_for_status()
        .unwrap();
    for id in [root.id, child.id] {
        let receipt = t.send(&id.to_string(), "after restore").await;
        w.until("restored turn", |e| matches!(e.kind, EventKind::AgentTurnCompleted{message_id,stop_reason:StopReason::EndTurn,..} if json!(message_id) == receipt["message_id"])).await;
    }
    images::finish(t).await;
}

#[tokio::test]
async fn a_busy_recruit_vetoes_archiving_the_entire_conversation() {
    let _serial = SERIAL.lock().await;
    let t = start(tempfile::tempdir().unwrap(), true).await;
    test_login(&t).await;
    legacy_codex(&t).await;
    completed_codex_turn(&t).await;
    let caller = t.agent("cx").await;
    let spawned = t
        .hub
        .orchestrator
        .call_tool(&caller, "agent_spawn", json!({}))
        .await
        .unwrap();
    let child = t.agent(spawned["agent"].as_str().unwrap()).await;
    assert_eq!(child.recruiter(), Some(caller.id));
    let mut w = t.watch().await;
    t.send(&child.id.to_string(), "[slow]").await;
    w.until("busy recruit", |e| {
        matches!(&e.kind,
            EventKind::AgentOutput{id,text,..} if *id == child.id && text.contains("working")
        )
    })
    .await;
    let archive = || t.post("/v1/agents/cx/archive", json!({"archived":true}));
    let response = archive().await;
    assert_eq!(response.status(), 409, "{}", response.text().await.unwrap());
    for id in [caller.id, child.id] {
        assert!(t.agent(&id.to_string()).await.archived_at.is_none());
        assert!(t.hub.runtime.is_live(id).await);
    }
    t.post(&format!("/v1/agents/{}/cancel", child.id), json!({}))
        .await
        .error_for_status()
        .unwrap();
    w.until("cancelled recruit", |e| {
        matches!(e.kind,
            EventKind::AgentTurnCompleted{id,stop_reason:StopReason::Cancelled,..} if id == child.id
        )
    })
    .await;
    let response = archive().await;
    assert_eq!(response.status(), 200, "{}", response.text().await.unwrap());
    let archived = t.agent("cx").await.archived_at;
    assert!(archived.is_some());
    assert_eq!(t.agent(&child.id.to_string()).await.archived_at, archived);
    for id in [caller.id, child.id] {
        assert!(!t.hub.runtime.is_live(id).await);
    }
    images::finish(t).await;
}
