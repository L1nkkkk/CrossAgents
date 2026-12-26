//! Exercise the real runtime, event log and node protocol with a recording driver.
use super::*;
use crossagents_core::{Driver, DriverKind, Role, TurnOutcome};
use crossagents_node::{LocalDriverInfo, NodeService, RemoteNode, SingleDriverSource, memory_pair};
use crossagents_plugins::DriverWrap;

struct Node(Arc<RemoteNode>);

impl DriverWrap for Node {
    fn wrap(&self, plugin: &str, kind: DriverKind, local: Arc<dyn Driver>) -> Arc<dyn Driver> {
        Arc::new(
            self.0
                .driver(plugin, Some(kind), Arc::new(LocalDriverInfo::new(local))),
        )
    }
}

struct Recorder(mpsc::UnboundedSender<String>);

#[async_trait]
impl Driver for Recorder {
    fn name(&self) -> &str {
        "codex"
    }
    fn kind(&self) -> DriverKind {
        DriverKind::CODEX_NATIVE
    }
    fn capabilities(&self) -> Capabilities {
        Capabilities {
            resume: true,
            structured_diff: true,
            ..Default::default()
        }
    }
    fn models(&self) -> Vec<String> {
        vec![]
    }
    async fn open(&self, spec: SessionSpec) -> Result<Box<dyn DriverSession>, CoreError> {
        self.0.send("open".into()).unwrap();
        self.session(spec)
    }
    async fn resume(
        &self,
        id: &str,
        spec: SessionSpec,
    ) -> Result<Box<dyn DriverSession>, CoreError> {
        self.0.send(format!("resume {id}")).unwrap();
        self.session(spec)
    }
}

impl Recorder {
    fn session(&self, spec: SessionSpec) -> Result<Box<dyn DriverSession>, CoreError> {
        spec.events
            .send(
                SessionEventKind::Started {
                    session_id: self.session_id().into(),
                }
                .into(),
            )
            .unwrap();
        Ok(Box::new(Self(self.0.clone())))
    }
}

#[async_trait]
impl DriverSession for Recorder {
    fn session_id(&self) -> &str {
        "vendor-thread"
    }
    async fn prompt(&self, text: &str) -> Result<TurnOutcome, CoreError> {
        self.0.send(text.into()).unwrap();
        Ok(TurnOutcome {
            stop_reason: StopReason::EndTurn,
            turn_id: None,
        })
    }
    async fn interrupt(&self) -> Result<(), CoreError> {
        Ok(())
    }
    async fn shutdown(&self) {}
}

#[tokio::test]
async fn first_message_resumes_the_vendor_thread_even_before_exit_is_processed() {
    tokio::time::timeout(Duration::from_secs(10), async {
        let (tx, mut calls) = mpsc::unbounded_channel();
        let driver = Arc::new(Recorder(tx));
        let source = Arc::new(SingleDriverSource {
            plugin: "codex".into(),
            driver: driver.clone(),
        });
        let (link, server) = memory_pair();
        let server = Arc::new(server);
        let node = Arc::new(RemoteNode::new(Arc::new(link)));
        let spawn = || tokio::spawn(NodeService::new(source.clone()).run(server.clone()));
        let mut service = spawn();
        let store = Arc::new(
            crossagents_store_sqlite::SqliteStore::open_in_memory()
                .await
                .unwrap(),
        );
        let bus = Arc::new(EventBus::new(store.clone()));
        let mut events = bus.subscribe();
        let plugins = PluginRegistry::with_config(&Default::default())
            .with_wrap(Arc::new(Node(node.clone())));
        let runtime = Runtime::new(bus, plugins);
        let agent: Agent = serde_json::from_value(serde_json::json!({
            "id": AgentId::new(), "name": "Remote", "plugin": "codex", "driver": null,
            "model": null, "role": Role::Worker, "cwd": ".", "config": {},
            "status": "stopped", "created_at": Utc::now()
        }))
        .unwrap();
        store.insert_agent(&agent).await.unwrap();
        let key = AgentKey::Id(agent.id);

        for text in ["before", "after", "racing"] {
            if text != "before" {
                let gate = if text == "racing" {
                    Some(runtime.notice_state.gate(agent.id).await)
                } else {
                    None
                };
                let epoch = node.register().unwrap().epoch;
                service.abort();
                let _ = service.await;
                service = spawn();
                while !node.register().is_some_and(|reg| reg.epoch != epoch) || !node.is_online() {
                    tokio::task::yield_now().await;
                }
                if gate.is_some() {
                    // Hold the event pump behind the exit gate while start runs.
                    assert!(runtime.is_live(agent.id).await);
                    runtime.start(&key).await.unwrap();
                } else {
                    while store.get_agent(&key).await.unwrap().status != AgentStatus::Stopped {
                        tokio::task::yield_now().await;
                    }
                }
                drop(gate);
            }
            let delivery = runtime
                .send(&key, text.into(), MessageSource::Human)
                .await
                .unwrap();
            let expected = if text == "before" {
                "open"
            } else {
                "resume vendor-thread"
            };
            assert_eq!(calls.recv().await.unwrap(), expected);
            assert_eq!(calls.recv().await.unwrap(), text);
            loop {
                match events.recv().await.unwrap().kind {
                    EventKind::AgentError { message, .. } => panic!("{message}"),
                    EventKind::AgentTurnCompleted {
                        message_id,
                        stop_reason,
                        ..
                    } => {
                        assert_eq!(message_id, delivery.message_id);
                        assert_eq!(stop_reason, StopReason::EndTurn);
                        break;
                    }
                    _ => {}
                }
            }
        }
        runtime.stop(&key).await.unwrap();
        service.abort();
    })
    .await
    .expect("restart and resume should not hang");
}
