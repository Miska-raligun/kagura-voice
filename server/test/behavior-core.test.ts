import { it } from "vitest";
import assert from "node:assert/strict";
import { World } from "../src/world/index.ts";
import type { Extensions, Behavior } from "../src/world/behavior.ts";

it("empty engine has no application rules or hidden delivery",()=>{
  const w=new World(":memory:");
  try{
    assert.deepEqual(Object.keys(w.snapshot().rules).sort(),["cooldown","hourly","mode"]);
    w.record("unknown","demo");
    assert.equal(w.store.all().length,0);
    assert.equal(w.store.recent().length,1);
  } finally { w.store.db.close(); }
});

it("a standalone module projects input and delivers a non-text result without device or model",async()=>{
  const sent:unknown[]=[];
  const module:Extensions={
    connect(s){
      s.project("import.finished",(e,data)=>{
        if(typeof data==="number") s.put("count."+e.source,data,e.source,60000);
      });
    },
    labels:{"import.finished":"导入完成"},
    describe:(key,value)=>key.startsWith("count.")?value+" 张":undefined,
    behaviors:[{
      id:"summary",label:"批量导入",events:["import.finished"],ttlMs:60000,
      enabled:false,fields:[{key:"limit",initial:10,label:"起始数量",min:1,max:500}],
      scope:({event})=>event.trace,
      evaluate({event,read,options}){
        const count=read("count."+event.source);
        return count>=Number(options.limit)?{target:event.source,channel:"badge",payload:{count}}:null;
      }
    }],
    channels:{badge:{ready:()=>true,send:async i=>{sent.push(i.payload);return true;}}}
  };
  const w=new World(":memory:",[module]);
  try{
    const snap=w.snapshot();
    assert(snap.fields.some(f=>f.key==="limit" && f.initial===10));
    assert.equal(snap.labels["import.finished"],"导入完成");
    assert.throws(()=>w.attention.configure({mode:"active",limit:999}));
    w.attention.configure({mode:"active",summary:true,limit:3});
    w.store.emit("import.finished","gallery","","batch01",2);
    w.store.emit("import.finished","gallery","","batch02",4);
    await Promise.resolve();
    assert.deepEqual(sent,[{count:4}]);
    assert.equal(w.snapshot().states.find(f=>f.key==="count.gallery")?.summary,"4 张");
    assert.equal(w.store.recent().some(e=>"payload" in e),false);
  } finally { await new Promise(resolve=>setImmediate(resolve)); w.store.db.close(); }
});

it("priority, guard, failure isolation and configuration are independent of trigger names",async()=>{
  const sent:string[]=[];
  let busy=true;
  const build=(id:string,priority:number):Behavior=>({
    id,label:id,priority,enabled:true,ttlMs:30000,events:["custom"],
    evaluate:()=>({channel:"demo",target:"test",text:id})
  });
  const w=new World(":memory:",[{
    behaviors:[build("normal",1),{...build("broken",9),evaluate(){throw new Error();}},build("urgent",2)],
    guards:[{block:()=>busy?"busy":undefined}],
    channels:{demo:{ready:()=>true,send:async i=>{sent.push(i.text!);return true;}}}
  }]);
  w.attention.configure({mode:"active"});
  w.record("custom","source");await Promise.resolve();
  assert.deepEqual(sent,[]);
  busy=false;w.record("custom","source");
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(sent,["urgent"]);
  assert(w.store.get("episode.urgent.source")?.value.sent);
  w.attention.configure({mode:"active",normal:false});
  assert(w.store.get("episode.urgent.source")?.value.sent);
  assert(!w.store.get("episode.normal.source"));
  w.store.db.close();
});

it("rejects duplicate controls and channels",()=>{
  const channel={ready:()=>true,send:async()=>true};
  assert.throws(()=>new World(":memory:",[{channels:{x:channel}},{channels:{x:channel}}]),/重复渠道/);
  assert.throws(()=>new World(":memory:",[{guards:[{fields:[{key:"mode",label:"duplicate",initial:true}],block:()=>undefined}]}]),/配置名重复/);
});
