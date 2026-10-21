// Runs sandboxed, with context isolation. Exposes only the five calls of
// `CrossAgentsBridge`; no Electron or Node API reaches the page.

import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { CrossAgentsBridge, HubResponse } from "../src/bridge";

type Reply = { ok: true; response: HubResponse } | { ok: false; error: string };

function subscribe(channel: string, listener: (value: string) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, value: string) => listener(value);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const bridge: CrossAgentsBridge = {
  async request(method, path, body) {
    const reply: Reply = await ipcRenderer.invoke("hub:request", method, path, body);
    if (!reply.ok) throw new Error(reply.error);
    return reply.response;
  },
  startEvents: () => ipcRenderer.send("hub:events-start"),
  onEvent: (listener) => subscribe("hub:event", listener),
  onStatus: (listener) => subscribe("hub:status", listener),
  async openExternal(url) {
    const reply: { ok: true } | { ok: false; error: string } = await ipcRenderer.invoke("shell:open-external", url);
    if (!reply.ok) throw new Error(reply.error);
  },
};

contextBridge.exposeInMainWorld("crossagents", bridge);
