//! Real account providers, each pointed at a fixture CLI. No login flow, network
//! credentials or prewarmed Hub quota are required.
use super::*;
use crossagents_drivers::qoder_native::QoderRegion;
use crossagents_plugins::{
    claude_account::ClaudeAccounts, codebuddy_account::CodebuddyAccounts,
    cursor_account::CursorAccounts, qoder_account::QoderAccounts,
};

fn provider(f: &Fixture, name: &str) -> Arc<dyn AccountProvider> {
    let script = f.home.path().join("account.mjs");
    fs::write(&script, r#"
import fs from 'node:fs';
const args = process.argv.slice(2);
const file = name => new URL('./' + name, import.meta.url);
const state = () => fs.readFileSync(file("state"), "utf8");
const mode = state();
const control = args.includes("--input-format");
const login = args.includes("status") || (control && fs.existsSync(file("buddy")));
const print = obj => console.log(JSON.stringify(obj));
if (login) {
  fs.appendFileSync(file("probes"), mode + "\n");
  if (mode === "hang") {
    fs.writeFileSync(file("waiting"), "");
    for (let i = 0; i < 400 && state() === mode; i++)
      await new Promise(resolve => setTimeout(resolve, 100));
    process.exit(1);
  }
  if (mode === "offline") process.exit(1);
}
const ok = mode === "in";
if (args[0] === "auth") print({loggedIn:ok});
else if (args[0] === "status") print(args.includes("--format") ? {isAuthenticated:ok} : {logged_in:ok});
else if (args[0] === "models") console.log("Available models\n\ndemo-a - Demo A");
else if (args[0] === "--list-models") console.log("demo-a");
else if (control) {
  const lines = (await import("node:readline")).createInterface({input:process.stdin});
  for await (const line of lines) {
    const {request_id,request} = JSON.parse(line);
    const response = request.subtype === "initialize" ?
      {account:ok ? {type:"test"} : null, models:[{id:"demo-a", value:"demo-a"}]} : {};
    print({type:"control_response",response:{subtype:"success",request_id,response}});
    if (login || request.subtype !== "initialize") break;
  }
} else process.exit(1);
"#).unwrap();
    let command = Some(vec!["node".into(), script.display().to_string()]);
    match name {
        "cursor" => Arc::new(CursorAccounts::new(command)),
        "qoder" => Arc::new(QoderAccounts::new(command)),
        "qoder-cn" => Arc::new(QoderAccounts::with_command(QoderRegion::China, command)),
        "codebuddy" => {
            fs::write(f.home.path().join("buddy"), "").unwrap();
            Arc::new(CodebuddyAccounts::new(command))
        }
        "claude" => {
            let file = f
                .home
                .path()
                .join(if cfg!(windows) { "probe.cmd" } else { "probe" });
            #[cfg(windows)]
            fs::write(&file, "@node \"%~dp0account.mjs\" %*\r\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt as _;
                fs::write(
                    &file,
                    "#!/bin/sh\nexec node \"$(dirname \"$0\")/account.mjs\" \"$@\"\n",
                )
                .unwrap();
                fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
            }
            Arc::new(ClaudeAccounts::new(file.display().to_string()))
        }
        _ => unreachable!(),
    }
}

async fn signed_in(
    f: &Fixture,
    name: &str,
    driver: DriverKind,
) -> (crate::RunningHub, Value, Agent) {
    let state = f.home.path().join("state");
    let probes = f.home.path().join("probes");
    fs::write(&state, "in").unwrap();
    fs::write(f.home.path().join("models"), "demo-a").unwrap();
    let hub = native(f, name, driver).await;
    let accounts = hub.runtime.test_model_catalog().0;
    accounts.set_external_providers([(name.into(), provider(f, name))].into_iter().collect());
    let token = candidate(f, &hub, name, "1.0.0", A).await;
    activate(&hub, name, &token).await;
    let home = f.home.path().join("test");
    fs::create_dir(&home).unwrap();
    let account = serde_json::from_value(json!({
        "id":"test","provider":name,"label":"test","home":home,
        "created_at":chrono::Utc::now()
    }))
    .unwrap();
    hub.bus.store().insert_account(&account).await.unwrap();
    let req = request(f, name);
    let saved: Agent = post(&hub, "/v1/agents", req.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/test/models").await;
    assert!(rows.iter().any(|m| m.id == "demo-a"));
    assert_eq!(fs::read_to_string(&probes).unwrap(), "in\n");

    (hub, req, saved)
}

#[tokio::test]
async fn cursor_cache_cannot_clear_a_later_model_rejection() {
    let f = Fixture::start().await;
    let (hub, req, saved) = signed_in(&f, "cursor", DriverKind::CURSOR_NATIVE).await;
    let probes = f.home.path().join("probes");
    let db = hub.bus.store();
    db.record_unavailable_model("cursor", "test", "demo-a", "unsupported model")
        .await
        .unwrap();
    for _ in 0..2 {
        denied(&hub, &req, Some(&saved)).await;
        let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/test/models").await;
        assert!(rows.iter().all(|m| m.id != "demo-a"));
        let quota: QuotaResponse = get_json(&hub, "/v1/quota").await;
        assert!(quota.accounts[0].models.iter().all(|m| m.id != "demo-a"));
        assert!(
            db.unavailable_model("cursor", "test", "demo-a")
                .await
                .unwrap()
                .is_some()
        );
        assert_eq!(fs::read_to_string(&probes).unwrap(), "in\n");
    }
    synced(&hub).await;
    ready(&hub, "cursor").await;
    assert_eq!(fs::read_to_string(&probes).unwrap(), "in\nin\n");
    assert!(
        db.unavailable_model("cursor", "test", "demo-a")
            .await
            .unwrap()
            .is_none()
    );
    restored(&hub, &req, &saved).await;
    hub.shutdown();
    hub.wait().await.unwrap();
}

async fn check(name: &str, driver: DriverKind) {
    let f = Fixture::start().await;
    let (hub, req, saved) = signed_in(&f, name, driver).await;
    let state = f.home.path().join("state");
    let probes = f.home.path().join("probes");
    // Every provider sharing the status cache must preserve later refusals.
    hub.bus
        .store()
        .record_unavailable_model(name, "test", "demo-a", "unsupported model")
        .await
        .unwrap();
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/test/models").await;
    assert!(rows.iter().all(|m| m.id != "demo-a"));
    denied(&hub, &req, Some(&saved)).await;
    assert_eq!(fs::read_to_string(&probes).unwrap(), "in\n");
    fs::write(&state, "out").unwrap();
    synced(&hub).await;
    let failure = wait_refresh(&hub, name, ModelRefresh::Failed).await;
    assert!(failure.refresh_error.unwrap().contains("signed out"));
    revoked(&hub, &req, Some(&saved), false).await;
    assert_eq!(fs::read_to_string(&probes).unwrap(), "in\nout\n");

    // A blocked subprocess cannot undo the last definitive logout.
    fs::write(&state, "hang").unwrap();
    synced(&hub).await;
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !f.home.path().join("waiting").exists() {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(31)).await;
    tokio::time::resume();
    wait_refresh(&hub, name, ModelRefresh::Failed).await;
    fs::write(&state, "offline").unwrap();
    denied(&hub, &req, Some(&saved)).await;
    synced(&hub).await;
    wait_refresh(&hub, name, ModelRefresh::Failed).await;
    revoked(&hub, &req, Some(&saved), false).await;
    fs::write(&state, "in").unwrap();
    synced(&hub).await;
    ready(&hub, name).await;
    restored(&hub, &req, &saved).await;
    assert_eq!(
        fs::read_to_string(probes).unwrap(),
        "in\nout\nhang\noffline\nin\n"
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn cursor_before_quota() {
    check("cursor", DriverKind::CURSOR_NATIVE).await;
}

#[tokio::test]
async fn claude_before_quota() {
    check("claude", DriverKind::CLAUDE_NATIVE).await;
}

#[tokio::test]
async fn codebuddy_before_quota() {
    check("codebuddy", DriverKind::CODEBUDDY_NATIVE).await;
}

#[tokio::test]
async fn qoder_before_quota() {
    check("qoder", DriverKind::QODER_NATIVE).await;
}

#[tokio::test]
async fn qoder_cn_before_quota() {
    check("qoder-cn", DriverKind::QODER_NATIVE).await;
}
