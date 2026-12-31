// Build a minified local fixture with both real reply components and the API 1 host.
import { build, preview } from "../../apps/gui/node_modules/vite/dist/node/index.js";
import { chromium } from "../../apps/mobile-web/node_modules/playwright-core/index.mjs";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const config = {
  configFile: false,
  root: process.cwd(),
  logLevel: "error",
  plugins: [
    {
      name: "offline-host",
      enforce: "pre",
      resolveId(id) {
        if (id === "./extensions/defaults" || id === "./defaults")
          return resolve("scripts/canvas/test-host.js").replaceAll("\\", "/");
      },
    },
  ],
  resolve: {
    alias: {
      react: resolve("apps/gui/node_modules/react"),
      "react-dom": resolve("apps/gui/node_modules/react-dom"),
    },
  },
  build: {
    outDir: "target/canvas-test-site",
    target: "es2022",
    rolldownOptions: { input: "scripts/canvas/preview.html" },
  },
  preview: { host: "127.0.0.1", port: 0 },
};
await build(config);
const server = await preview(config);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 950, height: 850 } });
  page.setDefaultTimeout(5000);
  const base = server.resolvedUrls.local[0];
  page.on("pageerror", (e) => {
    errors.push(e.message);
    console.error(e.message);
  });
  page.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 180));
  });
  await page.route("**/*", (r) => {
    const u = r.request().url();
    if (u.startsWith(base) || u.startsWith("file:")) return r.continue();
    errors.push("unexpected external request");
    return r.abort();
  });
  const show = (...args) => page.evaluate((params) => window.show(...params), args);
  const by = (t) => page.getByText(t, { exact: true });
  const slider = page.locator("#lod");
  await page.goto(base + "scripts/canvas/preview.html");
  await page.waitForFunction(() => !!window.show);
  await by("4.125").waitFor();
  for (const view of ["desktop", "mobile"]) {
    const mobile = view === "mobile";
    if (mobile) await page.setViewportSize({ width: 390, height: 900 });
    await show({ type: "lod" }, view, false);
    await page.locator("pre").waitFor();
    assert.equal(await slider.count(), 0);
    await show({ type: "lod" }, view);
    await slider.waitFor();
    assert.equal(await page.locator("#blend").innerText(), "F4 × 87.5% + F5 × 12.5%");
    await page.screenshot({ path: "target/canvas-" + view + ".png", fullPage: true });
    await slider.press("ArrowRight");
    await by("4.250").waitFor();
    await by("源码").click();
    await page.locator("pre").waitFor();
    await by("交互").click();
    await by("4.250").waitFor();
    await page.getByRole("button", { name: mobile ? "放大" : "放大查看" }).click();
    await page.locator("dialog[open]").waitFor();
    await by("4.250").waitFor();
    await slider.press("End");
    await by("10.000").waitFor();
    await page.keyboard.press("Escape");
    await page.locator("dialog[open]").waitFor({ state: "detached" });
    await by("10.000").waitFor();
    await by("复位").click();
    await by("4.125").waitFor();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    const waitFile = page.waitForEvent("download");
    await by("导出 HTML").click();
    const dest = resolve("target/canvas-" + view + ".html");
    await (await waitFile).saveAs(dest);
    const exported = await browser.newPage();
    exported.on("pageerror", (e) => {
      console.error(e.message);
      errors.push(e.message);
    });
    await exported.goto(pathToFileURL(dest).href);
    await exported.locator("#lod").press("Home", { timeout: 4000 });
    assert.equal(await exported.locator("#num").innerText(), "0.000");
    await exported.close();
    console.log(view, "closed fence, slider, source, modal, reset and standalone HTML passed");
  }
  await show({ type: "lod" }, "user");
  await page.locator("pre").waitFor();
  assert.equal(await slider.count(), 0);
  await show({}, "gallery");
  async function saveExample(id) {
    const download = page.waitForEvent("download");
    await by("导出 HTML").click();
    const dest = resolve("target/canvas-" + id + ".html");
    await (await download).saveAs(dest);
    const offline = await browser.newPage();
    offline.on("pageerror", (e) => errors.push(e.message));
    await offline.goto(pathToFileURL(dest).href);
    await offline.locator("#graph").waitFor({ timeout: 3000 });
    const drawn = await offline.locator("#graph").evaluate((el) =>
      el.getContext("2d").getImageData(0, 0, el.width, el.height).data.some(v => v > 0));
    assert(drawn, id + " graph should contain pixels");
    await offline.close();
  }
  await by("函数").click();
  await page.locator("#vars input").press("ArrowRight");
  await saveExample("plot");
  await by("数据").click();
  await by("验证").click();
  await saveExample("chart");
  assert.equal(await by("验证").getAttribute("aria-pressed"), "false");
  await by("步骤").click();
  await by("下一步").click();
  await page.locator("#below").filter({ hasText: "交换前两个元素" }).waitFor();
  await by("1×").click();
  await by("播放").click();
  await page.locator("#below").filter({ hasText: "最大元素移到末尾" }).waitFor();
  await by("暂停").click();
  await saveExample("scene");
  await by("三维").click();
  await page.locator("#vars input").first().press("Home");
  await by("-180").waitFor();
  await by("显示 WebGL 表面").click();
  const gpu = await by("只看线框").isVisible();
  if (!gpu) await by("WebGL 不可用 · 已保留线框").waitFor();
  console.log(gpu ? "WebGL enabled" : "WebGL fallback");
  const area = await page.locator("#graph").boundingBox();
  await page.mouse.move(area.x + 120, area.y + 100);
  await page.mouse.down();
  await page.mouse.move(area.x + 153, area.y + 120, { steps: 5 });
  await page.mouse.up();
  assert.notEqual(await page.locator("#vars input").first().inputValue(), "-180");
  await saveExample("mesh");
  await show({ type: "plot", series: [{ expr: "fetch(1)" }] }, "mobile");
  await page.getByText("暂时无法绘制").waitFor();
  await show(
    {
      type: "chart",
      title: "</script><img src=https://invalid.test>",
      mode: "bar",
      series: [{ values: [-1, 1] }],
    },
    "mobile",
  );
  await page.locator("#cursor").waitFor();
  assert.equal(await page.locator("img").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Gallery, formulas, chart filters, steps, 3D, untrusted inputs and non-replies passed");
} finally {
  await browser.close();
  await server.close();
}
