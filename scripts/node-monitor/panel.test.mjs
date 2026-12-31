import test from "node:test";
import assert from "node:assert/strict";
import { activate, metrics, current, updateRows, monitoring, rate } from "../../extensions/node-monitor/gui/index.js";

test("one widget on current desktops and one sidebar page on older desktops",t=>{
  const pages=[],widgets=[],tabs=[];
  const ca={pages:{register:p=>pages.push(p)}, tabs:{register:p=>tabs.push(p)},styles:{add(){}}};
  const previous=globalThis.document;
  globalThis.document=new EventTarget();
  t.after(()=>{if(previous===undefined)delete globalThis.document;else globalThis.document=previous});
  const stop=activate({...ca,widgets:{register:w=>widgets.push(w)}});
  assert.equal(widgets.length,1);
  assert.equal(pages.length,0);
  assert.deepEqual(Object.keys(widgets[0].views),["mini","compact","standard","full"]);
  assert.equal(widgets[0].defaultLocation,"left");
  stop();
  const stopOld=activate(ca);
  assert.equal(pages.length,1);
  assert.equal(pages[0].id,widgets[0].id);
  assert.equal(typeof pages[0].sidebar,"function");
  assert.equal(tabs.length,2);
  stopOld();
});

const pc={id:"pc",name:"Workstation",os:"windows",online:true,connected_at:"a"};
const reading={cpu:0,temp:null,total:1000,used:800,gpus:[{load:13},{load:42,temp:43,used:0,total:4000}]};
const packet={installed:true,now:100,local:reading,remote:{at:99,records:{pc:{connected:"a",sample:reading}}}};
test("detailed readings retain valid zeros, isolate bad values and avoid duplicating the boot volume",()=>{
  const data=metrics({perCore:[0,1.5,120,null],readRate:0,writeRate:-1,uptime:61,
    disk:"C:",volumes:[{name:"C:"},{name:"D:",total:200,used:100}],
    gpus:[{fan:0,watts:42.5,clock:-1,encode:120,decode:0}]});
  assert.deepEqual(data.perCore,[0,1.5,null,null]);
  assert.deepEqual(data.volumes.map(v=>[v.name,v.percent]),[["D:",50]]);
  assert.equal(data.adapter.fan,0);
  assert.equal(data.adapter.watts,42.5);
  assert.equal(data.adapter.decode,0);
  assert.equal(data.adapter.clock,null);
  assert.equal(data.adapter.encode,null);
  assert.equal(rate(data.readRate),"0 B/s");
  assert.equal(rate(data.writeRate),"—");
  assert.equal(rate(2**20),"1.0 MiB/s");
  assert.equal(rate(undefined),"—");
});
test("both sidebars and detail share one query, one selection and one visibility listener",async t=>{
  const doc=Object.assign(new EventTarget(),{hidden:false});
  let calls=0;
  const source=monitoring({
    hub:{request:async()=>({nodes:[pc]})},
    tools:{call:async()=>{ calls++; return packet; }},
  },doc);
  t.after(source.dispose);
  const releases=[0,1,2].map(()=>source.subscribe(()=>{}));
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,1);
  source.select(pc.id);
  assert.equal(source.snapshot().selected,pc.id);
  assert.equal(source.snapshot().rows[0].data.gpu,42);
  releases[0]();
  releases[1]();
  await source.read();
  assert.equal(calls,2);
  doc.hidden=true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await source.read();
  assert.equal(calls,2);
  doc.hidden=false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await new Promise(r=>setImmediate(r));
  assert.equal(calls,3);
  releases[2]();
  doc.dispatchEvent(new Event("visibilitychange"));
  await source.read();
  assert.equal(calls,3);
  assert.equal(source.snapshot().rows.length,0);
});
test("closing during a sample cancels it and ignores delayed results",async()=>{
  let finish,cancels=0;
  const call=Object.assign(new Promise(r=>{finish=r}),{cancel:()=>cancels++});
  const source=monitoring({hub:{request:async()=>({nodes:[pc]})},tools:{call:()=>call}},new EventTarget());
  const close=source.subscribe(()=>{});
  await new Promise(r=>setImmediate(r));
  close();
  finish(packet);
  await new Promise(r=>setImmediate(r));
  assert.equal(cancels,1);
  assert.equal(source.snapshot().rows.length,0);
  source.dispose();
});
test("missing sensors stay unknown, zero use stays zero and busiest adapter wins",()=>{
  const s=metrics(reading);
  assert.equal(s.cpu,0);
  assert.equal(s.cpuTemp,null);
  assert.equal(s.mem,80);
  assert.equal(s.gpu,42);
  assert.equal(s.gpuTemp,43);
  assert.equal(s.vram,0);
  assert.equal(metrics({temp:-1,cpu:101}).cpu,null);
  assert.equal(metrics({used:-1,total:1}).mem,null);
});
test("old, missing and disconnected samples are never shown as current",()=>{
  assert.equal(current(pc,packet).data.gpu,42);
  assert.equal(current({...pc,online:false},packet).status,"离线");
  assert.equal(current(pc,{...packet,now:150}).data,undefined);
  assert.equal(current({...pc,connected_at:"b"},packet).data,undefined);
  assert.equal(current(pc,{installed:false}).status,"未接入采集器");
  assert.equal(current({...pc,local:true},{...packet,installed:false}).data.cpu,0);
});
test("history is bounded, sample gaps interrupt curves and offline clears them",()=>{
  let rows=[];
  for(let i=0;i<70;i++) rows=updateRows(rows,[pc],packet);
  assert.equal(rows[0].history.length,36);
  assert.equal(updateRows(rows,[pc],null)[0].history.at(-1),undefined);
  assert.equal(updateRows(rows,[{...pc,connected_at:"b"}],packet)[0].history.length,1);
  assert.deepEqual(updateRows(rows,[{...pc,online:false}],packet)[0].history,[]);
  assert.deepEqual(updateRows(rows,[],packet),[]);
});
