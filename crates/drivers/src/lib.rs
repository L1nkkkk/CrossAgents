//! Reusable ways of connecting to agents (docs/DESIGN.md §9).
//!
//! - [`codex_native`]: `codex app-server`, one process per Profile, a thread per session.
//! - [`claude_native`]: Claude Code's stream-json control protocol, one process per session.
//! - [`codebuddy_native`]: WorkBuddy's CodeBuddy CLI on the same protocol.
//! - [`with_native`]: With's `with-cli chat -o stream-json`, one process per turn.
//! - [`cursor_native`]: Cursor's `agent -p`, one process per turn, resumed by chat id.
//! - [`gemini_native`]: Gemini CLI's `gemini -p -o stream-json`, one process per turn,
//!   resumed by its session id.
//! - [`antigravity_native`]: Antigravity CLI's `agy` stream-json, one process per session,
//!   resumed by its conversation id.
//! - [`qoder_native`]: Qoder CLI's `qodercli` on the stream-json control protocol.
//! - [`acp`]: `acp-generic`, any ACP agent, one process per session.
//! - [`mcp_config`]: what the CLI's own MCP configuration says, beside what the hub passes.
//! - [`hooks`]: whether a session may run the CLI's own hooks (off unless the agent allows).
//!
//! [`launch`] starts agent processes, directly or in a [`host`] that outlives the hub
//! (docs/PROCESS-SUPERVISION.md).

pub mod acp;
pub mod antigravity_native;
mod argv;
pub mod claude_native;
pub mod codebuddy_native;
pub mod codex_native;
#[cfg(windows)]
mod conpty;
pub mod cursor_native;
pub mod gemini_native;
pub mod hooks;
pub mod host;
pub mod install;
pub mod jsonrpc;
pub mod launch;
pub mod locate;
pub mod mcp_config;
pub mod oneshot_stream;
pub mod process;
pub mod qoder_native;
pub mod stream_json;
pub mod with_native;

/// Startup probes and model publications can overlap. Reserve a ticket before
/// spawning either read. Compare and publish under the same lock, so a late
/// result cannot overwrite a newer request, even if that request failed.
#[derive(Default)]
struct DiscoveryGate(std::sync::Arc<std::sync::Mutex<u64>>);

impl DiscoveryGate {
    fn read<T: Send + 'static>(
        &self,
        dest: &std::sync::Arc<std::sync::Mutex<T>>,
        fetch: impl std::future::Future<Output = Option<T>> + Send + 'static,
    ) -> crossagents_core::driver::ModelDiscovery {
        let tickets = self.0.clone();
        let ticket = {
            let mut current = tickets.lock().expect("model discovery");
            *current += 1;
            *current
        };
        let dest = dest.clone();
        Box::pin(async move {
            if *tickets.lock().expect("model discovery") != ticket {
                return false;
            }
            let Some(rows) = fetch.await else {
                return false;
            };
            let current = tickets.lock().expect("model discovery");
            if *current != ticket {
                return false;
            }
            *dest.lock().expect("model list") = rows;
            true
        })
    }
}

#[cfg(test)]
mod discovery_tests {
    use super::DiscoveryGate;
    use std::sync::{Arc, Mutex};

    #[tokio::test]
    async fn late_cli_answer_cannot_replace_evidence_after_a_newer_read_failed() {
        let gate = DiscoveryGate::default();
        let listed = Arc::new(Mutex::new("original"));
        let (started, running) = tokio::sync::oneshot::channel();
        let (resume, paused) = tokio::sync::oneshot::channel();
        let old = tokio::spawn(gate.read(&listed, async move {
            started.send(()).unwrap();
            paused.await.unwrap();
            Some("stale")
        }));
        running.await.unwrap();
        assert!(!gate.read(&listed, async { None }).await);
        resume.send(()).unwrap();
        assert!(!old.await.unwrap());
        assert_eq!(*listed.lock().unwrap(), "original");
    }
}
