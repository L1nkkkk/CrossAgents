// Run after npm run build. This isolated browser talks only to the local test fixture.
import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFileSync} from "node:fs";
import {extname} from "node:path";
import {chromium} from "playwright-core";

test("installed shell starts offline, preserves draft and drains exactly once", {timeout: 60000}, async t => {
  const agent = {id:"a",name:"PWA Fixture",plugin:"codex",status:"idle",home:"/a",cwd:"/a",profile:{},created_at:new Date().toISOString()};
  const earlier = {...agent,id:"b",name:"Earlier chat",created_at:"2024-01-01T00:00:00Z"};
  const work = {id:"w",title:"移动测试",repo:"/a",node:"desktop",lead:"a",updated_at:agent.created_at};
  const run = {id:"r",work_id:"w",title:"首轮",planner:"a",repo:"/a",status:"running",created_at:agent.created_at,updated_at:agent.created_at};
  run.status = "awaiting_approval";
  run.config = {worker:"b",reviewer:null,policy:{land:"manual",budget:{}},max_parallel:2};
  run.plan = [{key:"first",title:"移动审批",spec:{goal:"验证手机审批"},depends_on:[]}];
  let approval, created, landed, merged, split;
  const account = (id,node)=>({node,account:{id,label:id,provider:"codex"},status:{logged_in:true,limits:[],rate_limits:[]},agents:[],
    models_known:true,models:[{id:"demo",efforts:["high"]}]});
  const accounts = [account("local-user","local"), account("other-user","pc")];
  const messages = [];
  const reply = [
    "### 三、矩阵与向量示例",
    "这是长回复中的一个段落。\n\n".repeat(12),
    "1. **矩阵乘法（$W^T W$ 的结果）**，使用 $J^T J$ 替代。",
    "2. 单位向量的径向分量 $n_z = \\sqrt{1-n_x^2-n_y^2}$。",
    "3. 示例包含 **$GL(4)$ 群**。",
    "- 迭代 $K$ 步求出 $Z_{\\text{ref}}$，计算距离 $\\mu\\|Z-Z_{\\text{ref}}\\|^2$。",
    "", "\\[", "\\frac{a}{b} + \\sqrt{c}", "\\]", "",
    "$$" + "x+".repeat(50) + "y$$",
    "", "行内代码 `$n_z$` 和价格 $5 到 $10，括号公式 \\(x^2\\)。",
    "```txt", "$W^T W$", "```",
    "保留错误 $\\notARealMacro{x}$，未完成 $a + b",
    "", "回复最后一行",
  ].join("\n");
  const errors = [];
  let broken = false;
  let releaseOverride;
  let checks = 0;
  let upgrade = false;
  let streams = 0;
  let stream;
  const server = createServer((req,res) => {
    const path = new URL(req.url,"http://localhost").pathname;
    if (path === "/v1/events") {
      stream = res;
      streams++;
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      res.write(": live\n\n");
      return;
    }
    if (path === "/v1/agents/a/messages") {
      let body="";
      req.on("data",chunk => body+=chunk);
      req.on("end",() => { messages.push(JSON.parse(body)); res.end("{}"); });
      return;
    }
    if (upgrade && path === "/v1/agents/a/transcript") {
      const event = (seq, type, data={}) => stream.write("data: "+ JSON.stringify({
        seq, type:"agent."+type, ts:agent.created_at, data:{id:"a",message_id:"m",...data},
      })+"\n\n");
      event(2,"input",{text:"incoming"});
      event(3,"turn_started");
      event(5,"output",{text:"world"});
      event(4,"output",{text:"hello "});
      event(5,"output",{text:"world"});
      setTimeout(() => res.end(JSON.stringify({
        agent,delivery:{state:"turn"},last_seq:1,turns:[],
      })),180);
      return;
    }
    if (req.method === "POST" && (path === "/v1/runs/r/land" || path.startsWith("/v1/accounts/groups/"))) {
      let body = "";
      req.on("data", chunk => body+=chunk);
      req.on("end", () => {
        if (path.endsWith("/land")) {
          landed = JSON.parse(body);
          res.writeHead(409);
          res.end("repo has uncommitted changes on main. Landing refused. Call run_finish:\nconflict.ts");
        } else {
          if (path.endsWith("/merge")) {
            merged = JSON.parse(body);
            for (const a of accounts) a.pool_group="demo";
          } else {
            split = JSON.parse(body);
            for (const a of accounts) delete a.pool_group;
          }
          res.end("{}");
        }
      });
      return;
    }
    if (req.method === "POST" && (path === "/v1/agents" || path === "/v1/runs/r/approve")) {
      let body = "";
      req.on("data", chunk => body+=chunk);
      req.on("end", () => {
        if (path === "/v1/agents") {
          created = JSON.parse(body);
          res.end(JSON.stringify({...agent,id:"review"}));
        } else {
          approval = JSON.parse(body);
          run.status = "running";
          res.end(JSON.stringify({run,tasks:[]}));
        }
      });
      return;
    }
    if (path.startsWith("/v1/")) {
      const data = {
        "/v1/agents":{agents:[earlier,agent]}, "/v1/info":{version:"test",features:["plan_reviewers"],plugins:[],machine:{hostname:"test",os:"windows"}},
        "/v1/plugins":{plugins:[{name:"codex",models:["demo"],efforts_by_model:{demo:["high"]}}]},
        "/v1/works":{works:[work]}, "/v1/runs":{runs:[run]},
        "/v1/works/w":{work,runs:[run],history:[]},
        "/v1/runs/r/diff":{head:"work",base:"main",diff:"+ New change",truncated:false},
        "/v1/runs/r":{run,tasks:run.status === "awaiting_approval" ? [] : [{id:"t",title:"检查工作组",status:"reviewing",reviewer:"a"}]},
        "/v1/agents/a/transcript":{agent,delivery:{state:"turn"},capabilities:{steer:true},turns:[{
          message_id:"canvas",input:"LOD",sent_at:agent.created_at,completed_at:agent.created_at,
          items:[{type:"output",stream:"text",text:'```ca-canvas\n{"type":"lod"}\n```\n'+reply}],
        }],last_seq:1},
        "/v1/questions":{items:[]}, "/v1/nodes":{nodes:[]}, "/v1/quota":{accounts},
      };
      res.end(JSON.stringify(data[path] ?? {}));
      return;
    }
    try {
      if (path.includes("..")) throw Error();
      const file = path === "/" ? "/index.html" : path;
      const type = {".html":"text/html",".js":"application/javascript",".css":"text/css",".svg":"image/svg+xml",".png":"image/png",".webmanifest":"application/manifest+json"}[extname(file)];
      res.setHeader("Content-Type",type ?? "application/octet-stream");
      res.setHeader("Cache-Control","no-store");
      let content = readFileSync("dist"+file);
      if (file === "/version.json") {
        checks++;
        if (releaseOverride === "offline") { res.writeHead(503); res.end(); return; }
        content = JSON.stringify({...JSON.parse(content), ...releaseOverride});
      }
      if (upgrade && file==="/sw.js") content = content.toString().replace('const BUILD = "', 'const BUILD = "upgrade');
      if (broken && file==="/sw.js") content = content.toString().replace('const BUILD = "', 'const BUILD = "broken');
      if (broken && file.endsWith(".css")) content = "truncated";
      res.end(content);
    } catch { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  t.after(() => {server.closeAllConnections();server.close()});
  const url = "http://127.0.0.1:"+server.address().port;
  const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL ?? "chrome", headless:true});
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror",err => {errors.push(err.message);console.error(err.message)});
  await page.goto(url);
  await page.getByText("HTTPS 直连（备选）").click();
  await page.getByPlaceholder("https://desktop.tailnet.ts.net").fill(url);
  await page.getByPlaceholder("cad_...").fill("fixture");
  await page.getByText("连接中心",{exact:true}).click();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const firstChat = page.locator(".project-rows .agent-name").first();
  assert.equal(await firstChat.innerText(),"PWA Fixture");
  stream.write("data: "+JSON.stringify({
    seq:1,type:"agent.input",ts:new Date().toISOString(),
    data:{id:"b",message_id:"recent",from:{kind:"human"},text:"most recent"},
  })+"\n\n");
  await page.waitForFunction(() => document.querySelector(".project-rows .agent-name")?.textContent === "Earlier chat");
  await page.getByRole("button",{name:"Work",exact:true}).click();
  await page.getByText("移动测试",{exact:true}).click();
  await page.getByText("首轮",{exact:true}).click();
  await page.getByLabel("执行人",{exact:true}).selectOption("id:b");
  await page.getByLabel("审核人",{exact:true}).selectOption("new:codex:local-user");
  await page.getByLabel("审核人模型",{exact:true}).selectOption("demo");
  await page.getByLabel("审核人推理强度",{exact:true}).selectOption("high");
  assert.ok(await page.locator(".work-index").evaluate(e=>e.scrollWidth <= e.clientWidth+1));
  await page.getByRole("button",{name:"批准并开工"}).click();
  await page.getByText("检查工作组",{exact:true}).waitFor();
  assert.equal(created.model,"demo");
  assert.equal(created.config.effort,"high");
  assert.equal(created.role,"reviewer");
  assert.equal(created.config.account,"local-user");
  assert.equal(approval.assignees.first,"b");
  assert.deepEqual(approval.reviewers.first,{agent:"review",fresh:true});
  await page.getByText("审核中",{exact:true}).waitFor();
  Object.assign(run,{status:"completed",branch:"work",base_branch:"main"});
  await page.getByRole("button",{name:"刷新",exact:true}).click();
  await page.getByRole("button",{name:"查看改动"}).click();
  await page.getByRole("button",{name:"合并分支"}).click();
  assert.equal(landed, undefined);
  await page.getByRole("button",{name:"确认合并"}).click();
  await page.getByText("conflict.ts",{exact:true}).waitFor();
  assert.equal(landed.mode,"merge");
  await page.getByRole("button",{name:"返回",exact:true}).click();
  await page.getByText("首轮",{exact:true}).waitFor();
  await page.getByRole("button",{name:"对话",exact:true}).click();
  assert.equal(await firstChat.innerText(),"Earlier chat");
  await page.getByRole("button",{name:"概览",exact:true}).click();
  const check = page.getByRole("button",{name:"前端更新",exact:true});
  const checkStatus = page.locator('.card[role="status"]');
  await check.click();
  await checkStatus.filter({hasText:"已核对当前站点"}).waitFor();
  releaseOverride = {build:"aaaaaaaaaaaaaaaa",version:"9.0.0"};
  await check.click();
  await checkStatus.filter({hasText:"本机还未启用"}).waitFor();
  releaseOverride = "offline";
  await check.click();
  await checkStatus.filter({hasText:"无法核对服务器版本"}).waitFor();
  releaseOverride = {entry:"assets/index-replaced.js"};
  await check.click();
  await checkStatus.filter({hasText:"当前页面尚未切换"}).waitFor();
  await page.locator(".update-prompt").getByText("稍后").click();
  assert.equal(checks,4);
  releaseOverride = undefined;
  await page.getByText(/管理账号分组/).first().click();
  await page.getByLabel("更改账号分组").first().selectOption({index:1});
  await page.getByRole("button",{name:"确认合并分组"}).click();
  await page.getByText("管理账号分组 · 2 个实例",{exact:true}).click();
  assert.equal(merged.members.length,2);
  await page.getByLabel("更改账号分组").first().selectOption({index:1});
  await page.getByRole("button",{name:"确认拆分"}).click();
  await page.getByText("管理账号分组 · 1 个实例",{exact:true}).first().waitFor();
  assert.ok(split.member.account_id);
  await page.goto(url+"/#session?id=a");
  const formulas = page.locator(".reply-math math");
  await formulas.first().waitFor();
  assert.equal(await formulas.count(),10);
  assert.equal(await page.locator("strong math").count(),2);
  assert.equal(await page.locator("math msqrt").count(),2);
  assert.equal(await page.locator("math mfrac").count(),1);
  assert.equal(await page.locator(".md-inline-code").first().innerText(),"$n_z$");
  assert.equal(await page.locator("pre").filter({hasText:"$W^T W$"}).count(),1);
  const prose = await page.locator(".assistant-body .prose").innerText();
  for (const text of ["$5 到 $10", "$\\notARealMacro{x}$", "$a + b"]) assert.ok(prose.includes(text), text);
  assert.ok(await page.locator(".reply-math.display").last().evaluate(el => el.scrollWidth > el.clientWidth));
  const scroller = page.locator(".session-messages");
  assert.ok(await scroller.evaluate(el => el.scrollWidth <= el.clientWidth));
  // Ensure the initial long reply overflows by more than the 120px follow threshold.
  await page.waitForFunction(() => {
    const el = document.querySelector(".session-messages");
    return el.scrollHeight - el.clientHeight > 120 && el.scrollHeight - el.clientHeight - el.scrollTop <= 2;
  });
  await scroller.evaluate(el => { el.scrollTop = 0; });
  await page.getByRole("button",{name:"回到底部"}).click();
  await page.waitForFunction(() => {
    const el = document.querySelector(".session-messages");
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  });
  const last = await page.getByText("回复最后一行",{exact:true}).boundingBox();
  assert.ok(last.y > 0 && last.y + last.height <= (await page.locator(".composer-dock").boundingBox()).y);
  const lod = page.locator(".mobile-canvas #lod");
  await lod.press("ArrowRight");
  assert.equal(await page.locator(".mobile-canvas #num").innerText(),"4.250");
  const box = page.locator(".composer-textarea");
  await box.fill("first draft");
  await page.locator('input[type=file]').setInputFiles({name:"sample.txt",mimeType:"text/plain",buffer:Buffer.from("hello")});
  await page.getByText("sample.txt").waitFor();
  await page.getByText("PWA Fixture",{exact:true}).first().waitFor();
  await page.waitForFunction(()=>!document.querySelector(".status-banner"));
  await page.waitForTimeout(200);
  assert.equal(streams,1);
  broken = true;
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    await reg.update();
    const worker = reg.installing;
    if (worker) await new Promise(resolve => worker.onstatechange = () => {
      if (["redundant","installed"].includes(worker.state)) resolve();
    });
    if (reg.waiting) throw Error("incomplete worker installed");
  });
  await context.setOffline(true);
  await page.reload({waitUntil:"domcontentloaded"});
  assert.equal(await box.inputValue(),"first draft");
  await formulas.first().waitFor();
  assert.equal(await formulas.count(),10);
  await lod.press("Home");
  assert.equal(await page.locator(".mobile-canvas #num").innerText(),"0.000");
  await page.locator(".composer-send-btn").click();
  await page.getByText(/联网后自动发送/).waitFor();
  await box.fill("new edit");
  await page.waitForTimeout(150);
  await page.reload({waitUntil:"domcontentloaded"});
  assert.equal(await box.inputValue(),"new edit");
  assert.equal(messages.length,0);
  await context.setOffline(false);
  await page.locator(".outbox-row").waitFor({state:"detached"});
  assert.equal(messages.length,1);
  assert.ok(messages[0].client_message_id);
  assert.equal(messages[0].text,"first draft");
  assert.equal(messages[0].attachments[0].data,"aGVsbG8=");
  assert.equal(messages[0].attachments[0].name,"sample.txt");
  assert.equal(await box.inputValue(),"new edit");
  assert.equal(messages[0].steer,undefined);
  for (const mode of ["auto","queue","now"]) {
    await box.fill(mode);
    await page.getByLabel("发送方式").selectOption(mode);
    await page.locator(".composer-send-btn").click();
    await page.waitForFunction(()=>!document.querySelector(".composer-textarea").value && !document.querySelector(".outbox-row"));
  }
  assert.equal(messages[1].steer,true);
  assert.equal(messages[2].steer,undefined);
  assert.equal(messages[2].now,undefined);
  assert.equal(messages[3].now,true);
  await box.fill("after upgrade");
  broken = false;
  upgrade = true;
  await page.evaluate(async()=>{await (await navigator.serviceWorker.ready).update()});
  await page.locator(".update-prompt").waitFor();
  await Promise.all([page.waitForEvent("domcontentloaded"),page.locator(".update-prompt .accent").click()]);
  assert.equal(await box.inputValue(),"after upgrade");
  await page.getByText("hello world",{exact:true}).waitFor();
  // The first events can replay against the cached Canvas turn before the
  // delayed snapshot replaces it. Test reading positions on the new snapshot.
  await page.locator('[data-turn="canvas"]').waitFor({state:"detached"});
  await page.locator('[data-turn="m"]').getByText("hello world",{exact:true}).waitFor();
  assert.equal(await page.getByText("incoming",{exact:true}).count(),1);
  // A long answer can arrive in multiple events, even mid-formula.
  const output = (seq,text) => stream.write("data: "+JSON.stringify({
    seq,type:"agent.output",ts:agent.created_at,data:{id:"a",message_id:"m",text},
  })+"\n\n");
  output(6,"\n\n"+"流式输出的正文。\n".repeat(240)+"\n$n_z = \\sqrt{1-");
  await page.getByText("$n_z = \\sqrt{1-",{exact:true}).waitFor();
  output(7,"n_x^2-n_y^2}$\n\n第一段结束");
  const streamed = page.locator('[data-turn="m"] .assistant-body');
  await streamed.locator("math msqrt").waitFor();
  const atBottom = () => {
    const el = document.querySelector(".session-messages");
    return el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  };
  await page.waitForFunction(atBottom);
  await scroller.evaluate(el => { el.scrollTop = 120; });
  const jump = page.getByRole("button",{name:"回到底部"});
  await jump.waitFor();
  output(8,"\n\n完整结尾 $GL(4)$");
  await page.getByText(/完整结尾/).waitFor();
  assert.equal(await scroller.evaluate(el => el.scrollTop),120);
  await streamed.locator("math").nth(1).waitFor();
  assert.equal(await streamed.locator("math").count(),2);
  await jump.click();
  await page.waitForFunction(atBottom);
  assert.ok(await page.getByText(/完整结尾/).evaluate(el =>
    el.getBoundingClientRect().bottom <= document.querySelector(".composer-dock").getBoundingClientRect().top));
  await page.getByRole("button",{name:"返回",exact:true}).click();
  await page.getByText("草稿",{exact:true}).waitFor();
  await page.locator(".agent-row").filter({hasText:"PWA Fixture"}).click();
  assert.equal(await box.inputValue(),"after upgrade");
  await page.getByRole("button",{name:"返回",exact:true}).click();
  await page.locator(".tab-btn").filter({hasText:"概览"}).click();
  await page.getByRole("button",{name:"忘记",exact:true}).click();
  await page.getByRole("button",{name:"确认忘记",exact:true}).click();
  await page.getByText("HTTPS 直连（备选）").waitFor();
  await page.waitForFunction(async()=>!(await indexedDB.databases()).some(db=>db.name.startsWith("crossagents-mobile-")));
  assert.deepEqual(errors,[]);
});
