import { useEffect, useState } from "react";
import { registerServiceWorker } from "./push";
import { unsafeToReload } from "./offline";
import { queue, active } from "./outbox";

export function UpdatePrompt() {
  const [worker, setWorker] = useState<ServiceWorker | "reload">();
  const [note, setNote] = useState("");
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let cancelled = false;
    void registerServiceWorker().then(reg => {
      if (!reg || cancelled) return;
      let last = 0;
      const show = () => {
        if (reg.waiting && navigator.serviceWorker.controller) { setNote(""); setWorker(reg.waiting); }
      };
      const reload = () => { setNote(""); setWorker(reg.waiting ?? "reload"); };
      const watch = () => {
        const installing = reg.installing;
        installing?.addEventListener("statechange", () => {
          if (!cancelled && installing.state === "installed") show();
        });
      };
      const check = () => {
        if (document.hidden || Date.now() - last < 300000 || reg.installing || reg.waiting) return;
        last = Date.now();
        void reg.update().catch(() => {});
      };
      reg.addEventListener("updatefound",watch);
      document.addEventListener("visibilitychange",check);
      window.addEventListener("pwa-ready",show);
      window.addEventListener("pwa-reload-ready",reload);
      watch();
      show();
      check();
      dispose = () => {
        reg.removeEventListener("updatefound",watch);
        document.removeEventListener("visibilitychange",check);
        window.removeEventListener("pwa-ready",show);
        window.removeEventListener("pwa-reload-ready",reload);
      };
    });
    return () => { cancelled = true; dispose?.(); };
  }, []);
  if (!worker) return null;
  return <aside className="update-prompt" role="status">
    <span>{note || (worker === "reload" ? "新版已启用" : "新版已下载")}</span>
    <button className="chip accent" onClick={() => {
      if (unsafeToReload() || queue().some(active) || document.querySelector(".composer-upload-head,.preparing")) {
        setNote("有未保存内容或正在发送");
        return;
      }
      if (worker === "reload" || worker.state === "activated") {
        location.reload();
        return;
      }
      navigator.serviceWorker.addEventListener("controllerchange", () => location.reload(), {once:true});
      worker.postMessage({type:"APPLY_UPDATE"});
    }}>{worker === "reload" ? "重新加载" : "更新"}</button>
    <button className="chip" onClick={() => setWorker(undefined)}>稍后</button>
  </aside>;
}
