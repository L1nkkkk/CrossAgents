import { useEffect, useRef, useState } from "react";
import type { LoginStarted } from "@bindings/LoginStarted";
import { api, errorText, openExternal } from "../api";
import { ErrorBox } from "../components";
import { onHubEvent } from "../hub";

type State =
  | { step: "starting" }
  | { step: "waiting"; started?: LoginStarted; url: string | null }
  | { step: "finished"; ok: boolean; message: string | null }
  | { step: "error"; message: string };

/**
 * Runs the provider's login for an account: the hub starts the login tool and passes on
 * the page to open; the outcome arrives as `account.login_finished`.
 */
export function LoginPanel({
  id,
  onFinished,
  onClose,
}: {
  id: string;
  /** A login finished successfully. */
  onFinished?: () => void;
  onClose?: () => void;
}) {
  const [state, setState] = useState<State>({ step: "starting" });
  const [openError, setOpenError] = useState<string>();
  const opened = useRef<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The attempt whose login was started; StrictMode runs effects twice in development. */
  const startedAttempt = useRef(-1);
  const finishedRef = useRef(onFinished);
  finishedRef.current = onFinished;

  useEffect(() => {
    // Ignore events from earlier logins (a page reload replays history).
    const since = Date.now() - 5_000;
    const off = onHubEvent((e) => {
      if (new Date(e.ts).getTime() < since) return;
      if (e.type === "account.login_pending" && e.data.id === id) {
        setState((s) => (s.step === "waiting" || s.step === "starting" ? { ...s, step: "waiting", url: e.data.url } : s));
      } else if (e.type === "account.login_finished" && e.data.id === id) {
        setState({ step: "finished", ok: e.data.ok, message: e.data.message });
        if (e.data.ok) finishedRef.current?.();
      }
    });
    if (startedAttempt.current !== attempt) {
      startedAttempt.current = attempt;
      setState({ step: "starting" });
      api.login(id).then(
        (started) =>
          setState((s) => (s.step === "finished" ? s : { step: "waiting", started, url: started.url ?? (s.step === "waiting" ? s.url : null) })),
        (err) => setState({ step: "error", message: errorText(err) }),
      );
    }
    return off;
  }, [id, attempt]);

  const url = state.step === "waiting" ? state.url : null;
  useEffect(() => {
    // Open the page once per URL; the link stays on screen in case it did not open.
    if (url && opened.current !== url) {
      opened.current = url;
      openExternal(url).catch((err) => setOpenError(errorText(err)));
    }
  }, [url]);

  return (
    <div className="card login">
      <h3>登录 {id}</h3>
      {state.step === "starting" && <p className="muted">正在启动登录工具…（首次需要下载 Codex，可能要一会儿）</p>}
      {state.step === "waiting" && (
        <>
          {state.url ? (
            <>
              <p>已在浏览器中打开登录页面；在那里完成登录后，这里会自动更新。没有打开的话，点下面的按钮或复制链接：</p>
              <p className="login-url">
                <a
                  href={state.url}
                  onClick={(e) => {
                    e.preventDefault();
                    openExternal(state.url!).catch((err) => setOpenError(errorText(err)));
                  }}
                >
                  {state.url}
                </a>
              </p>
              <div className="row">
                <button className="primary" onClick={() => openExternal(state.url!).catch((err) => setOpenError(errorText(err)))}>
                  在浏览器中打开
                </button>
                <button onClick={() => navigator.clipboard?.writeText(state.url!)}>复制链接</button>
              </div>
            </>
          ) : (
            <p>登录工具没有给出链接，可能需要在 hub 所在的终端里继续；等待结果…</p>
          )}
          {state.started && (
            <p className="muted small">
              正在运行：<code>{state.started.command}</code>
            </p>
          )}
          <ErrorBox error={openError} />
        </>
      )}
      {state.step === "finished" &&
        (state.ok ? (
          <p className="pass">登录成功。</p>
        ) : (
          <>
            <p className="fail">登录没有完成。</p>
            {state.message && <pre>{state.message}</pre>}
          </>
        ))}
      {state.step === "error" && <ErrorBox error={state.message} />}
      <div className="row">
        {(state.step === "error" || (state.step === "finished" && !state.ok)) && (
          <button onClick={() => setAttempt((n) => n + 1)}>重试</button>
        )}
        {onClose && <button onClick={onClose}>关闭</button>}
      </div>
    </div>
  );
}
