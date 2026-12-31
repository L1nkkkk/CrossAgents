import React from "react";
import { createRoot } from "react-dom/client";
import { MarkdownView } from "../../apps/mobile-web/src/components/MarkdownView";
import { ReplyCode } from "../../apps/gui/src/ReplyCode";
import { parseBlocks } from "../../apps/gui/src/lib/markdown.ts";
import { extensionHost } from "./test-host.js";
import "../../apps/gui/src/styles.css";
const root = createRoot(document.getElementById("root"));
const fence = "```";
extensionHost.start().then(() => {
  window.show = (spec, view = "desktop", closed = true) => {
    const text = fence + "ca-canvas\n" + JSON.stringify(spec) + (closed ? "\n" + fence : "");
    if (view === "gallery")
      return root.render(extensionHost.snapshot().pages.get("canvas/gallery").render({}));
    if (view !== "desktop") return root.render(<MarkdownView reply={view === "mobile"} text={text} />);
    root.render(<ReplyCode {...parseBlocks(text)[0]} copy={null} />);
  };
  window.show({ type: "lod" });
});
