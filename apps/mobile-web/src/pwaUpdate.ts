import { PWA_BUILD_LABEL, registerServiceWorker } from "./push";

type Release = {version: string; build: string; entry: string};

async function onlineRelease(scope: string, signal: AbortSignal): Promise<Release> {
  const url = new URL("version.json", scope);
  url.searchParams.set("check", String(Date.now()));
  const response = await fetch(url, { cache: "no-store", redirect: "error", signal });
  if (!response.ok) throw Error("version unavailable");
  const release = await response.json();
  if (!/^\d+\.\d+\.\d+$/.test(release?.version) || !/^[0-9a-f]{16}$/.test(release?.build)
    || !/^assets\/[\w.-]+\.js$/.test(release?.entry)) throw Error("invalid release");
  return release;
}

function activeBuild(worker: ServiceWorker | null): Promise<string | undefined> {
  if (!worker) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = (build?: string) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(build);
    };
    const timer = setTimeout(finish, 2000);
    channel.port1.onmessage = event => finish(event.data);
    try {
      worker.postMessage({ type: "GET_BUILD" }, [channel.port2]);
    } catch { finish(); }
  });
}

async function check(signal: AbortSignal) {
  const reg = await registerServiceWorker();
  if (!reg) return "浏览器更新服务不可用，无法确认版本。";
  const remote = onlineRelease(reg.scope, signal).catch(() => null);
  try {
    await reg.update();
  } catch {
    // A fully cached, waiting build can still be applied offline.
  }
  if (signal.aborted) return "";
  if (reg.waiting) {
    window.dispatchEvent(new Event("pwa-ready"));
    return "新版已就绪，请点上方「更新」。";
  }
  if (reg.installing) return "正在下载并校验更新，完成后会提示。";
  const release = await remote;
  if (!release) return "无法核对服务器版本，请检查网络和更新来源后重试。";
  const active = reg.active;
  const build = await activeBuild(active);
  if (signal.aborted) return "";
  const target = "v" + release.version;
  if (!active || build !== release.build || active !== reg.active)
    return "服务器版本为 " + target + "，本机还未启用对应资源。请稍后重试。";
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src]')?.src;
  if (target !== PWA_BUILD_LABEL || entry !== new URL(release.entry, reg.scope).href ||
      navigator.serviceWorker.controller !== active) {
    window.dispatchEvent(new Event("pwa-reload-ready"));
    return "服务器版本为 " + target + "，当前页面尚未切换。请点上方「重新加载」。";
  }
  return "已核对当前站点，正在使用最新版 " + target + "。";
}

// A completed registration.update() only says the browser checked its worker script.
// It does not identify the loaded document or the assets that passed installation.
export async function checkPwaUpdate() {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check(controller.signal),
      new Promise<string>(resolve => {
        timer = setTimeout(() => {
          resolve("检查超时，无法确认服务器版本。");
          controller.abort();
        }, 15000);
      }),
    ]);
  } catch {
    return "检查失败，无法确认服务器版本。";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
