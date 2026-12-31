const isNum = Number.isFinite;
const pct = n => isNum(n) && n >= 0 && n <= 100 ? n : null;
const temp = n => isNum(n) && n > 0 && n <= 140 ? n : null;
const label = v => typeof v === "string" ? v.slice(0, 120) : "";
const percent = n => !isNum(n) ? "—" : n > 0 && n < 1 ? "<1%" : Math.round(n) + "%";
const count = n => isNum(n) && n >= 0 ? n : null;
export function rate(n) {
  if (count(n) === null) return "—";
  const i = n < 1024 ? 0 : Math.min(3, Math.floor(Math.log2(n) / 10));
  return (n / 1024**i).toFixed(i ? 1 : 0) + " " + ["B","KiB","MiB","GiB"][i] + "/s";
}
function duration(seconds) {
  const days = Math.floor(seconds / 86400);
  return (days ? days + " 天 " : "") + Math.floor(seconds / 3600) % 24 + " 小时 " + Math.floor(seconds / 60) % 60 + " 分";
}
const degrees = n => isNum(n) ? Math.round(n) + "°C" : "—";
const gib = n => (n / 1073741824).toFixed(1);
const capacity = (a,b) => isNum(a) && isNum(b) && b > 0 && a >= 0 && a <= b
  ? { percent: 100*a/b, text: gib(a) + " / " + gib(b) + " GiB", free: gib(b-a) + " GiB 可用" }
  : { percent: null, text: "未提供", free: "" };

export function metrics(s) {
  const gpus = (Array.isArray(s.gpus) ? s.gpus : []).slice(0,16).filter(g => g && typeof g === "object")
    .map(g => ({ name: label(g.name), gpu: pct(g.load), temp: temp(g.temp), engine: g.source === "engine",
      watts:count(g.watts), powerLimit:count(g.powerLimit), clock:count(g.clock), memoryClock:count(g.memoryClock),
      fan:pct(g.fan), encode:pct(g.encode), decode:pct(g.decode),
      vram: capacity(g.used,g.total) }));
  const gpu = gpus.reduce((best,g) => !best || (g.gpu ?? -1) > (best.gpu ?? -1) ? g : best, null);
  const memory = capacity(s.used,s.total), storage = capacity(s.diskUsed,s.diskTotal);
  return { model: label(s.model), cores: isNum(s.cores) ? s.cores : null, cpu: pct(s.cpu),
    perCore:Array.isArray(s.perCore) ? s.perCore.slice(0,128).map(pct) : [],
    uptime:count(s.uptime), processes:count(s.processes), threads:count(s.threads),
    rx:count(s.rx), tx:count(s.tx), readRate:count(s.readRate), writeRate:count(s.writeRate),
    commit:capacity(s.committed,s.commitLimit), swap:capacity(s.swapUsed,s.swapTotal),
    volumes:(Array.isArray(s.volumes)?s.volumes:[]).slice(0,32)
      .filter(v=>v && label(v.name) && v.name!==s.disk).map(v=>({name:label(v.name),...capacity(v.used,v.total)})),
    cpuTemp: temp(s.temp), memory, mem: memory.percent, device:label(s.disk), storage, disk:storage.percent,
    gpu: gpu?.gpu, gpuTemp: gpu?.temp, adapter: gpu, vram: gpu?.vram.percent, gpus };
}

export function current(node, packet) {
  if (!node.online) return { status:"离线" };
  if (!packet) return { status:"采样失败" };
  if (node.local) return packet.local ? { data:metrics(packet.local) } : { status:"中心采样失败" };
  if (!packet.installed) return { status:"未接入采集器" };
  const r = packet.remote, item = r?.records?.[node.id];
  if (r?.error) return {status:"采集器连接失败"};
  const age = packet.now - r?.at;
  if (!isNum(age) || age < 0 || age > 20) return {status:"未收到新样本"};
  if (!item) return {status:"未配置此节点"};
  if (item.connected !== node.connected_at) return {status:"等待重连采样"};
  if (!item.sample) return {status:item.error === "timeout" ? "采样超时" : "采样失败"};
  return {data:metrics(item.sample), age};
}

export function updateRows(previous, nodes, packet) {
  return nodes.map(n => {
    const {id, name, os, arch, local, online = true, connected_at} = n;
    const old = previous.find(x => x.id === id && x.connected_at === connected_at);
    const {data, status, age} = current({...n,online}, packet);
    const history = online ? [...(old?.history || []), data].slice(-36) : [];
    return {id, name:local ? "Hub 中心" : name, os, arch, local, online, connected_at, data, status, history, age};
  });
}

// One external store per activation. Both sidebars and all open pages share it.
export function monitoring(ca, doc = document) {
  const listeners = new Set();
  let state = {rows:[], selected:"", period:10, busy:false, stamp:"", error:""};
  let timer, active, disposed = false;
  const publish = patch => {
    state = {...state, ...patch};
    listeners.forEach(notify => notify());
  };
  function schedule() {
    clearTimeout(timer);
    if (!disposed && listeners.size && !doc.hidden && state.period && !active)
      timer = setTimeout(read, state.period * 1000);
  }
  async function read() {
    if (disposed || !listeners.size || active || doc.hidden) return;
    clearTimeout(timer);
    const task = {};
    active = task;
    publish({busy:true});
    try {
      const {nodes} = await ca.hub.request("GET","/v1/nodes");
      if (task !== active || doc.hidden) return;
      let packet;
      try {
        task.call = ca.tools.call("sample",{});
        packet = await task.call;
      } catch { /* Online status is available even when a probe fails. */ }
      if (task !== active) return;
      publish({
        rows:updateRows(state.rows,nodes,packet),
        error:packet ? "" : "无法读取硬件，请检查工具权限和 Hub 的 Python 3 环境。",
        stamp:new Date().toLocaleTimeString("zh-CN",{hour12:false}),
      });
    } catch {
      if (task === active) publish({rows:[],error:"无法连接中心，请检查连接后刷新。",stamp:""});
    } finally {
      if (task === active) {
        active = undefined;
        publish({busy:false});
        schedule();
      }
    }
  }
  function visibility() {
    if (doc.hidden) clearTimeout(timer);
    else if (state.period) read();
  }
  function stop() {
    clearTimeout(timer);
    doc.removeEventListener("visibilitychange",visibility);
    const task = active;
    active = undefined;
    task?.call?.cancel?.();
    state = {...state, busy:false, rows:[], stamp:"", error:""};
  }
  function subscribe(notify) {
    if (disposed) return () => {};
    listeners.add(notify);
    if (listeners.size === 1) {
      doc.addEventListener("visibilitychange",visibility);
      read();
    }
    return () => {
      listeners.delete(notify);
      if (!listeners.size) stop();
    };
  }
  return {
    subscribe, snapshot:()=>state, read,
    select:id=>publish({selected:id}),
    period(seconds) {
      publish({period:seconds});
      if (seconds) read();
      schedule();
    },
    dispose() { disposed = true; listeners.clear(); stop(); },
  };
}

export function activate(ca) {
  ca.styles.add("./monitor.css");
  const {createElement:h, useSyncExternalStore} = ca;
  const monitor = monitoring(ca);
  const useMonitor = () => useSyncExternalStore(monitor.subscribe,monitor.snapshot);
  const fields = [["cpu","CPU"],["mem","内存"],["gpu","GPU"],["vram","显存"],["disk","磁盘"]];
  const colors = {cpu:"#3485ef",mem:"#9662dd",gpu:"#08a58b",vram:"#d28d29",disk:"#688195"};
  function meter(key,value) {
    return h("span",{className:"nm-meter",key,style:{"--nm-ink": colors[key]}},
      h("small",null,fields.find(f=>f[0]===key)[1]),
      h("b",null,percent(value)),
      h("i",null,h("i",{style:{width:isNum(value)?value+"%":"0%"}})));
  }
  function chart(row,key,title,subtitle) {
    const pts = row.history.map((p,i) => isNum(p?.[key]) ? [300-(row.history.length-1-i)*8.45,59-p[key]*.56] : null);
    const d = pts.map((p,i) => p ? (pts[i-1]?"L":"M")+p.join(",") : "").join(" ");
    return h("article",{key,style:{"--nm-ink":colors[key]}},
      h("div",{className:"nm-line"},h("strong",null,title),h("b",null,percent(row.data[key]))),
      h("svg",{viewBox:"0 0 304 62",preserveAspectRatio:"none","aria-hidden":true},
        h("path",{d:"M0 3H304M0 31H304M0 59H304",stroke:"var(--border)"}),
        h("path",{d,fill:"none",stroke:"currentColor",strokeWidth:2,vectorEffect:"non-scaling-stroke"}),
        pts.map((p,i)=>p && h("circle",{key:i,cx:p[0],cy:p[1],r:1.8,fill:"currentColor"}))),
      h("small",null,subtitle));
  }
  function strip(d) {
    const watts = d.adapter?.watts;
    const labels = [
      ["内存", isNum(d.mem) && d.memory.text],
      ["显存", isNum(d.vram) && d.adapter.vram.text],
      ["磁盘", d.storage.free],
      ["网络", (isNum(d.rx)||isNum(d.tx)) && "↓ "+rate(d.rx)+"  ↑ "+rate(d.tx)],
      ["GPU", isNum(watts) && watts.toFixed(1)+" W"],
    ];
    return h("span",{className:"nm-strip"},labels.map(([k,v])=>v &&
      h("span",{key:k},h("small",null,k),v)));
  }
  function facts(values) {
    const items=values.filter(([,v])=>v!==false && v!=null);
    return items.length>0 && h("dl",{className:"nm-facts"},items.map(([k,v])=>
      h("div",{key:k},h("dt",null,k),h("dd",null,v))));
  }
  function details(row) {
    const s = row.data;
    if (!s) return h("p",{className:"nm-note"},({
      "离线":"节点离线，重新连接后恢复采样。",
      "未接入采集器":"请在 Hub 主机配置独立采集器。插件自身不具备远程执行权限。",
      "未配置此节点":"此节点尚未加入采集器的允许列表，或刚刚上线。",
    })[row.status] || row.status + "，请刷新或检查采集器。");
    const gpu = s.adapter;
    return h(ca.Fragment,null,
      h("div",{className:"nm-caption"},s.model, s.cores ? " · "+s.cores+" 逻辑核" : "",
        isNum(s.uptime) && " · 已开机 "+duration(s.uptime),
        isNum(s.processes) && " · "+s.processes+" 进程",isNum(s.threads) && " · "+s.threads+" 线程"),
      s.perCore.some(isNum) && h("div",{className:"nm-corebox"},
        h("div",{className:"nm-line"},h("strong",null,"逻辑处理器"),h("small",null,"每格为一个逻辑核的实时负载")),
        h("div",{className:"nm-cores"},s.perCore.map((v,i)=>h("span",{key:i,
          style:{"--busy":(v??0)+"%"},title:"CPU "+i+" · "+percent(v)},
          h("small",null,"#"+i),h("b",null,percent(v)))))),
      h("div",{className:"nm-charts"},
        chart(row,"cpu","CPU",isNum(s.cpuTemp) ? "温度 "+degrees(s.cpuTemp) : "CPU 温度未提供"),
        chart(row,"mem","内存",s.memory.text + (row.os==="macos"?" · 估算":"")),
        chart(row,"gpu","GPU",gpu ? gpu.name + (gpu.engine?" · 最忙引擎":"") : "未检测到可读 GPU"),
        chart(row,"vram","显存",gpu?.vram.text==="未提供" && row.arch==="aarch64" && row.os==="macos"
          ? "与系统共享内存" : gpu?.vram.text || "未提供")),
      facts([["网络下载",isNum(s.rx)&&rate(s.rx)],["网络上传",isNum(s.tx)&&rate(s.tx)],
        ["磁盘读取",isNum(s.readRate)&&rate(s.readRate)],["磁盘写入",isNum(s.writeRate)&&rate(s.writeRate)]]),
      h("div",{className:"nm-spec"},h("b",null,"内存"),s.memory.free,
        isNum(s.commit.percent) && h("span",null,"已提交 "+s.commit.text),
        isNum(s.swap.percent) && h("span",null,"交换空间 "+s.swap.text)),
      [ {name:"系统盘 "+s.device,...s.storage}, ...s.volumes ].map(v=>
        h("div",{className:"nm-spec",key:v.name},h("b",null,v.name),v.text,h("span",null,v.free))),
      s.gpus.map((g,i)=>h("div",{key:i},
        h("div",{className:"nm-spec"},h("b",null,g.name),
          h("span",null,"负载 "+percent(g.gpu)),h("span",null,"温度 "+degrees(g.temp)),h("span",null,"显存 "+g.vram.text)),
        facts([["功耗 / 上限",isNum(g.watts)&&g.watts.toFixed(1)+(isNum(g.powerLimit)?" / "+g.powerLimit:"")+" W"],
          ["核心频率",isNum(g.clock)&&g.clock+" MHz"],["显存频率",isNum(g.memoryClock)&&g.memoryClock+" MHz"],
          ["风扇转速比",isNum(g.fan)&&percent(g.fan)],
          ["视频编码",isNum(g.encode)&&percent(g.encode)],["视频解码",isNum(g.decode)&&percent(g.decode)]]))),
      h("small",{className:"nm-foot"},"最近 36 次采样 · 仅保留在当前页面",
        s.gpus.length>1 && " · 曲线显示负载最高的 GPU",
        !isNum(s.cpuTemp) && (row.os==="windows"
          ? " · CPU 温度需要 LibreHardwareMonitor 或 OpenHardwareMonitor 提供传感器读数。"
          : " · 系统未提供可读的 CPU 温度。")));
  }
  function Mini() {
    const {rows,error,stamp}=useMonitor();
    const online=rows.filter(r=>r.online);
    const r=online.find(r=>!r.local&&r.data) || online.find(r=>r.data);
    return h("a",{href:"#/ext/node-monitor/overview",title:error||r?.name||"节点监控"},
      stamp?online.length+"/"+rows.length+" 在线":error?"节点采样失败":"节点采样中",
      r&&" · CPU "+percent(r.data.cpu)+" · 内存 "+percent(r.data.mem));
  }
  function Summary({standard=false}) {
    const {rows,stamp,busy,error,period} = useMonitor();
    const href = "#/ext/node-monitor/overview";
    return h("div",{className:"nm-mini"},
      h("div",{className:"nm-mini-bar"},
        h("small",null,rows.filter(r=>r.online).length+"/"+rows.length+" 在线"),
        h("small",null,period ? stamp || "等待采样" : "已暂停"),
        h("button",{type:"button",disabled:busy,onClick:monitor.read,"aria-label":"刷新节点监控"},busy?"采样中":"刷新")),
      error && h("small",{role:"alert"},error),
      rows.map(r=>{
        const d = r.data;
        return h("a",{key:r.id,href,onClick:()=>monitor.select(r.id),title:r.name+" · "+(d
          ? "CPU "+percent(d.cpu)+" "+degrees(d.cpuTemp)+" · 内存 "+d.memory.text+
            " · GPU "+percent(d.gpu)+" "+degrees(d.gpuTemp)+" · 磁盘 "+d.storage.text : r.status)},
          h("div",{className:"nm-mini-name"},
            h("i",{className:"nm-light "+(r.online?"on":"")}),
            h("span",null,r.name),
            h("small",null,r.status || (isNum(d.gpuTemp) ? "GPU "+degrees(d.gpuTemp)
              : isNum(d.cpuTemp) ? "CPU "+degrees(d.cpuTemp) : r.os))),
          d && h("span",{className:"nm-mini-grid"+(standard?" nm-expanded":"")},
            (standard?fields.map(([k])=>k):["cpu","mem","gpu"]).map(k=>meter(k,d[k]))),
          standard && d && strip(d));
      }),
      h("a",{className:"nm-open",href},"查看节点详情 ↗"));
  }
  function Panel() {
    const {rows,selected,period,busy,error,stamp} = useMonitor();
    const row = rows.find(r=>r.id===selected) || rows.find(r=>r.online&&!r.local) || rows[0];
    return h("div",{className:"nm-root"},
      h("div",{className:"nm-bar"},
        h("strong",null,rows.filter(r=>r.online).length+" / "+rows.length+" 在线"),
        h("small",{"aria-live":"polite"},busy?"采样中…":stamp ? "更新于 "+stamp:""),
        h("select",{"aria-label":"采样间隔",value:period,onChange:e=>{
          monitor.period(Number(e.target.value));
        }},[5,10,30,0].map(t=>h("option",{value:t,key:t},t?t+" 秒":"暂停"))),
        h("button",{className:"ghost small",disabled:busy,onClick:monitor.read},"刷新")),
      error && h("p",{role:"alert",className:"nm-note"},error),
      !rows.length && !error && !busy && h("p",null,"暂无节点"),
      rows.map(r=>h("button",{key:r.id,className:"nm-node","aria-pressed":r.id===row?.id,onClick:()=>monitor.select(r.id)},
        h("span",{className:"nm-name"},
          h("strong",null,h("i",{className:"nm-light "+(r.online?"on":"")}),r.name),
          h("small",null,({windows:"Windows",linux:"Linux",macos:"macOS"})[r.os]||r.os," · ",r.arch)),
        r.data ? h("span",{className:"nm-values"},fields.map(([key])=>meter(key,r.data[key])),
          h("span",{className:"nm-temps"},h("small",null,"CPU ",degrees(r.data.cpuTemp)),h("small",null,"GPU ",degrees(r.data.gpuTemp))))
          : h("span",{className:"nm-status"},r.status),
        r.data && strip(r.data))),
      row && h("div",{className:"nm-detail"},
        h("div",{className:"nm-line"},h("strong",null,row.name),
          h("small",null,row.online?"在线":"离线",row.online && row.connected_at ? " · 连接于 "+new Date(row.connected_at).toLocaleString("zh-CN"):"")),
        details(row)));
  }
  if (ca.widgets?.register) {
    ca.widgets.register({id:"overview",title:"节点监控",defaultLocation:"left",views:{
      mini:()=>h(Mini),compact:()=>h(Summary),standard:()=>h(Summary,{standard:true}),full:()=>h(Panel)
    }});
  } else {
    ca.pages.register({id:"overview",label:"节点监控",render:()=>h(Panel),sidebar:()=>h(Summary)});
  }
  ca.tabs?.register({id:"monitor",label:"节点监控",render:()=>h("div",{className:"nm-tab"},h(Summary))});
  return monitor.dispose;
}
