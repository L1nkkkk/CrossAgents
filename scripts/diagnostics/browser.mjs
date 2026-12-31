// Headless rendering of the actual extension with fixtures. No live credentials or API calls.
import {createServer} from "../../apps/gui/node_modules/vite/dist/node/index.js";
import {chromium} from "../../apps/mobile-web/node_modules/playwright-core/index.mjs";
import assert from "node:assert/strict";
import {resolve} from "node:path";
const server=await createServer({root:process.cwd(),configFile:false,optimizeDeps:{entries:["scripts/diagnostics/preview.html"]},
  cacheDir:"target/vite-diagnostics",resolve:{alias:{"react-dom":resolve("apps/gui/node_modules/react-dom"),react:resolve("apps/gui/node_modules/react")}},
  server:{watch:null,host:"127.0.0.1",port:0}});
await server.listen();
const browser=await chromium.launch({channel:"chrome",headless:true});
try {
  const page=await browser.newPage({viewport:{width:1060,height:890}});
  page.setDefaultTimeout(6500);
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",r=>r.request().url().startsWith(server.resolvedUrls.local[0])?r.continue():r.abort());
  await page.goto(server.resolvedUrls.local[0]+"scripts/diagnostics/preview.html");
  await page.getByText("对照节点与 CLI").click();
  await page.getByText("协议自检").first().waitFor();
  assert.deepEqual(await page.evaluate(()=>window.hits),["list","probe"]);
  await page.screenshot({path:"target/diagnostics-preview.png",fullPage:true});
  await page.getByText("协议自检").first().click();
  await page.getByText("确认自检").click();
  assert.ok((await page.evaluate(()=>window.hits)).includes("/v1/plugins/codex/self-check"));
  await page.getByText("填写复现记录与预览草稿").click();
  await page.getByText("生成预览").click();
  assert.ok(await page.getByText("查重并公开提交").isDisabled());
  await page.getByText("自动复核与资源采样").click();
  await page.getByLabel("监听会话").selectOption("0");
  await page.getByLabel("复核会话").selectOption("1");
  await page.getByText("启用一次").click();
  await page.getByText("停止",{exact:true}).waitFor();
  await page.setViewportSize({width:360,height:860});
  await page.evaluate(()=>document.documentElement.dataset.theme="light");
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.evaluate(()=>window.cleanup());
  assert.deepEqual(errors,[]);
  console.log("Diagnostics panel, explicit protocol check, incomplete draft guard, watch, narrow layout OK");
}finally{await browser.close();await server.close()}
