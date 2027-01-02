import { it } from "vitest";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Continuity } from "../src/agent/continuity.ts";
import { Capabilities } from "../src/world/capabilities.ts";
import { EventBus } from "../src/world/events.ts";

const input={session:"a",trace:"root",purpose:"chat",trusted:true,question:"check"};
it("recovers confirmed receipts, flags unknown actions and fences late callbacks",()=>{
  const db=new DatabaseSync(":memory:");
  try{
    const a=new Continuity(db,"one"),id=a.start(input);
    a.before(id,"first","inspect");
    a.result(id,"first",true,"observed");
    a.before(id,"second","change");
    assert.throws(()=>a.before(id,"second","change"));
    const b=new Continuity(db,"two");
    assert.equal(b.list("a")[0].status,"needs_review");
    a.result(id,"second",true,"late");
    a.finish(id,"completed");
    assert.match(b.recovery("a",id),/observed/);
    assert(!b.recovery("a",id).includes("late"));
    assert.throws(()=>b.recovery("b",id));
    assert.throws(()=>b.remember("a","experience","unverified",id));
    const next=b.start({...input,from:id});
    assert.throws(()=>b.recovery("a",id));
    b.finish(next,"completed");
    assert.equal(b.list("a")[0].resumedFrom,id);
  }finally{db.close();}
});
it("isolates reviewed experience, goals, tool evidence, and budgets",()=>{
  const db=new DatabaseSync(":memory:");
  try{
    const c=new Continuity(db);
    const id=c.start(input);
    c.before(id,"call","inspect");
    c.result(id,"call",true,"ok");
    c.finish(id,"completed");
    const memo=c.remember("a","experience","verified",id);
    c.remember("a","goal","review");
    assert.match(c.note("a"),/verified/);
    assert.equal(c.note("b"),"");
    assert(!c.enable("b",memo,false));
    c.enable("a",memo,false);
    assert(!c.note("a").includes("verified"));
    c.enable("a",memo,true);
    assert.match(c.note("a"),/verified/);
    c.configure("p/m",{reply:600,thinking:4000,actions:3});
    assert.equal(c.profile("p/m").actions,3);
    assert.throws(()=>c.configure("p/m",{reply:-1}));
    assert.deepEqual(c.profile("other"),{});
    c.clear("a");
    assert.equal(c.note("a"),"");
    assert.equal(c.list("a").length,0);
    assert.equal(db.prepare("SELECT * FROM execution_actions").get(),undefined);
    const guest=c.start({...input,trusted:false,question:"secret"});
    c.finish(guest,"failed");
    assert.throws(()=>c.recovery("a",guest));
    assert.equal(db.prepare("SELECT question FROM execution_runs").get()?.question,"");
  }finally{db.close();}
});
it("registers arbitrary providers and routes only declared events",()=>{
  const bus=new EventBus(),c=new Capabilities<()=>number>();
  const p={id:"example",actions:()=>4,events:["ready"],snapshot:()=>[{id:"one",status:"idle"}]};
  assert.equal(c.register(p)(),4);
  assert.throws(()=>c.register(p));
  const seen:string[]=[];
  const off=c.subscribe(bus,p.id,e=>seen.push(e.kind));
  bus.publish({kind:"other",source:"x"});
  bus.publish({kind:"ready",source:"x"});
  off();bus.publish({kind:"ready",source:"x"});
  assert.deepEqual(seen,["ready"]);
  assert.equal(c.describe()[0].instances[0].status,"idle");
});
it("reuses receipts only on the same continuation chain with the same normalized arguments",()=>{
  const db=new DatabaseSync(":memory:");
  try{
    const c=new Continuity(db),first=c.start(input);
    c.before(first,"x","apply",{a:1,b:2});
    c.result(first,"x",true,"saved");
    c.finish(first,"interrupted");
    const second=c.start({...input,from:first});
    assert.equal(c.prior("a",second,"apply",{b:2,a:1})?.evidence,"saved");
    assert.equal(c.prior("a",second,"apply",{b:3,a:1}),undefined);
    assert.equal(c.prior("b",second,"apply",{a:1,b:2}),undefined);
    assert.equal(c.prior("a",c.start(input),"apply",{a:1,b:2}),undefined);
  }finally{db.close();}
});
