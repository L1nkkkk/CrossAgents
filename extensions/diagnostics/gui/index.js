const home = "#/ext/diagnostics/overview";
const repo = "https://github.com/L1nkkkk/CrossAgents/issues";
const ago = t => new Date(t * 1000).toLocaleString("zh-CN", {month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
const reason = {sent:"复核已送达",unknown:"复核送达未知",skipped:"已跳过忙碌或不匹配的会话",sending:"复核请求发送中"};
const statusText = {armed:"已预约相同故障再次出现时提交",checking:"正在查询 GitHub",sending:"正在核对 GitHub",linked:"已关联",expired:"预约已到期",
  offline:"无法查询，请检查 Hub 的 gh 登录与网络",uncertain:"提交结果未确认，请先查重，勿重复提交",not_found:"未检索到同编号的 Issue"};
const pct = v => Number.isFinite(v) ? v.toFixed(0)+"%" : "—";
const external = {target:"_blank",rel:"noreferrer noopener"};
export const eligible = (a,b) => !!a?.cwd && a.id !== b.id && a.cwd === b.cwd && (a.node||"") === (b.node||"") &&
  !a.archived_at && !b.archived_at && b.plugin !== "external" && b.status === "idle";

export function activate(ca) {
  ca.styles.add("./diagnostics.css");
  const {createElement:h,useState,useEffect,useSyncExternalStore}=ca;
  const listeners=new Set();
  let store={items:[],watch:[],agents:[],nodes:[],busy:false,error:"",selected:0};
  let timer, disposed=false, active, dirty=false;
  const set=patch=>{ if(disposed)return; store={...store,...patch}; listeners.forEach(f=>f()); };
  const refresh=()=>run("list");
  const later=(delay=1200)=>{
    clearTimeout(timer);
    if(!disposed && listeners.size && !document.hidden)timer=setTimeout(refresh,delay);
  };
  async function run(action, args={}) {
    if (disposed) return;
    if (store.busy) {if(action==="list")dirty=true;return;}
    set({busy:true,error:""});
    try {
      active=ca.tools.call("manage",{action,...args});
      const data=await active;
      if(disposed)return;
      if(data.error){set({error:data.error});return;}
      if(data.items){
        const patch={items:data.items,watch:data.watch,metrics:data.metrics};
        if(action==="list"){
          const [a,n]=await Promise.allSettled([ca.hub.request("GET","/v1/agents"),ca.hub.request("GET","/v1/nodes")]);
          patch.agents=a.value?.agents||[];
          patch.nodes=n.value?.nodes||[];
        }
        set(patch);
      }
      return data;
    } catch { set({error:"未能确认操作结果。请刷新并检查 Hub 插件日志及 Python 3 环境。"}); }
    finally {active=null;set({busy:false});later(dirty?800:45000);dirty=false;}
  }
  const subscribe=f=>{
    listeners.add(f);
    if(listeners.size===1)later(1);
    return ()=>{listeners.delete(f);if(!listeners.size)clearTimeout(timer)};
  };
  const snap=()=>store;
  const useData=()=>useSyncExternalStore(subscribe,snap);
  const visibility=()=>{if(document.hidden)clearTimeout(timer);else later(100)};
  document.addEventListener("visibilitychange",visibility);
  const off=ca.events.on("agent.error",()=>later(1600));
  const name=id=>store.agents.find(a=>a.id===id)?.name||"已离线会话";
  const node=id=>store.nodes.find(n=>n.id===id)?.name||"节点";
  const button=(label,click,disabled=false,cls="")=>h("button",{type:"button",className:cls,disabled:disabled||store.busy,onClick:click},label);
  const row=(...parts)=>h("div",{className:"dx-row"},...parts);
  const note=text=>h("div",{className:"dx-note"},text);
  const session=id=>h("a",{href:"#/s/"+encodeURIComponent(id)},name(id)+" ↗");
  const error=()=>store.error&&h("div",{role:"alert",className:"dx-error"},store.error);
  const pick=(value,change,opts,label)=>h("select",{value,onChange:e=>change(e.target.value),"aria-label":label},
    h("option",{value:""},label),opts.map(a=>h("option",{key:a.id,value:a.id},a.name+" · "+(a.model||a.plugin))));
  const peers=id=>{const source=store.agents.find(a=>a.id===id);return store.agents.filter(b=>eligible(source,b))};
  function Settings(){
    const s=useData(),[source,choose]=useState(""),[peer,select]=useState(""),[continuous,repeat]=useState(false);
    const valid=peers(source).some(a=>a.id===peer);
    return h("div",{className:"dx dx-settings"},
      h("strong",null,"后台复核"),note("选择同一节点、同一工作目录中的独立空闲会话。由 Hub 触发，关闭桌面后仍生效。"),
      row(pick(source,id=>{choose(id);select("")},s.agents.filter(a=>!a.archived_at),"监听会话"),pick(peer,select,peers(source),"复核会话")),
      h("label",null,h("input",{type:"checkbox",checked:continuous,onChange:e=>repeat(e.target.checked)})," 持续监听，同一来源每 30 分钟至多一次"),
      note("只发送脱敏摘要，可能产生模型费用。目标忙碌时跳过。不会把 AI 的回复自动发到 GitHub。"),
      row(button(continuous?"启用持续复核":"启用一次",()=>run("watch",{source,reviewer:peer,mode:continuous?"continuous":"once"}),!valid,"primary"),button("刷新",refresh)),
      s.watch.map(w=>h("div",{className:"dx-row dx-watch",key:w.source},session(w.source),"→",session(w.reviewer),note(w.mode==="once"?"一次":"持续"),button("停止",()=>run("unwatch",{source:w.source})))),
      h("hr"),h("label",null,h("input",{type:"checkbox",checked:!!s.metrics,disabled:s.busy,onChange:e=>run("settings",{metrics:e.target.checked})})," 附上故障发生时可用的资源样本"),
      note("远程只读取节点监控最近 20 秒、连接一致的采样。没有新数据时保持空白。"),error());
  }
  function Feedback({item:x}){
    const [fields,change]=useState({steps:"",expected:"",control:""}),[preview,show]=useState(null);
    const [checked,check]=useState(false);
    const input=(key,label)=>h("label",null,label,h("textarea",{rows:key==="steps"?3:2,value:fields[key],maxLength:{steps:1800,expected:500,control:900}[key],
      disabled:store.busy,onChange:e=>{change({...fields,[key]:e.target.value});show(null);check(false)}}));
    const call=action=>run(action,{id:x.id});
    const send=action=>{if(checked&&preview)run(action,{id:x.id,...fields,approved:preview.approved});check(false)};
    const complete=Object.values(fields).every(v=>v.trim());
    const blocked=x.closed===1||["sending","checking","uncertain"].includes(x.status);
    const url=preview&&repo+"/new?"+new URLSearchParams({title:preview.title,body:preview.body});
    return h("section",{className:"dx-box"},
      row(h("strong",null,"GitHub 反馈"),x.issue?h("a",{...external,href:repo+"/"+x.issue.number},"#"+x.issue.number+" · "+(x.issue.state==="closed"?"已关闭":"开放中")):null,
        !x.armed&&button(x.issue?"同步状态":"按编号查重",()=>call(x.issue?"track":"search")),
        h("a",{...external,href:repo+"?q="+encodeURIComponent("is:issue "+x.evidence.symptom)},"搜索相似问题 ↗")),
      x.status&&note(statusText[x.status]+(x.armed&&x.armed_until?" · 截至 "+ago(x.armed_until):"")),
      x.armed&&button("撤销预约",()=>call("disarm")),
      !x.issue&&!x.armed&&h("details",null,h("summary",null,"填写复现记录与预览草稿"),
        note("草稿只保留在当前面板，切换记录前请先复制。请勿填写密钥、用户名、网址或私人路径。"),
        input("steps","前置条件与最小复现步骤"),input("expected","期望结果"),input("control","实际表现、原生 CLI 对照与复现次数"),
        button("生成预览",async()=>{const r=await run("draft",{id:x.id,...fields});if(r)show(r)}),
        preview&&h("div",null,h("pre",null,preview.title+"\n\n"+preview.body),
          note("公开仓库 L1nkkkk/CrossAgents。请移除私人信息。浏览器预填会把内容写入网址，直接提交使用 Hub 上已登录的 gh 账号。"),
          row(h("a",{...external,href:url.length<6000?url:repo+"/new"},url.length<6000?"带到 GitHub 确认 ↗":"打开 GitHub，请手动复制长正文 ↗")),
          h("label",null,h("input",{type:"checkbox",checked:checked,disabled:!complete,onChange:e=>check(e.target.checked)})," 已核实复现记录并同意公开这份草稿"),
          row(button("查重并公开提交",()=>send("publish"),!checked||!complete||blocked),
            x.evidence.kind==="app"&&button("7 天内再现时提交一次",()=>send("arm"),!checked||!complete||blocked)),
          note("预约仅限相同会话、工作目录、版本和错误内容。只提交上面确认的文字。"))));
  }
  function Probe({n,vendor}){
    const [pending,ask]=useState(false), [message,say]=useState("");
    const fmt=c=>c?.installed===false?"未安装":c?.installed?c.version:"未知";
    async function check(){
      ask(false);say("正在请求…");
      try {
        const suffix=n.node==="local"?"":"?node="+encodeURIComponent(n.node);
        await ca.hub.request("POST","/v1/plugins/"+encodeURIComponent(vendor)+"/self-check"+suffix);
        say("已请求。稍后重新对照，节点未回传结果时不能视作通过。");
      } catch {say("未能确认请求，请检查管理权限、节点和 CLI 状态。")}
    }
    return h("div",null,
      row(h("strong",null,node(n.node)+" · "+n.machine.join(" ")),note(n.online?fmt(n.reported)+" / "+fmt(n.hub):"离线"),
        n.hub?.checking?"自检中":({known_good:"历史已跑通",protocol_failed:"协议异常"})[n.hub?.protocol],
        n.canCheck && n.hub?.installed && !pending && button("协议自检",()=>ask(true),!!message||n.hub.checking)),
      pending && row("通过 CrossAgents 在本节点启动一次 "+vendor+" 自检，可能消耗额度。",
        button("确认自检",check),button("返回",()=>ask(false))),
      message&&note(message));
  }
  function Detail({item:x}){
    const e=x.evidence, m=e.metrics;
    const [peer,select]=useState(""),[checks,show]=useState(null),[deleting,confirm]=useState(false);
    const call=action=>run(action,{id:x.id});
    return h("div",{className:"dx-detail"},
      h("section",{className:"dx-box"},
        row(h("span",{className:"dx-badge"},e.category),session(x.source),note("累计 "+x.count+" 次 · "+ago(x.last))),
        h("h3",null,e.symptom,e.signal?" · "+e.signal:""),
        note(["Hub "+e.hub,...e.machine,e.vendor+" "+e.cli].join(" · ")),h("p",null,e.hint),
        Object.keys(m).length>0&&row(...[["CPU",m.cpu],["内存",m.ram],["磁盘",m.disk],["GPU",m.gpu]].map(([k,v])=>h("span",{className:"dx-metric",key:k},k+" "+pct(v)))),
        row(button("对照节点与 CLI",async()=>{const r=await call("probe");if(r)show(r.nodes)}),
          !x.closed&&button("标记解决",()=>call("resolve")),button(deleting?"确认删除":"删除记录",()=>deleting?call("delete"):confirm(true))),
        checks&&h("div",{className:"dx-probes"},note("节点上报 / Hub 清单 · 仅读取状态，未重跑原始命令。"),
          !checks.length&&note("未获取到节点"),checks.map(n=>h(Probe,{key:n.node,n,vendor:e.vendor})))),
      h("section",{className:"dx-box"},row(h("strong",null,"AI 复核"),x.review&&note(reason[x.review]),x.target&&session(x.target)),
        row(pick(peer,select,peers(x.source),"选择空闲会话"),button("发送一次复核请求",()=>run("review",{id:x.id,reviewer:peer}),!peers(x.source).some(a=>a.id===peer))),
        note("仅发送分类、版本和可用的采样摘要。将使用所选会话的模型额度。")),
      h(Feedback,{item:x}),error());
  }
  function Summary({mini=false}){
    const s=useData(),list=s.items.filter(x=>!x.closed);
    return h("div",{className:"dx dx-compact"},h("a",{href:home},"故障诊断 · "+list.length+" 待排查 ↗"),
      !mini&&list.slice(0,3).map(x=>h("a",{key:x.id,href:home,onClick:()=>set({selected:x.id})},x.evidence.symptom+" · "+x.count+" 次")),error());
  }
  function Panel(){
    const s=useData(),[filter,choose]=useState("open");
    const list=s.items.filter(x=>filter==="all"||(filter==="app"?x.evidence.kind==="app":!x.closed));
    const x=list.find(r=>r.id===s.selected)||list[0];
    // Keep a draft attached to the selected fault when a newer one arrives.
    useEffect(()=>{if(x&&s.selected!==x.id)set({selected:x.id})},[x?.id,s.selected]);
    return h("div",{className:"dx dx-panel"},
      row(h("h2",null,"故障诊断"),note("Hub 后台记录 · "+s.watch.length+" 条复核规则"),button(s.busy?"处理中…":"刷新",refresh)),
      h("details",{className:"dx-box"},h("summary",null,"自动复核与资源采样"),h(Settings)),
      row(...[["open","待排查"],["app","疑似产品缺陷"],["all","全部"]].map(([id,text])=>h("button",{key:id,"aria-pressed":filter===id,onClick:()=>choose(id)},text))),
      error(),
      x?h("div",{className:"dx-grid"},
        h("div",{className:"dx-list"},list.map(r=>h("button",{key:r.id,"aria-pressed":r.id===x.id,onClick:()=>set({selected:r.id})},
            h("strong",null,r.evidence.symptom),note((r.closed?"已解决 · ":"")+name(r.source)+" · "+r.count+" 次"),note(ago(r.last))))),
        h(Detail,{key:x.id,item:x})):
        h("section",{className:"dx-box"},h("strong",null,s.busy?"正在读取记录…":"当前没有匹配的故障"),note("启用后只记录新会话异常。默认不调用模型或向 GitHub 发送数据。")));
  }
  if(ca.widgets?.register)ca.widgets.register({id:"overview",title:"故障诊断",defaultLocation:"left",
    views:{mini:()=>h(Summary,{mini:true}),compact:()=>h(Summary),standard:()=>h(Summary),full:()=>h(Panel)}});
  else ca.pages.register({id:"overview",label:"故障诊断",render:()=>h(Panel),sidebar:()=>h(Summary)});
  ca.settings.register({id:"policy",label:"故障诊断",render:()=>h(Settings)});
  ca.tabs?.register({id:"faults",label:"故障诊断",render:()=>h(Summary)});
  return ()=>{disposed=true;clearTimeout(timer);active?.cancel?.();off();document.removeEventListener("visibilitychange",visibility);listeners.clear()};
}
