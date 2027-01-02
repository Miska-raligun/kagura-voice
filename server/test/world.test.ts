import { it } from "vitest";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { World } from "../src/integrations/world.ts";
import { WakeQueue } from "../src/world/wakes.ts";


function fixture(){
  let now=new Date(2027,0,2,12).getTime(),busy=false;
  const spoken:string[]=[];
  const w=new World(":memory:",{busy:()=>busy,ready:()=>true,speak:async(id,t)=>{spoken.push(id+t);return true;}},()=>now);
  const beat=(ppm=1300,bat=65,trusted=true)=>w.heartbeat("desk",{bat,charge:{v:1,usb:0}},
    ppm?{co2_ppm:ppm}:undefined,trusted,null);
  return {w,s:w.store,spoken,beat,tick:(seconds=60)=>{now+=seconds*1000;},busy:(v:boolean)=>{busy=v;}};
}

it("orders facts, expires independently and rejects stale writes",()=>{
  const {s,w,tick,beat}=fixture();
  beat();
  assert.equal(s.put("device.desk",{},"late",500,1,s.now()-1),false);
  tick(151); assert(s.get("environment.desk")?.stale);
  assert(!s.get("device.desk")?.stale);
  tick(50);w.sweep();w.sweep();
  assert.equal(s.recent().filter(e=>e.kind==="device.stale").length,1);
  beat(0); assert.equal(s.get("environment.desk"),undefined);
  assert(!s.get("device.desk")?.stale);
  assert.throws(()=>w.attention.configure({mode:"invalid"}));
});

it("observes by default, waits for fresh trusted data and refuses to interrupt",async()=>{
  const {w,s,spoken,beat,tick,busy}=fixture();
  w.presence("home","desk","ble");
  for(let i=0;i<7;i++){beat();tick();}
  await Promise.resolve();assert.equal(spoken.length,0);
  assert(s.recent().some(e=>String(e.reason).includes("仅观察")));
  w.attention.configure({mode:"active",minutes:1});
  beat();tick(160);beat();tick();busy(true);beat();
  await Promise.resolve();assert.equal(spoken.length,0);
  busy(false);s.put("guitar.thr30ii",{connected:true},"thr30ii",120000);
  beat();await Promise.resolve();assert.equal(spoken.length,0);
  tick(121);beat();await Promise.resolve();assert.equal(spoken.length,1);
  tick();beat();tick();beat(0,10);tick();beat(0,10);
  await Promise.resolve();assert.equal(spoken.length,1);
  assert(s.recent().some(e=>String(e.reason).includes("冷却")));
});

it("respects quiet time, absence, missing sensors and hourly limit",async()=>{
  const {w,spoken,beat,tick}=fixture();
  w.attention.configure({mode:"active",minutes:1,quietStart:11,quietEnd:13});
  w.presence("home","desk","ble");beat();tick();beat();
  await Promise.resolve();assert.equal(spoken.length,0);
  w.attention.configure({mode:"active",minutes:1,cooldown:1,hourly:1});
  w.presence("away","desk","ble");beat();tick();beat();await Promise.resolve();assert.equal(spoken.length,0);
  w.presence("home","desk","ble");beat(0);tick();beat(1300,99,false);
  tick();beat(0,15);tick();beat(0,15);await Promise.resolve();
  assert.equal(spoken.length,1);assert.match(spoken[0],/电量/);
  tick();beat();tick();beat();await Promise.resolve();assert.equal(spoken.length,1);
});

it("keeps both THR events, deduplicates ids and serializes per server",async()=>{
  const {s,tick}=fixture(); const calls:string[]=[];
  let release!:()=>void;
  const wait=new Promise<void>(resolve=>{release=resolve;});
  const q=new WakeQueue(s,async(server,text,id)=>{
    calls.push(String(id));if(id==="1") await wait;
    return {reason:"ok",reply:"ok"};
  },()=>"main",120000);
  q.enqueue("thr30ii","main","THR 蓝牙连接成功，开始练习。","1");
  const pending=q.drain();
  q.enqueue("thr30ii","main","THR 蓝牙已断开，练习结束。","2");
  q.enqueue("thr30ii","main","THR 蓝牙连接成功，开始练习。","1");
  assert.equal(s.get("guitar.thr30ii")?.value.connected,false);
  q.enqueue("other","main","hello","3");await q.drain();
  assert.deepEqual(calls,["1","3"]); release();await pending;
  tick(119);await q.drain();assert.equal(q.pending().length,1);
  tick(1);await q.drain();assert.deepEqual(calls,["1","3","2"]);
  assert.equal(q.pending().length,0);
  assert(!JSON.stringify(s.recent()).includes("THR 蓝牙"));
});

it("restores queued events but never replays an interrupted run",async()=>{
  const dir=mkdtempSync(path.join(tmpdir(),"kagura-queue-"));
  const calls:string[]=[];
  const open=()=>new World(path.join(dir,"test.db"),{ready:()=>true,busy:()=>false,speak:async()=>true});
  const queue=(w:World)=>new WakeQueue(w.store,async(_,text)=>{calls.push(text);return {reply:"",reason:"silent"};},()=>"a",0);
  const a=open(), q=queue(a);
  const id=q.enqueue("service","a","old","one")!;
  q.enqueue("service","a","new","two");
  a.store.db.prepare("UPDATE wakes SET status='running' WHERE id=?").run(id);
  a.store.db.close();
  const b=open(), r=queue(b);
  try {
    await r.drain();assert.deepEqual(calls,["new"]);
    assert.equal(r.enqueue("service","a","repeat","two"),undefined);
    assert(b.store.recent().some(e=>e.kind==="wake.interrupted"));
  } finally {b.store.db.close();rmSync(dir,{recursive:true,force:true});}
});

it("bounds pending work and cancels changed or expired destinations",async()=>{
  const {s,tick}=fixture();
  const q=new WakeQueue(s,async()=>{throw new Error("unexpected");},()=>"b",0);
  for(let i=0;i<9;i++)q.enqueue("x","a","hello",String(i));
  assert.equal(q.pending().length,8);await q.drain();tick(901);await q.drain();
  assert(s.recent().some(e=>e.kind==="wake.cancelled"));
  assert(s.recent().some(e=>e.kind==="wake.expired"));
});

it("waits for MCP reconnection without losing the queue or executing early", async()=>{
  const {s}=fixture(); let online=false,n=0;
  const q=new WakeQueue(s,async()=>{n++;return {reason:"ok",reply:""};},()=>online?"main":null,120000);
  q.enqueue("provider","main","event");
  q.enqueue("provider","main","event");
  await q.drain();assert.equal(n,0);assert.equal(q.pending().length,1);
  online=true;await q.drain();assert.equal(n,1);
});

it("resets continuity on lost trust and waits through quiet hours across midnight",async()=>{
  const {w,spoken,beat,tick,s}=fixture();
  w.attention.configure({mode:"active",requireHome:false,minutes:1});
  beat();tick(30);beat(1300,50,false);tick(30);beat();
  await Promise.resolve();assert.equal(spoken.length,0);
  tick(12*3600);beat();tick();beat();
  assert(s.recent().some(e=>String(e.reason).includes("静音时段")));
  await Promise.resolve();assert.equal(spoken.length,0);
});

it("can register a humidity reminder using only a behavior definition",async()=>{
  const messages:string[]=[];
  const w=new World(":memory:",{busy:()=>false,ready:()=>true,speak:async(_,t)=>{messages.push(t);return true;}},Date.now,[{
    behaviors:[{id:"dry",label:"湿度偏低",events:["device.sample"],ttlMs:150000,enabled:false,
      fields:[{key:"dryLimit",label:"湿度阈值",initial:30,min:1,max:90}],
      evaluate({read,event,options}){
        const rh=read("environment."+event.source)?.humidity_pct;
        return rh<Number(options.dryLimit)?{target:event.source,channel:"voice",text:"湿度偏低"}:null;
      }
    }]
  }]);
  w.attention.configure({mode:"active",requireHome:false,quietStart:0,quietEnd:0,dry:true});
  w.heartbeat("test",{bat:90},{humidity_pct:20},true,null);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(messages,["湿度偏低"]);
  w.store.db.close();
});
