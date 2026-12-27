use super::*;
use crossagents_api_types::QuotaResponse;
use crossagents_core::{AccountProvider, DriverKind};
mod revocation;

async fn native(f: &Fixture, plugin: &str, driver: DriverKind) -> crate::RunningHub {
    native_with(f, plugin, driver, f.config()).await
}

async fn native_with(
    f: &Fixture,
    plugin: &str,
    driver: DriverKind,
    mut config: crate::HubConfig,
) -> crate::RunningHub {
    config.codex_usage_url = Some(f.source.url.clone());
    config.mcp_command = Some(vec![]);
    config.egress_default = Some(crossagents_core::EgressPolicy::AllowDirect);
    let cli = f.home.path().join("cli.mjs");
    fs::write(&cli, r#"
import fs from "node:fs";
const args = process.argv.slice(2);
const list = new URL("./models", import.meta.url);
const calls = new URL("./calls", import.meta.url);
if (args.includes("--version")) console.log("2.1.99");
else if (args[0] === "app-server") {
  const send = value => console.log(JSON.stringify(value));
  for await (const line of (await import("node:readline")).createInterface({input:process.stdin})) {
    const {method, id, params} = JSON.parse(line);
    if (id == null) continue;
    if (method === "model/list") {
      const model = fs.readFileSync(list, "utf8");
      if (model === "offline") send({id,error:{code:-32603,message:"offline"}});
      else if (model === "empty") send({id,result:{data:[],nextCursor:null}});
      else if (model === "malformed") send({id,result:{data:[],nextCursor:1}});
      else if (model === "timeout") continue;
      else {
        const data = [{model}];
        if (fs.existsSync(new URL("./include-default", import.meta.url)))
          data.push({model:"fixture-default", isDefault:true});
        send({id,result:{data}});
      }
    } else if (method === "config/read") {
      send({id,result:{config:{model:"fixture-default"}}});
    } else if (method === "thread/start") {
      fs.appendFileSync(calls, "open " + params.model + "\n");
      send({id,result:{thread:{id:"review-thread"},model:params.model}});
    } else if (method === "turn/start") {
      fs.appendFileSync(calls, "turn " + params.threadId + "\n");
      while (fs.existsSync(new URL("./hold", import.meta.url)))
        await new Promise(resolve => setTimeout(resolve, 20));
      if (fs.existsSync(new URL("./reject", import.meta.url))) {
        fs.appendFileSync(calls, "rejected " + params.model + "\n");
        send({id,error:{code:-32603,message:"unsupported model"}});
        continue;
      }
      const turn = {id:"test-turn",status:"completed"};
      send({id,result:{turn}});
      send({method:"turn/completed",params:{threadId:params.threadId,turn}});
    } else send({id,result:{}});
  }
} else if (args[0] === "models" && fs.existsSync(list) && fs.readFileSync(list, "utf8") === "timeout") {
  fs.writeFileSync(new URL("./waiting", import.meta.url), "");
  await new Promise(resolve => setTimeout(resolve, 30000));
} else if (["model", "models", "--list-models"].includes(args[0]))
  console.log(fs.existsSync(list) ? fs.readFileSync(list, "utf8") : "demo-a (Gemini test)");
else if (args[0]?.startsWith("--prompt=")) {
  fs.appendFileSync(calls, args.find(v => v.startsWith("--model=")) + "\n");
  console.log('{"type":"result","status":"success"}');
} else if (args.includes("--input-format") && args.includes("--model") && args.includes("--effort") && args.includes("demo-a")) {
  let model = args[args.indexOf("--model")+1];
  let effort = args[args.indexOf("--effort")+1];
  for await (const line of (await import("node:readline")).createInterface({input:process.stdin})) {
    const {type, request_id, request, uuid} = JSON.parse(line);
    if (type === "user") {
      fs.appendFileSync(calls, model + " " + effort + "\n");
      console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,user_message_uuid:uuid}));
    } else if (type === "control_request") {
      if (request.subtype === "set_model") { model = request.model; effort = "reset"; }
      const reject = request.settings?.effortLevel === "high";
      if (request.settings && !reject) effort = request.settings.effortLevel;
      console.log(JSON.stringify({type:"control_response",response:reject
        ? {subtype:"error",request_id,error:"rejected level"}
        : {subtype:"success",request_id,response:{}}}));
    }
  }
} else if (args[0] === "--input-format") {
  for await (const line of (await import("node:readline")).createInterface({input:process.stdin})) {
    fs.appendFileSync(calls, args[args.indexOf("--model")+1] + " " + args[args.indexOf("--effort")+1] + "\n");
    console.log('{"event":"init","conversation_id":"conv-1","init":{"cwd":"."}}');
    console.log('{"event":"result","result":{"conversation_id":"conv-1","status":"SUCCESS","response":"ok"}}');
  }
}
else if (args[0] === "chat") {
  fs.appendFileSync(new URL("./calls", import.meta.url), args.filter(v => /^--(model|reasoning-effort)=/.test(v)).join(" ") + "\n");
  console.log('{"type":"RUN_STARTED"}');
  while (fs.existsSync(new URL("./hold", import.meta.url)))
    await new Promise(resolve => setTimeout(resolve, 20));
  if (fs.existsSync(new URL("./reject", import.meta.url)))
    console.log('{"type":"RUN_ERROR","message":"unsupported model"}');
  else console.log('{"type":"RUN_FINISHED"}');
} else console.log("2.1.99");
"#).unwrap();
    let mut command = vec!["node".to_owned(), cli.display().to_string()];
    if plugin == "codex" {
        command.push("app-server".to_owned());
    }
    config.plugins.insert(
        plugin.into(),
        PluginConfig {
            driver: Some(driver),
            native_command: command.clone(),
            ..Default::default()
        },
    );
    let hub = crate::start_with_sources(config, f.sources())
        .await
        .unwrap();
    hub.runtime.plugins().get(plugin).unwrap().probe_cli().await;
    if plugin == "claude" {
        // Keep auth probes and the driver's MCP config inside the fixture.
        let provider: Arc<dyn AccountProvider> =
            Arc::new(crossagents_plugins::claude_account::ClaudeAccounts::new(
                f.home.path().join("no-real-cli").display().to_string(),
            ));
        hub.runtime
            .test_model_catalog()
            .0
            .set_external_providers([(plugin.into(), provider)].into_iter().collect());
    }
    if matches!(plugin, "gemini" | "antigravity") {
        let provider: Arc<dyn AccountProvider> = if plugin == "gemini" {
            Arc::new(crossagents_plugins::gemini_account::GeminiAccounts::new(
                Some(command),
                None,
                vec![],
            ))
        } else {
            Arc::new(
                crossagents_plugins::antigravity_account::AntigravityAccounts::new(
                    Some(command),
                    None,
                    vec![],
                ),
            )
        };
        hub.runtime
            .test_model_catalog()
            .0
            .set_external_providers([(plugin.into(), provider)].into_iter().collect());
    }
    hub
}

async fn candidate(
    f: &Fixture,
    hub: &crate::RunningHub,
    plugin: &str,
    version: &str,
    data: &str,
) -> String {
    let payload = data.replace("codex", plugin);
    let mut doc = index(version, &payload);
    // The shared index also contains Claude. Keep only the slot being tested.
    doc["model_overlays_v1"].as_array_mut().unwrap().truncate(1);
    let entry = &mut doc["model_overlays_v1"][0];
    entry["name"] = json!(plugin);
    entry["files"][0]["url"] = json!(format!("overlays/models/v1/{plugin}/{version}/models.json"));
    offer(&f.feed, doc, &payload);
    let catalog = synced(hub).await;
    let entry = catalog
        .model_overlays_v1
        .unwrap()
        .into_iter()
        .find(|e| e.name == plugin)
        .unwrap();
    entry.status.install_token.unwrap()
}

async fn ready(hub: &crate::RunningHub, name: &str) -> ModelOverlayStatus {
    wait_refresh(hub, name, ModelRefresh::Ready).await
}

async fn wait_refresh(
    hub: &crate::RunningHub,
    name: &str,
    expected: ModelRefresh,
) -> ModelOverlayStatus {
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        loop {
            let catalog: VendorSourcesResponse = get_json(hub, LIST).await;
            let row = catalog
                .model_overlays_v1
                .unwrap()
                .into_iter()
                .find(|e| e.name == name)
                .unwrap();
            if row.refresh != ModelRefresh::Pending {
                assert_eq!(row.refresh, expected, "{:?}", row.refresh_error);
                return row;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap()
}

async fn activate(hub: &crate::RunningHub, name: &str, token: &str) -> ModelOverlayStatus {
    post(
        hub,
        INSTALL,
        json!({"source_id":"official","name":format!("models:{name}"),"install_token":token}),
    )
    .await
    .error_for_status()
    .unwrap();
    ready(hub, name).await
}

async fn details(hub: &crate::RunningHub, name: &str) -> Vec<ModelInfo> {
    let plugins: ListPluginsResponse = get_json(hub, "/v1/plugins").await;
    plugins
        .plugins
        .into_iter()
        .find(|p| p.name == name)
        .unwrap()
        .model_details
        .unwrap()
}

async fn turn(hub: &crate::RunningHub, agent: &Agent) {
    let mut rx = hub.bus.subscribe();
    post(
        hub,
        &format!("/v1/agents/{}/messages", agent.id),
        json!({"text":"check"}),
    )
    .await
    .error_for_status()
    .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(15), async {
        while !matches!(rx.recv().await.unwrap().kind, crossagents_core::EventKind::AgentTurnCompleted {id,..} if id==agent.id) {}
    }).await.unwrap();
}

#[tokio::test]
async fn rejected_claude_effort_restores_actual_model_and_preserves_image_policy() {
    let f = Fixture::start().await;
    let hub = native(&f, "claude", DriverKind::CLAUDE_NATIVE).await;
    let home = f.home.path().join("claude-test");
    fs::create_dir(&home).unwrap();
    post(
        &hub,
        "/v1/accounts",
        json!({"id":"test","provider":"claude","home":home}),
    )
    .await
    .error_for_status()
    .unwrap();
    let data = r#"{"schema":1,"name":"codex","models":[{"id":"demo-a","efforts":["low"],"image":false},{"id":"demo-b","efforts":["high"],"image":true}]}"#;
    let token = candidate(&f, &hub, "claude", "1.0.0", data).await;
    post(
        &hub,
        INSTALL,
        json!({"source_id":"official","name":"models:claude","install_token":token}),
    )
    .await
    .error_for_status()
    .unwrap();
    let agent:Agent = post(&hub,"/v1/agents",json!({"plugin":"claude","role":"worker","model":"demo-a","cwd":home,"config":{"account":"test","effort":"low"}}))
        .await.error_for_status().unwrap().json().await.unwrap();
    let key = AgentKey::Id(agent.id);
    hub.runtime.start(&key).await.unwrap();
    let before = hub.bus.store().get_agent(&key).await.unwrap();
    let err = hub
        .runtime
        .set_model(&key, Some("demo-b".into()), Some("high".into()))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("rejected level"), "{err}");
    let after = hub.bus.store().get_agent(&key).await.unwrap();
    assert_eq!(after.model, before.model);
    assert_eq!(after.config, before.config);
    assert!(
        !hub.runtime
            .attachment_support(&after)
            .await
            .unwrap()
            .unwrap()
            .image
    );
    turn(&hub, &agent).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .trim(),
        "demo-a low"
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn signed_out_gemini_blocks_new_choices_and_saved_reviewers() {
    let f = Fixture::start().await;
    let hub = native(&f, "gemini", DriverKind::GEMINI_NATIVE).await;
    let home = f.home.path().join("signed-out");
    fs::create_dir_all(home.join(".gemini")).unwrap();
    post(
        &hub,
        "/v1/accounts",
        json!({"id":"gem","provider":"gemini","home":home}),
    )
    .await
    .error_for_status()
    .unwrap();
    let request = |model: &str| json!({"plugin":"gemini","model":model,"role":"worker","cwd":"","config":{"account":"gem"}});
    let old: Agent = post(&hub, "/v1/agents", request("demo-a"))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let token = candidate(&f, &hub, "gemini", "1.0.0", A).await;
    activate(&hub, "gemini", &token).await;
    let key = AgentKey::Id(old.id);
    assert_eq!(
        post(&hub, "/v1/agents", request("demo-fast"))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert!(
        hub.runtime
            .set_model(&key, Some("demo-fast".into()), None)
            .await
            .is_err()
    );
    assert!(hub.runtime.validate_template(old.id).await.is_err());
    assert_eq!(hub.bus.store().list_agents().await.unwrap().len(), 1);
    assert_eq!(
        hub.bus.store().get_agent(&key).await.unwrap().config,
        old.config
    );
    let quota: QuotaResponse = get_json(&hub, "/v1/quota").await;
    let status = &quota
        .accounts
        .iter()
        .find(|q| q.account.id == "gem")
        .unwrap()
        .status;
    assert!(!status.logged_in && status.note.is_some());
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn unbound_gemini_reads_the_cli_on_each_publication() {
    let f = Fixture::start().await;
    let write = |id: &str| fs::write(f.home.path().join("models"), format!("{id} (test)")).unwrap();
    write("demo-a");
    let hub = native(&f, "gemini", DriverKind::GEMINI_NATIVE).await;
    let driver = hub.runtime.plugins().local_driver("gemini", None).unwrap();
    let a = candidate(&f, &hub, "gemini", "1.0.0", A).await;
    activate(&hub, "gemini", &a).await;
    let old = driver.refresh_model_discovery().unwrap();
    write("demo-sync");
    let b = candidate(&f, &hub, "gemini", "2.0.0", B).await;
    ready(&hub, "gemini").await;
    assert_eq!(details(&hub, "gemini").await[0].id, "demo-sync");
    write("demo-b");
    let revision = activate(&hub, "gemini", &b).await.status.revision;
    assert_eq!(details(&hub, "gemini").await[0].id, "demo-b");
    write("demo-a");
    assert!(!old.await);
    let request =
        json!({"plugin":"gemini","model":"demo-fast","role":"worker","cwd":f.home.path()});
    let agent: Agent = post(&hub, "/v1/agents", request.clone())
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(agent.model.as_deref(), Some("demo-b"));
    turn(&hub, &agent).await;
    post(
        &hub,
        ROLLBACK,
        json!({"source_id":"official","name":"models:gemini","revision":revision}),
    )
    .await
    .error_for_status()
    .unwrap();
    ready(&hub, "gemini").await;
    assert_eq!(details(&hub, "gemini").await[0].id, "demo-a");
    let second: Agent = post(&hub, "/v1/agents", request)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    turn(&hub, &second).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["--model=demo-b", "--model=demo-a"]
    );
    fs::write(f.home.path().join("models"), "").unwrap();
    synced(&hub).await;
    wait_refresh(&hub, "gemini", ModelRefresh::Failed).await;
    assert_eq!(driver.models(), ["demo-a"]);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn qoder_replaces_only_successful_current_cli_results() {
    let f = Fixture::start().await;
    let list = f.home.path().join("models");
    fs::write(&list, "demo-a").unwrap();
    let hub = native(&f, "qoder", DriverKind::QODER_NATIVE).await;
    let driver = hub.runtime.plugins().local_driver("qoder", None).unwrap();
    assert_eq!(driver.models(), ["demo-a"]);
    let old = driver.refresh_model_discovery().unwrap();
    fs::write(&list, "demo-b").unwrap();
    let b = candidate(&f, &hub, "qoder", "1.0.0", B).await;
    activate(&hub, "qoder", &b).await;
    assert_eq!(details(&hub, "qoder").await[0].id, "demo-b");
    fs::write(&list, "obsolete").unwrap();
    assert!(!old.await);
    fs::write(&list, "").unwrap();
    synced(&hub).await;
    wait_refresh(&hub, "qoder", ModelRefresh::Failed).await;
    assert_eq!(driver.models(), ["demo-b"]);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn agy_refreshes_account_variants_without_rebinding_an_open_session() {
    let f = Fixture::start().await;
    let write = |level: &str| {
        fs::write(
            f.home.path().join("models"),
            format!("demo-1\ndemo-1-{level}"),
        )
        .unwrap()
    };
    write("low");
    let name = "antigravity";
    let hub = native(&f, name, DriverKind::ANTIGRAVITY_NATIVE).await;
    let account = serde_json::from_value(json!({"id":"agy","provider":name,"label":"test","home":f.home.path(),"created_at":chrono::Utc::now()})).unwrap();
    hub.bus.store().insert_account(&account).await.unwrap();
    let data = A.replace("demo-a", "demo-1");
    let token = candidate(&f, &hub, name, "1.0.0", &data).await;
    activate(&hub, name, &token).await;
    let request = |level: &str| json!({"plugin":name,"model":"demo-fast","role":"worker","cwd":f.home.path(),"config":{"account":"agy","effort":level}});
    let agent: Agent = post(&hub, "/v1/agents", request("low"))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    hub.runtime.start(&AgentKey::Id(agent.id)).await.unwrap();
    write("high");
    synced(&hub).await;
    ready(&hub, name).await;
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/agy/models").await;
    assert_eq!(
        rows.iter().find(|m| m.id == "demo-1").unwrap().efforts,
        Some(vec!["high".into()])
    );
    assert!(
        !post(&hub, "/v1/agents", request("low"))
            .await
            .status()
            .is_success()
    );
    let second: Agent = post(&hub, "/v1/agents", request("high"))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    turn(&hub, &agent).await;
    turn(&hub, &second).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .lines()
            .collect::<Vec<_>>(),
        ["demo-1 low", "demo-1 high"]
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn native_gemini_does_not_advertise_or_save_effort() {
    let f = Fixture::start().await;
    let hub = native(&f, "gemini", DriverKind::GEMINI_NATIVE).await;
    let home = f.home.path().join("gem");
    fs::create_dir_all(home.join(".gemini")).unwrap();
    fs::write(
        home.join(".gemini/oauth_creds.json"),
        r#"{"access_token":"temporary"}"#,
    )
    .unwrap();
    post(
        &hub,
        "/v1/accounts",
        json!({"id":"gem","provider":"gemini","home":home}),
    )
    .await
    .error_for_status()
    .unwrap();
    let token = candidate(&f, &hub, "gemini", "1.0.0", A).await;
    activate(&hub, "gemini", &token).await;
    let q: QuotaResponse = get_json(&hub, "/v1/quota").await;
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/gem/models").await;
    assert_eq!(rows[0].id, "demo-a");
    assert_eq!(rows[0].efforts, Some(vec![]));
    assert_eq!(
        rows,
        q.accounts
            .iter()
            .find(|a| a.account.id == "gem")
            .unwrap()
            .models
    );
    assert_eq!(rows, details(&hub, "gemini").await);
    let request = |effort: &str| json!({"plugin":"gemini","model":"demo-fast","role":"worker","cwd":"","config":{"account":"gem","effort":effort}});
    assert!(
        !post(&hub, "/v1/agents", request("high"))
            .await
            .status()
            .is_success()
    );
    let agent: Agent = post(&hub, "/v1/agents", request(""))
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let key = AgentKey::Id(agent.id);
    assert!(
        hub.runtime
            .set_model(&key, Some("demo-fast".into()), Some("high".into()))
            .await
            .is_err()
    );
    assert_eq!(
        hub.bus.store().get_agent(&key).await.unwrap().config,
        agent.config
    );
    hub.runtime
        .set_model(&key, Some("demo-fast".into()), Some(String::new()))
        .await
        .unwrap();
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn cli_only_discovery_follows_sync_install_and_rollback_without_driver_replacement() {
    let f = Fixture::start().await;
    let write = |name: &str, level: &str| {
        fs::write(
            f.home.path().join("models"),
            format!("  {name} thinking_effort={level}\n"),
        )
        .unwrap()
    };
    write("demo-a", "low");
    let hub = native(&f, "with", DriverKind::WITH_NATIVE).await;
    let driver = hub.runtime.plugins().local_driver("with", None).unwrap();
    let a = candidate(&f, &hub, "with", "1.0.0", A).await;
    activate(&hub, "with", &a).await;
    assert_eq!(
        details(&hub, "with").await[0].efforts,
        Some(vec!["low".into()])
    );
    let agent: Agent = post(&hub, "/v1/agents", json!({"plugin":"with","model":"demo-fast","role":"worker","cwd":"","config":{"effort":"low"}})).await.error_for_status().unwrap().json().await.unwrap();
    let key = AgentKey::Id(agent.id);
    hub.runtime.start(&key).await.unwrap();
    let path = format!("/v1/agents/{}/model", agent.id);
    for clear_first in [false, true] {
        if clear_first {
            hub.runtime.set_model(&key, None, None).await.unwrap();
        }
        let before = hub.bus.store().get_agent(&key).await.unwrap();
        let res = post(&hub, &path, json!({"effort":"high"})).await;
        assert_eq!(res.status(), StatusCode::CONFLICT);
        let after = hub.bus.store().get_agent(&key).await.unwrap();
        assert_eq!(after.config, before.config);
        assert_eq!(after.model, before.model);
        turn(&hub, &agent).await;
        assert_eq!(
            fs::read_to_string(f.home.path().join("calls"))
                .unwrap()
                .lines()
                .last(),
            Some("--model=demo-a --reasoning-effort=low")
        );
    }
    post(&hub, &path, json!({"effort":""}))
        .await
        .error_for_status()
        .unwrap();
    let stale = driver.refresh_model_discovery().unwrap();
    write("demo-sync", "medium");
    let token = candidate(&f, &hub, "with", "2.0.0", B).await;
    ready(&hub, "with").await;
    assert_eq!(details(&hub, "with").await[0].id, "demo-sync");
    write("demo-b", "medium");
    let b = activate(&hub, "with", &token).await;
    assert_eq!(details(&hub, "with").await[0].id, "demo-b");
    write("obsolete", "low");
    assert!(!stale.await);
    assert_eq!(driver.models(), ["demo-b"]);
    let switched = hub
        .runtime
        .set_model(&key, Some("demo-fast".into()), Some("medium".into()))
        .await
        .unwrap();
    assert_eq!(switched.model.as_deref(), Some("demo-b"));
    turn(&hub, &agent).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .lines()
            .last(),
        Some("--model=demo-b --reasoning-effort=medium")
    );
    for clear in [None, Some(String::new())] {
        let saved = hub.runtime.set_model(&key, None, clear).await.unwrap();
        let stored = hub.bus.store().get_agent(&key).await.unwrap();
        let marker = crossagents_core::driver::VERIFIED_MODEL;
        assert!(saved.model.is_none());
        assert_eq!(stored.config[marker], switched.config[marker]);
        assert_eq!(stored.config[marker]["image"], false);
        assert!(
            !hub.runtime
                .attachment_support(&stored)
                .await
                .unwrap()
                .unwrap()
                .image
        );
    }
    turn(&hub, &agent).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .lines()
            .last(),
        Some("--model=demo-b")
    );
    write("demo-a", "high");
    post(
        &hub,
        ROLLBACK,
        json!({"source_id":"official","name":"models:with","revision":b.status.revision}),
    )
    .await
    .error_for_status()
    .unwrap();
    ready(&hub, "with").await;
    assert_eq!(
        details(&hub, "with").await[0].efforts,
        Some(vec!["high".into()])
    );
    assert_eq!(
        hub.runtime
            .set_model(&key, Some("demo-fast".into()), Some("high".into()))
            .await
            .unwrap()
            .model,
        agent.model
    );
    assert!(Arc::ptr_eq(
        &driver,
        &hub.runtime.plugins().local_driver("with", None).unwrap()
    ));
    assert!(hub.runtime.is_live(agent.id).await);
    // A failed read cannot replace the last reliable CLI result with fallback.
    fs::write(f.home.path().join("models"), "").unwrap();
    synced(&hub).await;
    wait_refresh(&hub, "with", ModelRefresh::Failed).await;
    assert_eq!(driver.models(), ["demo-a"]);
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn a_saved_reviewer_blocks_both_continuation_paths_before_any_new_round() {
    let f = Fixture::start().await;
    fs::write(f.home.path().join("models"), "demo-a").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    login(
        &f,
        &hub,
        "work",
        json!([{"slug":"demo-a","visibility":"list"}]),
    )
    .await;
    update(&f, &hub, "1.0.0", A).await;
    let lead: Agent = create(&hub, "work", "auto", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let repo = f.home.path().join("work-repo");
    fs::create_dir(&repo).unwrap();
    let reviewer: Agent = post(
        &hub,
        "/v1/agents",
        json!({
            "plugin":"codex","role":"worker","model":"demo-fast","cwd":repo,
            "config":{"account":"work","effort":"high"}
        }),
    )
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    let live: Agent = post(
        &hub,
        "/v1/agents",
        json!({
            "plugin":"codex","role":"worker","model":"demo-fast","cwd":repo,
            "config":{"account":"work","effort":"high"}
        }),
    )
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    // start installs the event pump. Wait for the persisted session event
    // before using its ID as the baseline for the rejected reviewer moves.
    let mut events = hub.bus.subscribe();
    hub.runtime.start(&AgentKey::Id(live.id)).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while !matches!(
            events.recv().await.unwrap().kind,
            crossagents_core::EventKind::AgentSessionStarted { id, .. } if id == live.id
        ) {}
    })
    .await
    .unwrap();
    let session = hub.bus.store().last_session_id(live.id).await.unwrap();
    assert_eq!(session.as_deref(), Some("review-thread"));
    let group = hub
        .orchestrator
        .create_work_group("history", repo.clone(), lead.id)
        .await
        .unwrap();
    let now = chrono::Utc::now();
    let old: crossagents_core::Run = serde_json::from_value(json!({
        "work_id":group.id, "id":crossagents_core::RunId::new(),"title":"done","request":"first","planner":lead.id,
        "status":"completed","config":{"worker":lead.id,"reviewer":reviewer.id,"max_parallel":1,"max_attempts":1},
        "repo":repo,"base_branch":"","branch":"","in_place":true,"created_at":now,"updated_at":now
    })).unwrap();
    hub.bus.store().insert_run(&old).await.unwrap();
    update(&f, &hub, "2.0.0", B).await;
    let req = json!({"title":"again","request":"next"});
    let res = post(&hub, &format!("/v1/works/{}/runs", group.id), req.clone()).await;
    assert_eq!(res.status(), StatusCode::CONFLICT);
    let reason = res.text().await.unwrap();
    assert!(reason.contains("重新选择"), "{reason}");
    let error = hub
        .orchestrator
        .call_tool(&lead, "run_next", req)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("重新选择"), "{error}");
    let mut worker_only = old.clone();
    worker_only.config.worker = reviewer.id;
    worker_only.config.reviewer = None;
    hub.bus.store().update_run(&worker_only).await.unwrap();
    let err = hub
        .orchestrator
        .create_work_round(group.id, "again".into(), None, None)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("重新选择"), "{err}");
    hub.bus.store().update_run(&old).await.unwrap();
    let runs = hub.bus.store().list_runs().await.unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0].config.reviewer, Some(reviewer.id));
    assert_eq!(fs::read_dir(&repo).unwrap().count(), 0);

    // A reviewer named after the run was created bypasses default-template validation.
    let mut running = old.clone();
    running.status = crossagents_core::RunStatus::Running;
    running.config.reviewer = None;
    hub.bus.store().update_run(&running).await.unwrap();
    hub.bus
        .store()
        .claim_agent(&crossagents_core::AgentClaim::new(
            lead.id,
            running.id,
            None,
            crossagents_core::ClaimRole::Lead,
            false,
        ))
        .await
        .unwrap();
    let task: crossagents_core::Task = serde_json::from_value(json!({
        "id":crossagents_core::TaskId::new(), "run_id":old.id, "key":"passed",
        "title":"done","spec":{"goal":"test"},"attempts":1,"status":"passed",
        "worktree":repo.join("task"),"created_at":now,"updated_at":now
    }))
    .unwrap();
    hub.bus.store().insert_task(&task).await.unwrap();
    assert!(!hub.runtime.is_live(reviewer.id).await);
    for (reviewer, fresh) in [(&reviewer, false), (&live, false), (&live, true)] {
        let err = hub
            .orchestrator
            .call_tool(
                &lead,
                "review_request",
                json!({"task_id":task.id,"reviewer":reviewer.name,"fresh":fresh}),
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("重新选择"), "{err}");
        let after = hub.bus.store().get_task(task.id).await.unwrap();
        assert_eq!(after.status, crossagents_core::TaskStatus::Passed);
        assert_eq!(after.report.review_attempt, 0);
        assert!(after.reviewer.is_none());
        assert!(
            hub.bus
                .store()
                .claim_of(reviewer.id)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            hub.bus
                .store()
                .get_agent(&AgentKey::Id(reviewer.id))
                .await
                .unwrap()
                .cwd,
            repo
        );
        assert!(hub.runtime.is_live(live.id).await);
        assert_eq!(
            hub.bus.store().last_session_id(live.id).await.unwrap(),
            session
        );
        assert!(!repo.join("task").exists());
    }
    turn(&hub, &live).await;
    assert_eq!(
        fs::read_to_string(f.home.path().join("calls")).unwrap(),
        "open demo-a\nturn review-thread\n"
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn a_collaborator_cannot_reinterpret_a_resolved_id_after_publication() {
    let f = Fixture::start().await;
    let hub = hub_for(&f, vec![]).await;
    login(
        &f,
        &hub,
        "collab",
        json!([{"slug":"demo-a","visibility":"list"}]),
    )
    .await;
    update(&f, &hub, "1.0.0", A).await;
    let agent: Agent = post(
        &hub,
        "/v1/agents",
        json!({"plugin":"codex","role":"worker","model":"auto","cwd":"","config":{"account":"collab"}}),
    )
    .await
    .error_for_status()
    .unwrap()
    .json()
    .await
    .unwrap();
    use crossagents_orchestrator::AgentHost;
    let (accounts, models) = hub.runtime.test_model_catalog();
    let host = crate::collab::HubHost {
        runtime: hub.runtime.clone(),
        bus: hub.bus.clone(),
        accounts,
        models,
        home: f.home.path().to_owned(),
    };
    let key = AgentKey::Id(agent.id);
    let (resolved, received) = tokio::sync::oneshot::channel();
    let (release, wait) = tokio::sync::oneshot::channel();
    let like = agent.clone();
    let switching = tokio::spawn(async move {
        let generation = host.model_revision(&like);
        let id = host
            .recruit_model(&like, "codex", "demo-fast", &["demo-a".into()], true)
            .await
            .unwrap()
            .unwrap();
        resolved.send(id.clone()).unwrap();
        wait.await.unwrap();
        host.set_resolved_model(like.id, id, generation).await
    });
    assert_eq!(received.await.unwrap(), "demo-a");
    let next = r#"{"schema":1,"name":"codex","models":[{"id":"demo-b","aliases":["demo-a"]}]}"#;
    fs::write(
        f.home.path().join("collab/models_cache.json"),
        json!({"models":[{"slug":"demo-b","visibility":"list"}]}).to_string(),
    )
    .unwrap();
    update(&f, &hub, "2.0.0", next).await;
    ready(&hub, "codex").await;
    release.send(()).unwrap();
    assert!(matches!(
        switching.await.unwrap(),
        Err(crossagents_core::CoreError::Conflict(_))
    ));
    assert_eq!(
        hub.bus.store().get_agent(&key).await.unwrap().model,
        agent.model
    );
    assert_eq!(
        hub.runtime
            .set_model(&key, Some("demo-a".into()), None)
            .await
            .unwrap()
            .model
            .as_deref(),
        Some("demo-b")
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn codex_offline_refresh_does_not_promote_stale_disk_or_clear_rejections() {
    let f = Fixture::start().await;
    let path = f.home.path().join("models");
    fs::write(&path, "demo-old").unwrap();
    let hub = native(&f, "codex", DriverKind::CODEX_NATIVE).await;
    login(
        &f,
        &hub,
        "stale",
        json!([{"slug":"demo-a","visibility":"list","input_modalities":["image"]}]),
    )
    .await;
    let token = candidate(&f, &hub, "codex", "1.0.0", A).await;
    activate(&hub, "codex", &token).await;
    let old: Agent = create(&hub, "stale", "demo-old", "")
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        create(&hub, "stale", "demo-fast", "").await.status(),
        StatusCode::CONFLICT
    );
    fs::write(&path, "offline").unwrap();
    let token = candidate(&f, &hub, "codex", "2.0.0", &A.replace("Demo A", "New name")).await;
    let mut revision = String::new();
    for step in 0..3 {
        if step == 1 {
            apply(&hub, &token).await.error_for_status().unwrap();
        } else if step == 2 {
            revert(&hub, &revision).await.error_for_status().unwrap();
        }
        let status = wait_refresh(&hub, "codex", ModelRefresh::Failed).await;
        revision = status.status.revision.unwrap();
        let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/stale/models").await;
        assert_eq!(
            rows.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["demo-old"]
        );
        let q: QuotaResponse = get_json(&hub, "/v1/quota").await;
        assert_eq!(q.accounts[0].models, rows);
        assert_eq!(q.accounts[0].models_known, Some(true));
        assert_eq!(
            create(&hub, "stale", "demo-fast", "").await.status(),
            StatusCode::CONFLICT
        );
        assert!(
            hub.runtime
                .set_model(&AgentKey::Id(old.id), Some("demo-fast".into()), None)
                .await
                .is_err()
        );
    }
    hub.bus
        .store()
        .record_unavailable_model("codex", "stale", "demo-old", "unsupported model")
        .await
        .unwrap();
    let rows: Vec<ModelInfo> = get_json(&hub, "/v1/accounts/stale/models").await;
    assert!(rows.is_empty());
    fs::write(&path, "demo-a").unwrap();
    synced(&hub).await;
    ready(&hub, "codex").await;
    assert!(
        create(&hub, "stale", "demo-fast", "")
            .await
            .status()
            .is_success()
    );
    hub.shutdown();
    hub.wait().await.unwrap();
}

#[tokio::test]
async fn gemini_login_is_scoped_in_both_read_orders_and_a_failed_read_is_unknown() {
    for first in ["a", "b"] {
        let f = Fixture::start().await;
        let hub = native(&f, "gemini", DriverKind::GEMINI_NATIVE).await;
        let token = candidate(&f, &hub, "gemini", "1.0.0", A).await;
        activate(&hub, "gemini", &token).await;
        for id in ["a", "b", "unknown"] {
            let home = f.home.path().join(id);
            fs::create_dir_all(home.join(".gemini")).unwrap();
            if id != "b" {
                fs::write(
                    home.join(".gemini/oauth_creds.json"),
                    if id == "a" {
                        r#"{"access_token":"temporary"}"#
                    } else {
                        "{"
                    },
                )
                .unwrap();
            }
            post(
                &hub,
                "/v1/accounts",
                json!({"id":id,"provider":"gemini","home":home}),
            )
            .await
            .error_for_status()
            .unwrap();
        }
        let accounts = hub.runtime.test_model_catalog().0;
        assert_eq!(
            accounts.status(first).await.unwrap().logged_in,
            first == "a"
        );
        assert!(accounts.status("unknown").await.unwrap().login_unknown);
        let q: QuotaResponse = get_json(&hub, "/v1/quota").await;
        for id in ["a", "b", "unknown"] {
            let account = q.accounts.iter().find(|a| a.account.id == id).unwrap();
            assert_eq!(account.status.logged_in, id == "a");
            let rows: Vec<ModelInfo> = get_json(&hub, &format!("/v1/accounts/{id}/models")).await;
            assert_eq!(rows, account.models);
            assert_eq!(rows.is_empty(), id == "b");
            let request = |model: &str| json!({"plugin":"gemini","model":model,"role":"worker","cwd":"","config":{"account":id}});
            let result = post(&hub, "/v1/agents", request("demo-fast")).await;
            if id == "b" {
                assert_eq!(result.status(), StatusCode::CONFLICT);
                continue;
            }
            let agent: Agent = result.error_for_status().unwrap().json().await.unwrap();
            hub.runtime.validate_template(agent.id).await.unwrap();
            hub.runtime
                .set_model(&AgentKey::Id(agent.id), Some("demo-fast".into()), None)
                .await
                .unwrap();
        }
        hub.shutdown();
        hub.wait().await.unwrap();
    }
}

#[tokio::test]
async fn startup_and_publication_only_probe_the_target_cli() {
    let f = Fixture::start().await;
    let mut config = f.config();
    let sentinel = f.home.path().join("unrelated.mjs");
    fs::write(
        &sentinel,
        r#"import fs from "node:fs";
fs.writeFileSync(new URL("./unrelated-ran", import.meta.url), "called");"#,
    )
    .unwrap();
    config.plugins.get_mut("gemini").unwrap().native_command =
        vec!["node".into(), sentinel.display().to_string()];
    fs::write(
        f.home.path().join("models"),
        "  demo-a thinking_effort=low\n",
    )
    .unwrap();
    let hub = native_with(&f, "with", DriverKind::WITH_NATIVE, config).await;
    let token = candidate(&f, &hub, "with", "1.0.0", A).await;
    activate(&hub, "with", &token).await;
    let req = json!({"plugin":"with","model":"demo-fast","role":"worker","cwd":f.home.path()});
    let agent: Agent = post(&hub, "/v1/agents", req)
        .await
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    turn(&hub, &agent).await;
    assert!(
        fs::read_to_string(f.home.path().join("calls"))
            .unwrap()
            .contains("--model=demo-a")
    );
    hub.shutdown();
    hub.wait().await.unwrap();
    assert!(!f.home.path().join("unrelated-ran").exists());
}
