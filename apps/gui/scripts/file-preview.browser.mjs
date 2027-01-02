// Run against the real file panel and popup, with a disposable in-memory bridge.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { ZipWriter, Uint8ArrayWriter, TextReader } from "@zip.js/zip.js";
import { launchCdpBrowser } from "./cdp-browser.mjs";

async function zip(entries) {
  const writer = new ZipWriter(new Uint8ArrayWriter(), { useWebWorkers: false });
  for (const [name, text] of Object.entries(entries)) await writer.add(name, new TextReader(text));
  return Buffer.from(await writer.close()).toString("base64");
}

// 10 ms of 8-bit PCM silence, enough to exercise the browser's WAV decoder.
const wav = Buffer.alloc(124, 128);
Buffer.from("524946467400000057415645666d74201000000001000100401f0000401f0000010008006461746150000000", "hex").copy(wav);
// One blank page. The embedded viewer is supplied by the host browser.
function blankPdf() {
  let data = "%PDF-1.4\n";
  const offsets = [];
  for (const obj of ["/Type /Catalog /Pages 2 0 R", "/Type /Pages /Count 1 /Kids [3 0 R]", "/Type /Page /Parent 2 0 R /MediaBox [0 0 100 100]"]) {
    offsets.push(data.length);
    data += offsets.length + " 0 obj\n<< " + obj + " >>\nendobj\n";
  }
  const xref = data.length;
  data += "xref\n0 4\n0000000000 65535 f \n";
  for (const offset of offsets) data += String(offset).padStart(10,"0") + " 00000 n \n";
  data += "trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
  return Buffer.from(data).toString("base64");
}
const files = {
  "blank.pdf": blankPdf(),
  "test.wav": wav.toString("base64"),
  "work.xlsx": await zip({
    "xl/workbook.xml": '<book xmlns:r="urn:rels"><sheet name="实验" r:id="a"/><sheet name="二" r:id="b"/></book>',
    "xl/_rels/workbook.xml.rels": '<rels><Relationship Id="a" Target="worksheets/sheet2.xml"/><Relationship Id="b" Target="/xl/worksheets/sheet1.xml"/></rels>',
    "xl/sharedStrings.xml": "<sst><si><t>精度</t></si></sst>",
    "xl/worksheets/sheet2.xml": '<sheet><row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2"><f>1+1</f><v>2</v></c></row></sheet>',
    "xl/worksheets/sheet1.xml": '<sheet><row><c t="inlineStr"><is><t>第二张表</t></is></c></row></sheet>',
  }),
  "report.docx": await zip({ "word/document.xml": '<w:doc xmlns:w="urn:w"><w:p><w:t>测试正文</w:t></w:p></w:doc>' }),
  "bad.docx": await zip({ "word/document.xml": '<!DOCTYPE doc><doc/>' }),
  "deck.pptx": await zip({
    "ppt/presentation.xml": '<presentation xmlns:r="urn:rels"><sldId id="42" r:id="x"/></presentation>',
    "ppt/_rels/presentation.xml.rels": '<rels><Relationship Id="x" Target="slides/slide9.xml"/></rels>',
    "ppt/slides/slide9.xml": "<slide><p><t>投影片</t></p></slide>",
  }),
  "files.zip": await zip({ "中文/a.txt": "content" }),
  "pixel.png": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "huge.png": "AA==", "broken.png": "AA==", "slow.png": "AA==",
};
const texts = {
  "table.csv": 'name,value\n"red,blue",20\nwhite,10',
  "tree.json": '{"test":{"inner":123}}',
  "source.json": "{}",
  "lab.ipynb": JSON.stringify({ cells: [{ cell_type: "code", source: ["print(3)"], outputs: [{ text: ["result 3"] }] }] }),
  "diagram.mmd": "flowchart LR\nA --> B",
  "draw.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="25"><script>parent.leak=true</script></svg>',
};
const root = fileURLToPath(new URL("../", import.meta.url));
const server = await createServer({
  root, mode: "mock", logLevel: "error", cacheDir: root + "node_modules/.vite-preview-tests",
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  plugins: [{
    name: "preview-test-panel",
    resolveId: id => id === "/test-panel.js" ? root + "test-panel.js" : null,
    load: id => id.endsWith("/test-panel.js") ? `
      import { createElement } from "react";
      import { createRoot } from "react-dom/client";
      import { FilesPane } from "/src/FileViewer.tsx";
      const node = document.body.appendChild(document.createElement("div"));
      node.id = "test-panel";
      node.style.cssText = "position:fixed;top:0;left:0;width:365px;height:600px;display:flex";
      createRoot(node).render(createElement(FilesPane, { scope: { kind: "run", run: "demo" } }));
    ` : null,
  }],
});
let page;
try {
  await server.listen();
  page = await launchCdpBrowser({ onConsoleError: console.error });
  const js = code => page.evaluate(code);
  const until = async code => {
    for (let i = 0; i < 240; i++) {
      if (await js(code)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    throw Error(code + " failed: " + await js("document.querySelector('.fv')?.innerText?.slice(-300)"));
  };
  await page.navigate("http://127.0.0.1:" + server.httpServer.address().port + "/?scenario=diagram");
  await until("!!window.crossagents?.request && !!document.querySelector('.convo-inner')");
  await js("(async () => {" + String.raw`
    const bridge = window.crossagents;
    const fallback = bridge.request.bind(bridge);
    window.viewer = await import('/src/FileViewer.tsx');
    window.logs = [];
    window.blockedMedia = [];
    document.addEventListener('securitypolicyviolation', e => {
      if (e.blockedURI.startsWith('blob')) blockedMedia.push(e.effectiveDirective);
    });
    window.q = selector => document.querySelector(selector);
    const ok = body => ({ status: 200, body: JSON.stringify(body) });
    const texts = ` + JSON.stringify(texts) + ", files = " + JSON.stringify(files) + String.raw`;
    // Generate a tiny silent WebM without camera, network or stored media.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const video = new Promise(resolve => recorder.ondataavailable = e => resolve(e.data));
    recorder.start();
    canvas.getContext('2d').fillRect(0, 0, 32, 32);
    await new Promise(resolve => setTimeout(resolve, 200));
    recorder.stop();
    stream.getTracks().forEach(t => t.stop());
    files["test.webm"] = btoa(String.fromCharCode(...new Uint8Array(await (await video).arrayBuffer())));
    bridge.request = async (...args) => {
      const u = new URL(args[1], location.href);
      if (!u.pathname.startsWith('/v1/runs/demo/')) return fallback(...args);
      const path = u.searchParams.get("path");
      const offset = Number(u.searchParams.get("offset"));
      logs.push([u.pathname, path, offset]);
      if (u.pathname.endsWith('/resolve')) return ok({ entries: JSON.parse(args[2]).paths.map(path => ({ path: path === "missing.png" ? "" : path })) });
      if (u.pathname.endsWith('/tree')) return ok({ root: "test", entries: Object.keys({...texts,...files}).map(path => ({ path, name: path, kind: "file" })) });
      if (u.pathname.endsWith('/content')) return ok({path, abs_path:path, size:10, binary:false, truncated:path==="source.json", text:texts[path]});
      if (u.pathname.endsWith('/media')) {
        if (path==="old.png") return { status: 404, body: "" };
        const raw = atob(files[path]);
        const size = path==="huge.png" ? 100e6 : path==="slow.png" ? 3 : raw.length;
        if (path==="slow.png" && offset) await new Promise(r=>window.resumeRead=r);
        const data = btoa(path==="slow.png" ? "x" : raw.slice(offset,offset+121));
        return ok({path, size, offset: path==="broken.png" ? 1 : offset, data, eof: offset+atob(data).length===size});
      }
      return ok({git:false,entries:[]});
    };
    window.show = path => viewer.openFile({ scope: {kind:"task",run:"demo",task:"t"}, path });
  })()`);
  const open = async (path, condition) => {
    await js("show(" + JSON.stringify(path) + ")");
    await until("q('.fv-path')?.textContent.includes(" + JSON.stringify(path) + ") && (" + condition + ")");
  };
  await open("table.csv", "q('.fv .pv-grid')?.textContent.includes('red,blue')");
  await js("q('.fv [role=tablist] button:last-child').click()");
  await until("!!q('.fv .fv-code')");
  await js("q('.fv [role=tablist] button:first-child').click()");
  await until("!!q('.fv .pv-grid')");
  await open("tree.json", "!!q('.fv .pv-json details details')");
  await js("q('.fv .pv-json details details summary').click()");
  await until("q('.fv .pv-json').textContent.includes('inner')");
  await open("source.json", "!!q('.fv .fv-code') && !q('.fv .pv-json')");
  await open("work.xlsx", "q('.fv .pv-grid tbody tr:nth-child(2) td:nth-child(3)')?.textContent === '精度'");
  await js("const sel = q('.fv select'); sel.value = '1'; sel.dispatchEvent(new Event('change',{bubbles:true}))");
  await until("q('.fv .pv-grid').textContent.includes('第二张表')");
  await open("report.docx", "q('.fv .pv-document')?.textContent.includes('测试正文')");
  await open("bad.docx", "q('.fv .err')?.textContent.includes('XML')");
  await open("deck.pptx", "q('.fv .pv-document')?.textContent.includes('投影片')");
  await open("files.zip", "q('.fv .pv-grid')?.textContent.includes('中文/a.txt')");
  await open("test.wav", "q('.fv audio')?.readyState >= 1 && q('.fv audio').duration > 0");
  await open("test.webm", "q('.fv video')?.videoWidth === 32");
  await open("blank.pdf", "q('.fv iframe.pv-pdf')?.src.startsWith('blob:')");
  // Chromium's PDF viewer lives in a separate process. Check its frame MIME
  // instead of trying to inspect a plugin's private DOM.
  const pdfUrl = await js("q('.fv iframe.pv-pdf').src");
  let foundPdf = false;
  for (let i = 0; i < 100 && !foundPdf; i++) {
    const frames = (await page.send("Page.getFrameTree")).frameTree.childFrames ?? [];
    foundPdf = frames.some(({frame}) => frame.url === pdfUrl && frame.mimeType === "application/pdf");
    if (!foundPdf) await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(foundPdf, "embedded PDF frame");
  await open("pixel.png", "q('.fv .pv-image img')?.naturalWidth === 1");
  await open("draw.svg", "q('.fv .pv-image img')?.naturalWidth === 22 && !window.leak");
  await open("huge.png", "q('.fv .fv-empty')?.textContent.includes('预览上限')");
  await open("broken.png", "q('.fv .err')?.textContent.includes('文件已变化')");
  await open("missing.png", "q('.fv .err')?.textContent.includes('文件不存在')");
  await open("old.png", "q('.fv .err')?.textContent.includes('更新 Hub') && !q('.fv-actions button[title*=默认]')?.disabled");
  await open("slow.png", "!!window.resumeRead");
  await open("lab.ipynb", "q('.fv .pv-output')?.textContent.includes('result 3')");
  await js("resumeRead()");
  await open("diagram.mmd", "!!q('.fv .mermaid-diagram svg')");
  assert.ok(await js("logs.some(([u,p,n]) => u.endsWith('/tasks/t/files/media') && p==='work.xlsx' && n>0)"));
  assert.ok(await js("!logs.some(([u,p,n]) => p==='missing.png' || (p==='slow.png' && n>1) || (p==='huge.png' && n>0))"));
  await js("viewer.closeFile(); import('/test-panel.js').then(() => true)");
  await until("!!q('#test-panel .fv-node[title=\"table.csv\"]')");
  await js("q('#test-panel .fv-node[title=\"table.csv\"]').click()");
  await until("!!q('#test-panel .pv-grid')");
  await js(String.raw`(() => {
    const input = q('#test-panel input[aria-label="筛选行"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'white');
    input.dispatchEvent(new Event('input',{bubbles:true}));
  })()`);
  await until("q('#test-panel .pv-grid tbody')?.rows.length === 1 && q('#test-panel .pv-grid').textContent.includes('white')");
  await js("q('#test-panel [aria-label=\"放大\"]').click()");
  await until("!!q('.fv .pv-grid')");
  await js("viewer.closeFile(); q('#test-panel .fp-back').click()");
  await until("!!q('#test-panel .fv-node[title=\"pixel.png\"]')");
  await js("q('#test-panel .fv-node[title=\"pixel.png\"]').click()");
  await until("q('#test-panel img')?.naturalWidth===1");
  assert.ok(await js("logs.some(([u,p]) => u==='/v1/runs/demo/files/media' && p==='pixel.png')"));
  assert.deepEqual(await js("blockedMedia"), []);
  console.log("File viewer and narrow file panel regression passed");
} finally {
  await page?.close();
  await server.close();
}
