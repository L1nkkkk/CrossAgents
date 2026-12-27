//! The ACP driver against the mock agent process.

use std::time::Duration;

use crossagents_core::{
    DriverSession, OutputStream, PermissionPolicy, SessionEvent, SessionEventKind, StopReason,
    ToolStatus,
};
use crossagents_drivers::acp::{AcpLaunch, AcpOptions, AcpSession};
use tokio::sync::mpsc;

fn launch() -> AcpLaunch {
    AcpLaunch {
        program: env!("CARGO_BIN_EXE_crossagents-mock-agent").into(),
        args: vec![],
        env: vec![],
        env_remove: vec![],
        cwd: std::env::temp_dir(),
    }
}

async fn start(
    permission: PermissionPolicy,
    model: Option<&str>,
    instructions: Option<&str>,
) -> (AcpSession, mpsc::UnboundedReceiver<SessionEvent>) {
    let (tx, rx) = mpsc::unbounded_channel();
    let session = AcpSession::start(AcpOptions {
        launch: launch(),
        mcp_servers: vec![],
        permission,
        model: model.map(Into::into),
        effort: None,
        resume: None,
        instructions: instructions.map(Into::into),
        events: tx,
    })
    .await
    .unwrap();
    (session, rx)
}

fn drain_text(rx: &mut mpsc::UnboundedReceiver<SessionEvent>) -> (String, Vec<SessionEventKind>) {
    let mut text = String::new();
    let mut others = Vec::new();
    while let Ok(event) = rx.try_recv() {
        match event.kind {
            SessionEventKind::Output {
                stream: OutputStream::Text,
                text: t,
            } => text.push_str(&t),
            other => others.push(other),
        }
    }
    (text, others)
}

#[tokio::test]
async fn prompt_selects_model_and_mode_and_streams_output() {
    let (session, mut rx) = start(
        PermissionPolicy::Bypass,
        Some("haiku"),
        Some(
            "You are w1.

About you: careful with tests.",
        ),
    )
    .await;
    assert_eq!(
        session.agent_info.as_ref().unwrap().name,
        "crossagents-mock-agent"
    );
    assert_eq!(session.session_id(), "mock-session");

    let outcome = session.prompt("hello").await.unwrap();
    assert_eq!(outcome.stop_reason, StopReason::EndTurn);
    assert_eq!(outcome.turn_id, None);
    let (text, others) = drain_text(&mut rx);
    assert_eq!(
        text,
        "[instructions received] echo(model=mock-haiku,mode=bypassPermissions): hello"
    );
    assert!(
        others
            .iter()
            .any(|e| matches!(e, SessionEventKind::Usage { used: 42, .. }))
    );
    assert!(others.iter().any(|e| matches!(
        e,
        SessionEventKind::TurnCompleted {
            stop_reason: StopReason::EndTurn,
            ..
        }
    )));

    // Instructions are only sent once.
    session.prompt("again").await.unwrap();
    let (text, _) = drain_text(&mut rx);
    assert!(!text.contains("instructions"), "{text}");
    session.shutdown().await;
}

#[tokio::test]
async fn verified_selection_requires_the_real_option_even_when_a_name_or_substring_matches() {
    let (session, mut rx) = start(PermissionPolicy::Deny, None, None).await;
    for invalid in ["haiku", "Mock Haiku", "MOCK-HAIKU", "mock-haiku-low"] {
        assert!(session.set_model_exact(Some(invalid), None).await.is_err());
    }
    let failure = session
        .set_model_exact(Some("mock-haiku"), Some("high"))
        .await
        .unwrap_err();
    assert!(failure.to_string().contains("ACP effort"), "{failure}");
    session.prompt("before").await.unwrap();
    assert!(drain_text(&mut rx).0.contains("model=mock-opus"));
    session
        .set_model_exact(Some("mock-haiku"), None)
        .await
        .unwrap();
    session.prompt("after").await.unwrap();
    assert!(drain_text(&mut rx).0.contains("model=mock-haiku"));
    session.shutdown().await;
}

#[tokio::test]
async fn failed_exact_switch_restores_live_defaults_and_effort_even_after_protocol_reset() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let mut cli = launch();
    cli.args.push("--efforts".into());
    let session = AcpSession::start(AcpOptions {
        launch: cli,
        mcp_servers: vec![],
        permission: PermissionPolicy::Deny,
        model: None,
        effort: None,
        resume: None,
        instructions: None,
        events: tx,
    })
    .await
    .unwrap();
    session.set_model_exact(None, Some("high")).await.unwrap();
    assert!(
        session
            .set_model_exact(Some("mock-haiku"), Some("bad"))
            .await
            .is_err()
    );
    session.prompt("rejected").await.unwrap();
    assert!(
        drain_text(&mut rx)
            .0
            .contains("effort=high echo(model=mock-opus")
    );
    session
        .set_model_exact(Some("mock-haiku"), Some(""))
        .await
        .unwrap();
    session.prompt("cleared").await.unwrap();
    assert!(
        drain_text(&mut rx)
            .0
            .contains("effort=low echo(model=mock-haiku")
    );
    session.restore_model_exact().await.unwrap();
    session.prompt("rolled back").await.unwrap();
    assert!(
        drain_text(&mut rx)
            .0
            .contains("effort=high echo(model=mock-opus")
    );
    session
        .set_model_exact(Some("mock-opus"), Some(""))
        .await
        .unwrap();
    session.prompt("default").await.unwrap();
    assert!(
        drain_text(&mut rx)
            .0
            .contains("effort=low echo(model=mock-opus")
    );
    session.shutdown().await;
}

#[tokio::test]
async fn unknown_model_is_a_warning() {
    let (session, mut rx) = start(PermissionPolicy::Bypass, Some("gpt-9"), None).await;
    let (_, others) = drain_text(&mut rx);
    assert!(
        others.iter().any(
            |e| matches!(e, SessionEventKind::Warning { message } if message.contains("gpt-9"))
        ),
        "{others:?}"
    );
    session.shutdown().await;
}

#[tokio::test]
async fn permissions_follow_policy() {
    let (session, mut rx) = start(PermissionPolicy::Bypass, None, None).await;
    session.prompt("[tool] go").await.unwrap();
    let (text, others) = drain_text(&mut rx);
    assert!(text.starts_with("permission=yes"), "{text}");
    assert!(others.iter().any(|e| matches!(
        e,
        SessionEventKind::ToolCallUpdated {
            status: Some(ToolStatus::Completed),
            ..
        }
    )));
    session.shutdown().await;

    let (session, mut rx) = start(PermissionPolicy::Deny, None, None).await;
    session.prompt("[tool] go").await.unwrap();
    let (text, _) = drain_text(&mut rx);
    assert!(text.starts_with("permission=no"), "{text}");
    session.shutdown().await;
}

#[tokio::test]
async fn interrupt_stops_a_running_turn() {
    let (session, _rx) = start(PermissionPolicy::Bypass, None, None).await;
    let session = std::sync::Arc::new(session);
    let turn = tokio::spawn({
        let session = session.clone();
        async move { session.prompt("[slow]").await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    session.interrupt().await.unwrap();
    let outcome = tokio::time::timeout(Duration::from_secs(5), turn)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(outcome.stop_reason, StopReason::Cancelled);
    session.shutdown().await;
}

#[tokio::test]
async fn crash_is_reported() {
    let (session, mut rx) = start(PermissionPolicy::Bypass, None, None).await;
    assert!(session.prompt("[crash]").await.is_err());
    let exited = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(SessionEvent {
                kind: SessionEventKind::Exited { .. },
                ..
            }) = rx.recv().await
            {
                return;
            }
        }
    })
    .await;
    assert!(exited.is_ok(), "no Exited event");
}

#[tokio::test]
async fn shutdown_is_not_reported_as_exit() {
    let (session, mut rx) = start(PermissionPolicy::Bypass, None, None).await;
    session.shutdown().await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let (_, others) = drain_text(&mut rx);
    assert!(
        !others
            .iter()
            .any(|e| matches!(e, SessionEventKind::Exited { .. })),
        "{others:?}"
    );
}

#[tokio::test]
async fn compact_is_a_private_prompt() {
    let (session, mut rx) = start(PermissionPolicy::Bypass, None, None).await;
    session.compact().await.unwrap();
    assert!(drain_text(&mut rx).0.is_empty());
    session.prompt("after compact").await.unwrap();
    assert!(drain_text(&mut rx).0.contains("after compact"));
    session.shutdown().await;
}

#[tokio::test]
async fn optional_operations_are_unsupported() {
    let (session, _rx) = start(PermissionPolicy::Bypass, None, None).await;
    for result in [
        session.suspend().await,
        session.rollback("t", false).await,
        session.set_model(Some("m"), None).await,
    ] {
        assert!(
            matches!(result, Err(crossagents_core::CoreError::Unsupported(_))),
            "{result:?}"
        );
    }
    session.shutdown().await;
}

#[tokio::test]
async fn failed_rollback_closes_acp_before_another_prompt() {
    for after_persistence_failure in [false, true] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut cli = launch();
        cli.args.push("--reject-restore".into());
        let session = AcpSession::start(AcpOptions {
            launch: cli,
            mcp_servers: vec![],
            permission: PermissionPolicy::Deny,
            model: None,
            effort: None,
            resume: None,
            instructions: None,
            events: tx,
        })
        .await
        .unwrap();
        let err = if after_persistence_failure {
            session
                .set_model_exact(Some("mock-haiku"), None)
                .await
                .unwrap();
            session.restore_model_exact().await.unwrap_err()
        } else {
            session
                .set_model_exact(Some("mock-haiku"), Some("high"))
                .await
                .unwrap_err()
        };
        assert!(err.to_string().contains("restore rejected"), "{err}");
        assert!(session.prompt("must not arrive").await.is_err());
        let (text, events) = drain_text(&mut rx);
        assert!(text.is_empty());
        assert!(
            events
                .iter()
                .any(|e| matches!(e, SessionEventKind::Exited { .. }))
        );
    }
}
