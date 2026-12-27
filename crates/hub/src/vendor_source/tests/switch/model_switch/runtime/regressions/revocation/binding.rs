//! Learn only from the login and target used by the dispatched turn.
use super::*;
use crossagents_core::driver::VERIFIED_MODEL;
use crossagents_orchestrator::approval::unusable_for;

#[tokio::test]
async fn remote_results_never_modify_or_consume_local_refusals() {
    let f = Fixture::start().await;
    let hub = hub_for(&f, vec![]).await;
    codex_login(&f, &hub).await;
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    let local: Agent = create(&hub, "test", "demo-a", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let db = hub.bus.store();
    for node in ["remote-one", "remote-two"] {
        let mut remote = local.clone();
        remote.node = Some(node.into());
        crate::runtime::test_turn_result(&hub.bus, &remote, false).await;
        assert_eq!(
            create(&hub, "test", "demo-fast", "").await.status(),
            StatusCode::CREATED
        );
        hub.runtime.validate_template(local.id).await.unwrap();
        let mut here = local.clone();
        here.node = Some("LOCAL".into());
        crate::runtime::test_turn_result(&hub.bus, &here, false).await;
        crate::runtime::test_turn_result(&hub.bus, &remote, true).await;
        assert!(
            unusable_for(db.as_ref(), &remote, None)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            unusable_for(db.as_ref(), &local, None)
                .await
                .unwrap()
                .is_some()
        );
        denied(&hub, &request(&f, "codex"), Some(&local)).await;
        let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/test/models").await;
        assert!(!rows.iter().any(|m| m.id == "demo-a"));
        crate::runtime::test_turn_result(&hub.bus, &here, true).await;
    }
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn implicit_login_owns_rejection_until_codex_resets_its_override() {
    let f = Fixture::start().await;
    fs::write(f.home.path().join("models"), "demo-a").unwrap();
    fs::write(f.home.path().join("include-default"), "").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    codex_login(&f, &hub).await;
    let req =
        json!({"plugin":"codex","model":"demo-a","role":"worker","cwd":f.home.path(),"config":{}});
    let a: Agent = post(&hub, "/v1/agents", req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    let saved: Agent = create(&hub, "test", "demo-fast", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = AgentKey::Id(a.id);
    hub.runtime.start(&key).await.unwrap();
    let db = hub.bus.store();
    let stored = db.get_agent(&key).await.unwrap();
    assert!(stored.config.get("account").is_none());
    assert_eq!(stored.config[VERIFIED_MODEL]["account"], "test");
    assert!(crossagents_core::driver::selected_model_account(&stored).is_none());
    fs::write(f.home.path().join("reject"), "").unwrap();
    turn(&hub, &a).await;
    denied(&hub, &request(&f, "codex"), Some(&saved)).await;
    assert!(
        db.unavailable_model("codex", "", "demo-a")
            .await
            .unwrap()
            .is_none()
    );
    fs::remove_file(f.home.path().join("reject")).unwrap();
    turn(&hub, &a).await;
    assert!(
        db.unavailable_model("codex", "test", "demo-a")
            .await
            .unwrap()
            .is_none()
    );
    // The process stays on the first account even when it is no longer the sole login.
    login(
        &f,
        &hub,
        "other",
        json!([{"slug":"demo-a","visibility":"list"}]),
    )
    .await;
    let switched = hub
        .runtime
        .set_model(&key, Some("demo-fast".into()), None)
        .await
        .unwrap();
    assert!(switched.config.get("account").is_none());
    assert_eq!(
        crossagents_core::driver::selected_model_account(&switched),
        Some("test")
    );
    fs::write(f.home.path().join("reject"), "").unwrap();
    turn(&hub, &a).await;
    assert!(
        db.unavailable_model("codex", "test", "demo-a")
            .await
            .unwrap()
            .is_some()
    );
    for account in ["", "other"] {
        assert!(
            db.unavailable_model("codex", account, "demo-a")
                .await
                .unwrap()
                .is_none()
        );
    }
    denied(&hub, &request(&f, "codex"), Some(&saved)).await;
    assert_eq!(
        create(&hub, "other", "demo-fast", "").await.status(),
        StatusCode::CREATED
    );
    hub.runtime.stop(&key).await.unwrap();
    let rejected = hub.runtime.validate_template(a.id).await.unwrap_err();
    assert!(rejected.to_string().contains("重新选择"), "{rejected}");
    assert!(
        unusable_for(db.as_ref(), &switched, None)
            .await
            .unwrap()
            .is_some()
    );
    assert!(hub.runtime.start(&key).await.is_err());
    assert_eq!(db.get_agent(&key).await.unwrap().config, switched.config);
    db.clear_unavailable_model("codex", "test", "demo-a")
        .await
        .unwrap();
    hub.runtime.validate_template(a.id).await.unwrap();
    let mut redirected = switched.clone();
    redirected.config["account"] = "other".into();
    assert!(
        hub.runtime
            .validate_saved_model(&mut redirected)
            .await
            .is_err()
    );
    hub.runtime.start(&key).await.unwrap();
    let reset = hub.runtime.set_model(&key, None, None).await.unwrap();
    assert!(reset.model.is_none());
    assert!(crossagents_core::driver::selected_model_account(&reset).is_none());
    assert_eq!(reset.config[VERIFIED_MODEL]["id"], "fixture-default");
    turn(&hub, &a).await;
    assert!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .contains("rejected fixture-default")
    );
    assert!(
        db.unavailable_model("codex", "test", "fixture-default")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db.unavailable_model("codex", "test", "demo-a")
            .await
            .unwrap()
            .is_none()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn clear_keeps_with_target_through_failed_write_then_reopen_drops_it() {
    let f = Fixture::start().await;
    fs::write(
        f.home.path().join("models"),
        "  demo-a thinking_effort=low\n  demo-old thinking_effort=low\n",
    )
    .unwrap();
    let hub = native(&f, "with", DriverKind::WITH_NATIVE).await;
    let token = candidate(&f, &hub, "with", "1.0.0", A).await;
    activate(&hub, "with", &token).await;
    let req = json!({"plugin":"with","model":"demo-fast","role":"worker","cwd":f.home.path(),"config":{}});
    let a: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = AgentKey::Id(a.id);
    hub.runtime.start(&key).await.unwrap();
    let cleared = hub.runtime.set_model(&key, None, None).await.unwrap();
    assert!(cleared.model.is_none());
    let db = crossagents_store_sqlite::SqliteStore::open(&crate::Paths::new(f.home.path()).db())
        .await
        .unwrap();
    crossagents_store_sqlite::sqlx::query("CREATE TRIGGER fail_model BEFORE UPDATE OF model ON agents BEGIN SELECT RAISE(ABORT, 'test settings failure'); END").execute(db.pool()).await.unwrap();
    let err = hub
        .runtime
        .set_model(&key, Some("demo-old".into()), None)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("test settings failure"), "{err}");
    crossagents_store_sqlite::sqlx::query("DROP TRIGGER fail_model")
        .execute(db.pool())
        .await
        .unwrap();
    let db = hub.bus.store();
    assert_eq!(db.get_agent(&key).await.unwrap().config, cleared.config);
    fs::write(f.home.path().join("reject"), "").unwrap();
    turn(&hub, &a).await;
    let log = f.home.path().join("calls");
    assert!(fs::read_to_string(&log).unwrap().contains("--model=demo-a"));
    assert!(
        db.unavailable_model("with", "", "demo-a")
            .await
            .unwrap()
            .is_some()
    );
    assert_eq!(
        post(&hub, "/v1/agents", req).await.status(),
        StatusCode::CONFLICT
    );
    assert!(
        hub.runtime
            .set_model(&key, Some("demo-fast".into()), None)
            .await
            .is_err()
    );
    hub.runtime.stop(&key).await.unwrap();
    db.clear_unavailable_model("with", "", "demo-a")
        .await
        .unwrap();
    turn(&hub, &a).await;
    assert!(
        !fs::read_to_string(&log)
            .unwrap()
            .lines()
            .last()
            .unwrap()
            .contains("--model=demo-a")
    );
    assert!(
        db.unavailable_model("with", "", "demo-a")
            .await
            .unwrap()
            .is_none()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn a_late_with_error_belongs_to_the_started_turn_after_a_successful_switch() {
    let f = Fixture::start().await;
    fs::write(
        f.home.path().join("models"),
        "  demo-a thinking_effort=low\n  demo-old thinking_effort=low\n",
    )
    .unwrap();
    let hub = native(&f, "with", DriverKind::WITH_NATIVE).await;
    let token = candidate(&f, &hub, "with", "1.0.0", A).await;
    activate(&hub, "with", &token).await;
    let req = json!({"plugin":"with","model":"demo-fast","role":"worker","cwd":f.home.path()});
    let a: Agent = post(&hub, "/v1/agents", req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = AgentKey::Id(a.id);
    let log = f.home.path().join("calls");
    let hold = f.home.path().join("hold");
    fs::write(&hold, "").unwrap();
    fs::write(f.home.path().join("reject"), "").unwrap();
    tokio::join!(turn(&hub, &a), async {
        tokio::time::timeout(std::time::Duration::from_secs(8), async {
            while !fs::read_to_string(&log)
                .unwrap_or_default()
                .contains("--model=demo-a")
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        hub.runtime
            .set_model(&key, Some("demo-old".into()), None)
            .await
            .unwrap();
        fs::remove_file(hold).unwrap();
    });
    let db = hub.bus.store();
    assert!(
        db.unavailable_model("with", "", "demo-a")
            .await
            .unwrap()
            .is_some()
    );
    assert!(
        db.unavailable_model("with", "", "demo-old")
            .await
            .unwrap()
            .is_none()
    );
    turn(&hub, &a).await;
    assert!(
        fs::read_to_string(log)
            .unwrap()
            .lines()
            .last()
            .unwrap()
            .contains("--model=demo-old")
    );
    assert!(
        db.unavailable_model("with", "", "demo-old")
            .await
            .unwrap()
            .is_some()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}
