// Runs browser integration & native-wheel UI regressions using local headless Chrome / Edge
// over CDP + Vite; no user hub, credentials or model calls, and never downloads software.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { launchCdpBrowser } from "./cdp-browser.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ui = process.argv.includes("--ui");
const baseline = process.argv.find((a) => a.startsWith("--baseline="))?.split("=")[1];
const outArg = process.argv.find((a) => a.startsWith("--out="))?.slice(6);
const baselineFiles = [
  "src/hub.ts",
  "src/views/Home.tsx",
  "src/modelPick.tsx",
  "src/views/Agents.tsx",
  "src/views/Run.tsx",
  "src/views/SessionComposer.tsx",
  "src/views/Settings.tsx",
  "src/styles.css",
];
const sources = new Map(
  baseline
    ? baselineFiles.map((file) => [
        join(root, file).replaceAll("\\", "/"),
        execFileSync("git", ["show", `${baseline}:apps/gui/${file}`], { cwd: root, encoding: "utf8" }),
      ])
    : [],
);

async function runUiRegression(page, url) {
  const js = (code) => page.evaluate(code);
  const until = async (code) => {
    const start = Date.now();
    while (!(await js(code))) {
      if (Date.now() - start > 12_000) throw new Error(`timeout: ${code}`);
      await sleep(20);
    }
    return Date.now() - start;
  };
  const wheel = async (selector, deltaY = 160, deltaX = 0) => {
    // End Chromium's wheel transaction before changing target or testing an edge.
    await sleep(650);
    const point = await js(
      `(() => { const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:Math.round(Math.max(5,Math.min(innerWidth-5,r.left+r.width/2))),y:Math.round(Math.max(45,Math.min(innerHeight-5,r.top+Math.min(r.height/2,60))))}; })()`,
    );
    await page.mouseMove(point.x, point.y);
    await page.mouseWheel(point.x, point.y, deltaX, deltaY);
    await sleep(250);
  };
  const positions = (selector) =>
    js(
      `(() => {const e=document.querySelector(${JSON.stringify(selector)});return {inner:e.scrollTop,x:e.scrollLeft,outer:document.querySelector('.convo')?.scrollTop??0,left:document.querySelector('.sidebar .scroll')?.scrollTop??0,window:scrollY};})()`,
    );

  await page.navigate(`${url}/?scenario=model-search`);
  await until("!!document.querySelector('.mode-pick')");
  // Headless Chrome can load unfocused. Account polling waits for focus.
  await js("document.hasFocus = () => true; window.dispatchEvent(new Event('focus'))");
  await js("[...document.querySelectorAll('.mode-pick button')].find(b=>b.textContent.includes('Chat')).click()");
  const cold = await until("!!document.querySelector('.chip-model button')");
  await sleep(1000);
  await js("[...document.querySelectorAll('.mode-pick button')].find(b=>b.textContent.includes('Work')).click()");
  await sleep(50);
  await js("[...document.querySelectorAll('.mode-pick button')].find(b=>b.textContent.includes('Chat')).click()");
  const warm = await until("!!document.querySelector('.chip-model button')");
  const readBefore = await js("window.__catalogReads");
  await js("location.hash='#/usage'");
  await until("!document.querySelector('.mode-pick')");
  await js("location.hash='#/'");
  await until("!!document.querySelector('.mode-pick')");
  const returning = await until("!!document.querySelector('.chip-model button')");
  await js("document.querySelector('.chip-model button').click()");
  await until("!!document.querySelector('.menu-options .menu-item')");
  const menu = await js(
    "({options:document.querySelectorAll('.menu-options .menu-item').length,reads:window.__catalogReads,overflow:getComputedStyle(document.querySelector('.menu-options')).overflowY})",
  );
  await wheel(".menu-options");
  menu.afterWheel = await positions(".menu-options");
  await js("document.querySelector('.menu-options').scrollTop=1e6");
  await wheel(".menu-options");
  menu.atBoundary = await positions(".menu-options");
  console.log(JSON.stringify({ ui: true, coldChatMs: cold, warmWorkToChatMs: warm, returnChatMs: returning, readBefore, menu }, null, 2));

  await page.navigate(`${url}/?scenario=diagram`);
  await sleep(2000);
  await until("!!document.querySelector('.convo-inner')");
  if (!baseline) {
    await until("!!document.querySelector('.reply-code .mermaid-diagram svg') && !!document.querySelector('.reply-html')");
    const checked = await js(`(async () => {
      const frame = document.querySelector('.reply-html');
      const { previewDocument } = await import('/src/HtmlPreview.tsx');
      const safe = previewDocument('<style>p{color:red}</style><p>OK</p><meta http-equiv="refresh"><iframe></iframe><script>test</script><a href="x">go</a><img src="x" onload="test()">');
      return frame.getAttribute('sandbox') === '' && frame.srcdoc.includes('<progress')
        && safe.includes("default-src 'none'") && safe.includes('<p>OK</p>') && safe.includes('color:red')
        && !/(<iframe|<script|onload=|href=|src=|refresh)/i.test(safe);
    })()`);
    if (!checked) throw new Error("HTML preview isolation failed");
    await js("document.querySelector('.reply-code[aria-label=HTML] .reply-switch button:last-child').click()");
    await until("document.querySelector('.reply-code[aria-label=HTML] pre')?.textContent.includes('<progress')");
    await js("document.querySelector('.reply-code[aria-label=Mermaid] [aria-label=放大查看]').click()");
    await until("!!document.querySelector('.reply-dialog .mermaid-diagram svg')");
    await js("document.querySelector('.reply-dialog [aria-label=退出放大]').click()");
    await js("document.querySelector('.command-summary').click()");
    await until("Array.from(document.querySelectorAll('.command-history pre.cmd'), n => n.textContent).join('|') === 'git status --short|npm test'");
    console.log("Reply previews, source, enlarged diagram and command history passed");
  }
  await js(`(() => {
    document.getElementById('mock-panel')?.remove();
    const host=document.querySelector('.convo-inner');
    const pre=document.createElement('pre');pre.id='wheel-code';pre.className='cli-out';pre.textContent=Array.from({length:100},(_,i)=>'line '+i+' '+ 'code '.repeat(100)).join('\\n');host.prepend(pre);
    const notice=document.createElement('div');notice.className='ask ask-notice';notice.innerHTML='<div id="wheel-panel" class="ask-text opened"></div>';notice.firstChild.textContent='expanded notice\\n'.repeat(150);host.prepend(notice);
    const space=document.createElement('div');space.style.height='1200px';space.style.flexShrink='0';host.append(space);
    const side=document.querySelector('.sidebar .scroll');const list=document.createElement('div');list.style.height='2000px';side.append(list);
    const input=document.querySelector('textarea'); input.id='wheel-input';input.value='input line\\n'.repeat(200);input.style.height='90px';input.style.overflow='auto';
  })()`);
  const matrix = {};
  for (const selector of ["#wheel-code", "#wheel-panel"]) {
    await js(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start'});document.querySelector(${JSON.stringify(selector)}).scrollTop=0`);
    await sleep(200);
    const before = await positions(selector);
    await wheel(selector);
    const inside = await positions(selector);
    await js(`document.querySelector(${JSON.stringify(selector)}).scrollTop=1e6`);
    await sleep(100);
    const boundaryBefore = await positions(selector);
    await wheel(selector);
    const boundaryAfter = await positions(selector);
    await js(
      `document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start'});document.querySelector('.convo').scrollTop+=40;document.querySelector(${JSON.stringify(selector)}).scrollTop=0`,
    );
    await sleep(100);
    const topBefore = await positions(selector);
    await wheel(selector, -160);
    const topAfter = await positions(selector);
    matrix[selector] = { before, inside, boundaryBefore, boundaryAfter, topBefore, topAfter };
  }
  await js(`(() => {
    const input = document.querySelector('#wheel-input');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(input, 'input line\\n'.repeat(200));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(50);
  await js("const input=document.querySelector('#wheel-input');input.style.height='90px';input.style.overflow='auto';input.scrollTop=0;");
  const inputBefore = await positions("#wheel-input");
  await wheel("#wheel-input");
  const inputAfter = await positions("#wheel-input");
  await js("document.querySelector('#wheel-input').scrollTop=1e6");
  await wheel("#wheel-input");
  matrix.input = { inputBefore, inputAfter, boundary: await positions("#wheel-input") };

  await js("document.querySelector('.sidebar .scroll').scrollTop=0");
  const sideBefore = await positions(".sidebar .scroll");
  await wheel(".sidebar .scroll");
  const sideAfter = await positions(".sidebar .scroll");
  await js("document.querySelector('.sidebar .scroll').scrollTop=1e6");
  await wheel(".sidebar .scroll");
  matrix.sidebar = { sideBefore, sideAfter, boundary: await positions(".sidebar .scroll") };

  await js("import('/src/panes.ts').then(m=>m.openTool('activity'))");
  await until("!!document.querySelector('.tool-body')");
  await js("const p=document.createElement('div');p.style.height='2000px';p.textContent='controlled right pane';document.querySelector('.tool-body').append(p)");
  const rightBefore = await positions(".tool-body");
  await wheel(".tool-body");
  const rightAfter = await positions(".tool-body");
  await js("document.querySelector('.tool-body').scrollTop=1e6");
  await wheel(".tool-body");
  matrix.right = { rightBefore, rightAfter, boundary: await positions(".tool-body") };

  await js(
    `(() => {const e=document.createElement('pre');e.id='wheel-horizontal';e.className='diffstat';e.textContent='wide code '.repeat(500);document.querySelector('.convo-inner').prepend(e);e.scrollIntoView({block:'center'});})()`,
  );
  const horizontalBefore = await positions("#wheel-horizontal");
  await wheel("#wheel-horizontal", 0, 160);
  const horizontalAfter = await positions("#wheel-horizontal");
  await js("document.querySelector('#wheel-horizontal').scrollLeft=1e6");
  await wheel("#wheel-horizontal", 0, 160);
  matrix.horizontal = { horizontalBefore, horizontalAfter, boundary: await positions("#wheel-horizontal") };

  await js(
    `(() => {const backdrop=document.createElement('div');backdrop.className='dialog-backdrop';backdrop.id='wheel-backdrop';const e=document.createElement('div');e.className='dialog';e.id='wheel-dialog';const content=document.createElement('div');content.style.cssText='height:1600px;flex-shrink:0';content.textContent='controlled modal';e.append(content);backdrop.append(e);document.body.append(backdrop);})()`,
  );
  const modalBefore = await positions("#wheel-dialog");
  await wheel("#wheel-dialog");
  const modalAfter = await positions("#wheel-dialog");
  await js("document.querySelector('#wheel-dialog').scrollTop=1e6");
  await wheel("#wheel-dialog");
  matrix.modal = { modalBefore, modalAfter, boundary: await positions("#wheel-dialog") };
  await js("document.getElementById('wheel-backdrop').remove()");
  console.log(JSON.stringify({ nativeWheelMatrix: matrix }, null, 2));

  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const isBaseline = baseline === "f69d86e";
  for (const key of ["#wheel-code", "#wheel-panel"]) {
    const row = matrix[key];
    assert(row.inside.inner > row.before.inner && row.inside.outer === row.before.outer, `${key}: inner scroll priority`);
    assert(isBaseline ? row.boundaryAfter.outer === row.boundaryBefore.outer : row.boundaryAfter.outer > row.boundaryBefore.outer, `${key}: bottom boundary ${isBaseline ? "blocked on baseline" : "chains"}`);
    assert(isBaseline ? row.topAfter.outer === row.topBefore.outer : row.topAfter.outer < row.topBefore.outer, `${key}: top boundary ${isBaseline ? "blocked on baseline" : "chains"}`);
  }
  assert(menu.afterWheel.inner > 0 && menu.atBoundary.window === 0 && menu.atBoundary.left === 0, "model menu scrolls independently");
  assert(inputAfter.inner > inputBefore.inner && inputAfter.outer === inputBefore.outer, "input inner priority");
  if (!isBaseline) assert(sideAfter.inner > sideBefore.inner && sideAfter.outer === sideBefore.outer, "left pane independence");
  assert(rightAfter.inner > rightBefore.inner && rightAfter.outer === rightBefore.outer && rightAfter.left === rightBefore.left, "right pane independence");
  assert(horizontalAfter.x > horizontalBefore.x && horizontalAfter.outer === horizontalBefore.outer, "horizontal code priority");
  assert(modalAfter.inner > modalBefore.inner && modalAfter.outer === modalBefore.outer && matrix.modal.boundary.outer === modalBefore.outer, "modal independence");
  assert(Object.values(matrix).every((row) => Object.values(row).every((p) => p.window === 0)), "no window displacement");
  if (!isBaseline) assert(returning < 100 && menu.reads === readBefore, "return mount retains models without another request");
  if (!baseline) {
    await page.navigate(`${url}/?scenario=diagram&check=workbench`);
    await until("!!document.querySelector('.convo-inner') && !!document.querySelector('.main textarea') && !!document.querySelector('.sidebar .member-top')");
    const checkRight = async () => {
      await until("!!document.querySelector('.wb-aux')");
      // The CSS toggle can appear one frame before Stage's ResizeObserver switches
      // to overlay mode. Opening it during that transition immediately closes it.
      await until(`(() => {
        const toggle = document.querySelector('.wb-aux-toggle');
        return toggle && (!toggle.offsetWidth || toggle.getAttribute('aria-expanded') === 'true' || !document.querySelector('.wb-aux .wb-right'));
      })()`);
      await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      await js(`(() => {
        const toggle = document.querySelector('.wb-aux-toggle');
        if (toggle.offsetWidth && toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      })()`);
      await until("!!document.querySelector('.wb-right [data-widget=work]')");
    };
    // The editor must preserve the live conversation, including unsubmitted input.
    await js(`(() => {
      const input = window.__wbInput = document.querySelector('.main textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'draft for layout regression');
      input.dispatchEvent(new Event('input', {bubbles:true}));
      document.querySelector('.wb-nav .wb-layout-button').click();
    })()`);
    await until("!!document.querySelector('.wb-editor[open]')");
    const choose = (id) => js(`(() => {
      const sel=document.querySelector('.wb-editor header select');
      sel.value=${JSON.stringify(id)};
      sel.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await choose("develop");
    await until("!!document.querySelector('.wb-preview-right .wb-card')");
    await js("document.querySelector('.wb-editor header .primary').click()");
    await checkRight();
    const saved = await js("localStorage.getItem('crossagents.workbench.v1')");
    await js("document.querySelector('.wb-nav .wb-layout-button').click()");
    await until("!!document.querySelector('.wb-editor[open]')");
    await choose("focus");
    await js("document.querySelector('.wb-editor header button.primary').previousElementSibling.click()");
    await until("!document.querySelector('.wb-editor')");
    if (!saved || saved !== await js("localStorage.getItem('crossagents.workbench.v1')") || !(await js(`window.__wbInput === document.querySelector('.main textarea')
        && window.__wbInput.value === 'draft for layout regression'
        && !!document.querySelector('.wb-right [data-widget=work]')`))) {
      throw new Error("layout save or cancel interrupted the conversation");
    }
    await page.navigate(`${url}/?scenario=diagram&check=restored`);
    await until("!!document.querySelector('.convo-inner') && !!document.querySelector('.sidebar .member-top')");
    await checkRight();
    console.log("Workbench save/cancel kept the live composer and draft");

    // Simulate a remote split. Hold both large responses until both panes can render.
    const mathReply = [
      "### 公式与长回复",
      "正文内容。\n".repeat(80),
      "1. **度量 $W^T W$**，径向分量 $n_z = \\sqrt{1-n_x^2-n_y^2}$。",
      "2. 矩阵群 $GL(4)$，距离 $\\mu\\|Z-Z_{\\text{ref}}\\|^2$。",
      "$$" + "x+".repeat(120) + "y$$",
      "回复最后一行",
    ].join("\n");
    await page.navigate(`${url}/?scenario=agent-workspace-sidebar&check=split`);
    await until("!!document.querySelector('.sidebar .member-top')");
    await js(`(async () => {
      const panes = await import('/src/panes.ts');
      const bridge = window.crossagents;
      const original = bridge.request.bind(bridge);
      const { agents } = JSON.parse((await original("GET", "/v1/agents")).body);
      const [first, second] = agents.filter(a => !a.archived_at);
      const gate = new Promise(resolve => { window.releaseDetails = resolve; });
      const log = window.splitReads = { preview: 0, full: 0, lists: 0, limits: [] };
      bridge.request = async (...args) => {
        const path = args[1];
        if (path === '/v1/agents' || path === '/v1/runs') log.lists++;
        if (path.includes('/transcript?')) {
          log.limits.push(new URL(path, location.href).searchParams.get("limit"));
          if (path.includes('slim=true')) log.preview++;
          else { log.full++; await gate; }
          const response = await original(...args);
          const transcript = JSON.parse(response.body);
          const ts = new Date().toISOString();
          transcript.turns = [{
            message_id: "math-" + transcript.agent.id, input: "演示", from: {kind:"human"},
            sent_at: ts, started_at: ts, completed_at: ts, stop_reason: "end_turn",
            items: [{type: "output", stream: "text", text: ${JSON.stringify(mathReply)}}],
          }];
          return {...response, body: JSON.stringify(transcript)};
        }
        return original(...args);
      };
      location.hash = '#/s/' + first.id;
      panes.openBeside(second.id);
      panes.openTool("task");
    })()`);
    await until("window.splitReads.full >= 2 && document.querySelectorAll('.split-session .convo-inner').length === 2");
    const split = await js("window.splitReads");
    assert(split.preview === 2 && split.full === 2 && split.lists === 0, "one preview per pane, no duplicate window lists");
    assert(split.limits.every(limit => limit === "4"), "neither pane loads older turns before scrolling");
    await js("window.releaseDetails()");
    await until("!document.querySelector('.split-session .convo-inner > [role=status]')");
    console.log("Remote split rendered both previews before details, without repeating agent or run lists");
    await until("document.querySelectorAll('.split-session .agent-text math').length === 10");
    await until("Array.from(document.querySelectorAll('.split-session .convo')).every(el => el.scrollHeight-el.scrollTop-el.clientHeight <= 2)");
    assert(await js(`[...document.querySelectorAll('.split-session .convo')].every(el => {
      const long = el.querySelector('.reply-math.display');
      return el.clientHeight > 100 && el.scrollWidth <= el.clientWidth + 1 && long.scrollWidth > long.clientWidth &&
        el.querySelector('math msqrt') && el.innerText.includes("回复最后一行");
    })`), "both panes keep wide equations inside the reply");
    await js("document.querySelector('.split-session .convo').scrollTop = 320");
    await js("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    await js("document.querySelectorAll('.split-session .convo-inner').forEach(el => el.style.paddingBottom = '360px')");
    await until("document.querySelectorAll('.split-session .convo')[1].scrollTop > 320");
    await js("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
    assert(await js(`(() => {
      const [a,b] = document.querySelectorAll('.split-session .convo');
      return Math.abs(a.scrollTop - 320) < 2 && b.scrollHeight-b.scrollTop-b.clientHeight <= 2;
    })()`), "reflow preserves the left reader and follows only the pinned right pane");
    console.log("Split equations and independent scroll passed");
    await page.navigate(`${url}/?scenario=tool-images`);
    await until("!!document.querySelector('.steps-summary[aria-expanded=false]') && document.querySelectorAll('.sp-shots .thumb').length === 1");
    await js("document.querySelector('.steps-summary').click()");
    await until("!!document.querySelector('.steps-summary[aria-expanded=true]') && document.querySelectorAll('.sp-shots .thumb').length === 1");
    await js("document.querySelector('.sp-shots .thumb').click()");
    await until("document.querySelector('.reply-dialog img')?.naturalWidth > 0");
    await js("document.querySelector('.reply-full-image').click()");
    await until("!document.querySelector('.reply-dialog')");
    await page.navigate(`${url}/?scenario=tool-image-paths`);
    await until("document.querySelector('.reply-picture img')?.naturalWidth > 0 && !!document.querySelector('.agent-text .file-link') && !!document.querySelector('.step-products .tool-image-error')");
    console.log("Deduplicated tool image and full-size preview passed");
    await page.navigate(`${url}/?scenario=crash`);
    await until("!!document.querySelector('.topbar .more-toggle')");
    await js(`(async () => {
      const bridge = window.crossagents;
      const original = bridge.request.bind(bridge);
      const { agents } = JSON.parse((await original("GET", "/v1/agents")).body);
      window.sourceId = agents.find(a => a.name === "Nova").id;
      window.reviewerId = agents.find(a => a.name === "iris").id;
      window.requestsToReview = [];
      bridge.request = async (...args) => {
        if (args[0] === 'POST' && args[1].endsWith('/messages')) {
          window.requestsToReview.push(args);
          return {status:200,body:"{}"};
        }
        return original(...args);
      };
      document.querySelector('.topbar .more-toggle').click();
    })()`);
    await until("!!document.querySelector('.more-menu')");
    await js("Array.from(document.querySelectorAll('.more-menu button')).find(b=>b.innerText.includes('故障自动复核')).click()");
    await until("document.querySelector('.incident-watch select')?.options.length === 2");
    await js(`(() => {
      const select = document.querySelector('.incident-watch select');
      select.value = window.reviewerId;
      select.dispatchEvent(new Event('change',{bubbles:true}));
    })()`);
    await until("!!document.querySelector('.incident-watch .primary:enabled')");
    await js("document.querySelector('.incident-watch .primary').click()");
    await until("!!document.querySelector('.review-notice')");
    await js(`(() => {
      const emit = (id) => window.crossagents.emit({type:"agent.error",data:{id,message:"ECONNRESET 127.0.0.1:7890 PRIVATE_LOG"}});
      emit(window.reviewerId);
      if (window.requestsToReview.length) throw Error("unrelated incident sent");
      emit(window.sourceId);
      emit(window.sourceId);
      window.crossagents.emit({type:"agent.status_changed",data:{id:window.sourceId,from:"running",to:"error"}});
    })()`);
    await until("!!document.querySelector('.review-notice a') && !!document.querySelector('.incident-summary')");
    assert(await js(`window.requestsToReview.length === 1 && window.requestsToReview[0][1].includes(window.reviewerId)
      && !/127\\.0|7890|PRIVATE_LOG/.test(window.requestsToReview[0][2])`), "one redacted review for the selected agent");
    await js("document.querySelector('.incident-summary').click()");
    await until("!!document.querySelector('.incident textarea')");
    assert(await js(`!/(PRIVATE_LOG|7890)/.test(document.querySelector('.incident textarea').value)`), "draft excludes logs");
    console.log("Single opt-in incident review and private log exclusion passed");
  }
  if (!baseline) {
    // A previously paired desktop can switch routes without redeeming another code.
    for (const scenario of ["connection-link-remote", "connection-remote"]) {
      await page.navigate(`${url}/?scenario=${scenario}&embed=1`);
      await until("!!document.querySelector('[data-role=path]')");
      const pairing = () => js("window.crossagents.connection.get().then(s => s.remote)");
      const before = await pairing();
      await js(`window.crossagents.request("POST", "/v1/link", JSON.stringify({
        enabled: true, public_addr: "203.0.113.10:4433", relay: "https://relay.example.com"
      }))`);
      await js("document.querySelector('[data-action=read-route]').click()");
      await until("document.querySelector('[data-field=route-address]')?.value === '203.0.113.10:4433'");
      await js("document.querySelector('[data-action=save-route]').click()");
      await until("document.querySelector('[data-role=path]')?.textContent.includes('公网直连 · 24 ms')");
      await until("document.querySelector('[data-role=sidebar-path]')?.textContent.includes('公网直连 · 24 ms')");
      const after = await pairing();
      assert(after.deviceId === before.deviceId && after.pairedAt === before.pairedAt, "route change preserves pairing");
      assert(after.link.custom_relay && after.link.relay === "https://relay.example.com", "fallback relay read from hub");
      await js(`(() => {
        const select = document.querySelector('[data-field=route-mode]');
        select.value = "${before.via === "ssh" ? "ssh" : "auto"}";
        select.dispatchEvent(new Event("change", {bubbles: true}));
      })()`);
      await js("document.querySelector('[data-action=save-route]').click()");
      const label = before.via === "ssh" ? "SSH 隧道" : "经中继";
      await until(`document.querySelector('[data-role=path]')?.textContent.includes("${label}")`);
      assert(!(await pairing()).link?.public_addr, "return to previous route clears the preferred public address");
    }
    console.log("Public UDP, relay fallback and original SSH route passed");
  }
  return {
    baseline: isBaseline ? "f69d86e" : undefined,
    catalogDelayMs: 800,
    coldChatMs: cold,
    warmWorkToChatMs: warm,
    returnChatMs: returning,
    readBefore,
    menu,
    nativeWheelMatrix: matrix,
  };
}

const server = await createServer({
  root,
  configFile: join(root, "vite.config.ts"),
  mode: "mock",
  logLevel: "error",
  cacheDir: join(root, "node_modules/.vite-regression"),
  server: { host: "127.0.0.1", port: 0, strictPort: false },
  plugins: [
    {
      name: "regression-controlled-sources",
      enforce: "pre",
      load(id) {
        return sources.get(id.split("?")[0].replaceAll("\\", "/"));
      },
      transform(code, id) {
        if (!ui) return;
        if (id.endsWith("/src/dev/MockBridge.ts")) return code.replace("for (const step of this.script)", "for (const step of this.script.slice(0, 0))");
        if (id.endsWith("/src/main.tsx")) {
          return code.replace(
            "if (start) {",
            `if (start) {
      localStorage.setItem('crossagents.mode', JSON.stringify('run'));
      if (new URLSearchParams(location.search).get('check') === 'split') {
        window.crossagents.connection.get = async () => ({
          mode: "remote", remote: { deviceId: "test", pairedAt: "test", target: { host: "mock" } }
        });
      }
      const original = window.crossagents.request.bind(window.crossagents);
      window.__catalogReads = 0;
      window.crossagents.request = async (...args) => {
        if (args[1] === '/v1/plugins') { window.__catalogReads++; await new Promise(r => setTimeout(r, 800)); }
        return original(...args);
      };
    `,
          );
        }
      },
    },
    {
      name: "hub-regression-page",
      configureServer(srv) {
        srv.middlewares.use("/hub-regression", async (_req, res) => {
          res.setHeader("Content-Type", "text/html");
          res.end(await srv.transformIndexHtml("/hub-regression", '<div id="root"></div><script type="module" src="/scripts/hub-integration.tsx"></script>'));
        });
      },
    },
  ],
});
await server.listen();
const baseUrl = `http://127.0.0.1:${server.httpServer.address().port}`;
let page = null;
const deadline = setTimeout(() => {
  console.error("regression timed out");
  process.exit(2);
}, 60_000);
deadline.unref();
try {
  page = await launchCdpBrowser({
    width: 1280,
    height: 800,
    noSandbox: !!process.env.CA_SHOT_NO_SANDBOX,
    onConsoleError: (msg) => console.error(msg),
  });
  if (ui) {
    const result = await runUiRegression(page, baseUrl);
    if (outArg) {
      writeFileSync(outArg, JSON.stringify({ browser: page.browser, viewport: [1280, 800], ...result }, null, 2) + "\n");
    }
    process.exitCode = 0;
  } else {
    await page.navigate(`${baseUrl}/hub-regression`);
    for (let i = 0; i < 100 && !(await page.evaluate("!!window.regression")); i++) await sleep(50);
    const result = await page.evaluate("window.regression");
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result?.ok ? 0 : 1;
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await page?.close();
  await server.close();
}
