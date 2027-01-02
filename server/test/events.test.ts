import { it } from "vitest";
import assert from "node:assert/strict";
import { EventBus, type Signal } from "../src/world/events.ts";
import { StateStore } from "../src/world/state.ts";
import { World } from "../src/world/index.ts";

it("runs without storage, isolates payloads, filters and preserves causal FIFO",()=>{
  const bus=new EventBus();
  const seen:Signal[]=[];
  bus.project("root",()=>{ bus.publish({kind:"child",source:"b"}); });
  const off=bus.on("root",e=>{
    assert(Object.isFrozen(e));
    (e.payload as {n:number}).n=0;
  });
  bus.subscribe(e=>{seen.push(e);});
  const id=bus.publish({kind:"root",source:"a",payload:{n:42},version:2});
  off();
  assert.deepEqual(seen.map(e=>e.kind),["root","child"]);
  assert.deepEqual(seen[0].payload,{n:42});
  assert.equal(seen[0].version,2);
  assert.equal(seen[1].causationId,id);
  assert.equal(seen[1].correlationId,id);
});

it("bounds synchronous and asynchronous chains and isolates rejected handlers",async()=>{
  const errors:string[]=[];
  const bus=new EventBus({maxDepth:4,report:phase=>errors.push(phase)});
  let n=0;
  bus.on("a",()=>{n++;bus.publish({kind:"b",source:"x"});});
  bus.on("b",async()=>{n++;await Promise.resolve();bus.publish({kind:"a",source:"x"});});
  bus.subscribe(async()=>{throw Error("error");});
  bus.publish({kind:"a",source:"x"});
  await new Promise(r=>setImmediate(r));
  assert.equal(n,5);
  assert(errors.includes("limit"));
  assert.equal(errors.filter(e=>e==="subscriber").length,5);
});

it("rolls back partial state and derived events and skips consumers on projection failure",()=>{
  const w=new World(":memory:");
  const s=w.store;
  try{
    const seen:string[]=[];
    s.subscribe(e=>{seen.push(e.kind);});
    s.put("x",1,"a",null);
    s.project("sample",()=>{s.put("x",2,"a",null);s.emit("child","a");});
    const off=s.project("sample",()=>{throw Error("secret");});
    s.emit("sample","a","","","private input");
    assert.equal(s.get("x")?.value,1);
    assert.deepEqual(seen,[]);
    assert.equal(s.recent()[0].status,"failed");
    off();
    s.emit("sample","a","","","private input");
    assert.deepEqual(seen,["sample","child"]);
    assert.equal(s.get("x")?.value,2);
    const [child,parent]=s.recent();
    assert.equal(child.causationId,parent.id);
    assert(!JSON.stringify(s.recent()).includes("private input"));
  }finally{ s.db.close(); }
});

it("cancels pending delivery on revocation without charging and supports independent budgets",async()=>{
  const sent:string[]=[];
  let allowed=true;
  const w=new World(":memory:",[{
    behaviors:[{id:"route",label:"route",events:["request"],enabled:true,ttlMs:5000,
      budgetKey:({event})=>event.source,
      evaluate:({event})=>({target:event.source,channel:"channel"})}],
    channels:{channel:{ready:()=>true,accepts:()=>allowed,send:async i=>{sent.push(i.target);return true;}}}
  }]);
  try{
    w.attention.configure({mode:"active"});
    w.record("request","a");
    allowed=false;
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(sent,[]);
    assert.deepEqual(w.store.read("budget.a",[]),[]);
    allowed=true;
    w.record("request","a");
    w.record("request","b");
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(sent,["a","b"]);
    const routed=w.store.recent().find(e=>e.kind==="attention.routed");
    assert(routed?.causationId);
    assert.equal(routed.causationId,routed.trace);
  }finally{ w.store.db.close(); }
});

it("keeps private projection inputs out of subscribers and rejects async projection",()=>{
  const bus=new EventBus();
  assert.throws(()=>bus.project("raw",async()=>{}));
  const received:unknown[]=[];
  bus.project("raw",(_,d)=>{received.push(d);});
  bus.on("raw",e=>received.push(e.payload));
  bus.publish({kind:"raw",source:"test"},"hidden");
  assert.deepEqual(received,["hidden",undefined]);
});

it("uses the state repository without installing events, actions or application adapters",()=>{
  const s=new StateStore(":memory:");
  try{
    s.register({name:"index",ttlMs:null,validate:Number.isInteger});
    assert(s.publish("index","shard",0,"local"));
    assert.equal(s.fresh("index.shard"),0);
    assert.equal(s.db.prepare("SELECT name FROM sqlite_master WHERE name='signals'").get(),undefined);
  }finally{s.db.close();}
});

it("treats an explicit rejected write as a failed projection",()=>{
  const w=new World(":memory:",[{states:[{name:"count",ttlMs:null,validate:Number.isInteger}]}]);
  const s=w.store;
  try{
    s.project("input",(_,data)=>s.publish("count","a",data,"demo"));
    const seen:unknown[]=[];
    s.events.on("input",()=>seen.push(s.fresh("count.a")));
    s.emit("input","demo","","",3);
    s.emit("input","demo","","","wrong");
    assert.deepEqual(seen,[3]);
    assert.equal(s.recent()[0].status,"failed");
  }finally{s.db.close();}
});
