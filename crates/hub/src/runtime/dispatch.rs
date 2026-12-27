//! Turn execution and the commit/finish acknowledgements exchanged with the event pump.
use super::*;

/// Runs one prompt at a time from the inbox. With `diff_dir` (drivers without
/// `structured_diff`), snapshots that directory around each turn to tell what it changed.
pub(super) async fn run_turns(
    id: AgentId,
    owner: std::sync::Weak<Live>,
    inbox: Arc<Inbox>,
    diff_dir: Option<PathBuf>,
    adopted: Option<MessageId>,
    notices: Arc<NoticeState>,
    bus: Arc<EventBus>,
) {
    let store = bus.store();
    // The turn a previous hub started goes on in the process taken over; it ends first.
    if let Some(message_id) = adopted {
        let Some(live) = owner.upgrade() else { return };
        let result = match live.session.adopted_turn().await {
            Some(result) => result
                .map(|outcome| outcome.stop_reason)
                .map_err(|e| e.to_string()),
            None => Ok(StopReason::Interrupted),
        };
        let ended = matches!(&result, Ok(StopReason::EndTurn));
        notices.settle(store.as_ref(), id, message_id, ended).await;
        inbox.finish_turn();
        if !report_turn(&live.control, message_id, result, None).await {
            return;
        }
    }
    while let Some((live, message_id, prompt)) = next_turn(id, &owner, &inbox, &notices, &bus).await
    {
        let control = &live.control;
        let started = std::time::Instant::now();
        let base = match &diff_dir {
            Some(dir) => crate::snapshot::take(dir).await,
            None => None,
        };
        let (tx, committed) = tokio::sync::oneshot::channel();
        if control.send(Control::TurnStarted(message_id, tx)).is_err() {
            return;
        }
        let result = match committed.await {
            Err(_) => return,
            Ok(Err(error)) => Err(error),
            Ok(Ok(())) if inbox.is_closed() || inbox.cancelled.load(Ordering::Acquire) => {
                Ok(StopReason::Cancelled)
            }
            Ok(Ok(())) => match live.session.prompt_with(&prompt).await {
                Ok(outcome) => Ok(outcome.stop_reason),
                Err(CoreError::OutcomeUnknown(reason)) => {
                    tracing::warn!(%id,%message_id,%reason,"execution outcome unknown; no automatic replay");
                    Ok(StopReason::Interrupted)
                }
                Err(err) => Err(err.to_string()),
            },
        };
        tracing::debug!(%id,%message_id,elapsed_ms=started.elapsed().as_millis(),?result,"turn dispatch finished");
        let diff = match (&diff_dir, base) {
            (Some(dir), Some(base)) => match crate::snapshot::take(dir).await {
                Some(head) => crate::snapshot::diff(dir, &base, &head).await,
                None => None,
            },
            _ => None,
        };
        // Deleted only when the turn ends on its own. A failure or interrupt keeps the
        // rows and counts one failed automatic wake.
        let ended = matches!(&result, Ok(StopReason::EndTurn));
        notices.settle(store.as_ref(), id, message_id, ended).await;
        inbox.finish_turn();
        if !report_turn(control, message_id, result, diff).await {
            return;
        }
    }
}

/// Hands a finished turn to the forwarder and waits until it has published it; `false`
/// when the forwarder is gone (so is the session).
///
/// The next prompt must not reach the session before this: the forwarder would still be
/// reading the last turn's output, and the transcript would file it under the new turn.
async fn report_turn(
    control: &mpsc::UnboundedSender<Control>,
    message_id: MessageId,
    result: Result<StopReason, String>,
    diff: Option<String>,
) -> bool {
    let (done, published) = tokio::sync::oneshot::channel();
    if control
        .send(Control::TurnFinished(message_id, result, diff, done))
        .is_err()
    {
        return false;
    }
    published.await.is_ok()
}

/// The next inbox message, marking its notice versions in flight in the same critical
/// section as the pop so a flush cannot queue them a second time.
async fn next_turn(
    id: AgentId,
    owner: &std::sync::Weak<Live>,
    inbox: &Inbox,
    notices: &NoticeState,
    bus: &Arc<EventBus>,
) -> Option<(Arc<Live>, MessageId, Prompt)> {
    let mut warned = false;
    loop {
        enum Step {
            Closed,
            Wait,
            Blocked,
        }
        let step = {
            let _steer = inbox.image_steer.lock().await;
            let _interrupt = inbox.interrupt.lock().await;
            let _admit = inbox.admit.lock().await;
            // Live::drop closes the inbox. Holding the owner while waiting
            // for a message would keep an idle driver alive after removal.
            let live = owner.upgrade()?;
            let images = live
                .attachment_support(false)
                .await
                .is_some_and(|s| s.image);
            let _turn = inbox.turn.lock().unwrap();
            if let Some((message, prompt)) = inbox.pop_turn(images) {
                notices.mark_inflight(message);
                return Some((live, message, prompt));
            } else if inbox.is_closed() {
                Step::Closed
            } else if !images && inbox.has_waiting() {
                Step::Blocked
            } else {
                Step::Wait
            }
        };
        match step {
            Step::Closed => return None,
            Step::Blocked => {
                // A recovered queue can predate this session's transport or model.
                // Keep the original delivery intact until a switch or withdrawal.
                if !warned {
                    publish(bus, EventKind::AgentWarning {
                        id, message: "当前模型或会话不支持图片，已保留排队消息。请选择支持图片的模型或撤回消息".into(),
                    }).await;
                    warned = true;
                }
                inbox.wait_for_message().await;
            }
            Step::Wait => inbox.wait_for_message().await,
        }
    }
}
