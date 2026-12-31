import * as React from "react";
import { createExtensionHost } from "../../apps/gui/src/extensions/host.ts";
import { activate } from "../../extensions/canvas/gui/index.js";

export const extensionHost = createExtensionHost({
  list: async () => [
    { name: "canvas", enabled: true, current: { fingerprint: "test", gui_entry: "gui/index.js", api: 1 } },
  ],
  importModule: async () => ({ activate }),
  safeMode: () => false,
});
export const useExtensions = () =>
  React.useSyncExternalStore(extensionHost.subscribe, extensionHost.snapshot);
export const useExtensionTabs = () => useExtensions().tabs;
