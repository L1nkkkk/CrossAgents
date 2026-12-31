import { memo } from "react";
import DOMPurify from "dompurify";

// Parse into an inert template first. Strip navigation and resource URLs before
// displaying in a sandboxed, opaque-origin frame with its own restrictive CSP.
const prefix = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<style>body{font:16px/1.5 system-ui,sans-serif;margin:16px;overflow-wrap:anywhere}img{max-width:100%}</style></head><body>`;

export function previewDocument(text: string) {
  const template = document.createElement("template");
  template.innerHTML = text;
  const clean = DOMPurify.sanitize(template.content, {
    USE_PROFILES: { html: true },
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["base", "link", "meta", "iframe", "object", "embed", "form", "audio", "video", "source", "template"],
    FORBID_ATTR: ["href", "target", "download", "ping", "action", "formaction", "srcset", "autofocus", "contenteditable", "background"],
  });
  for (const el of clean.querySelectorAll("[src]")) {
    if (el.localName !== "img" || !/^data:image\/(png|jpe?g|gif|webp|avif);base64,/i.test(el.getAttribute("src")!)) el.removeAttribute("src");
  }
  template.content.replaceChildren(clean);
  return prefix + template.innerHTML + "</body></html>";
}

export default memo(function HtmlPreview({ text }: { text: string }) {
  return <iframe title="HTML 静态预览" className="reply-html" sandbox="" referrerPolicy="no-referrer" loading="lazy" srcDoc={previewDocument(text)} />;
});
