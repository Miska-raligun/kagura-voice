import { randomUUID } from "node:crypto";
import type { WorldStore } from "../world/store.ts";

type Job = {id:string;server:string;agent:string;eid:string|null;prompt:string;at:number};
type Result = { reply: string; reason: string };
export type Worker = (server:string, prompt:string, eid:string|undefined, trace:string) => Promise<Result>;
const TTL = 15*60000;

/** One worker per MCP server. Persist before dispatch; never replay unknown side effects. */
export class WakeQueue {
  private store: WorldStore;
  private worker: Worker;
  private agent: (server:string) => string | null;
  private interval: number;
  private active = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(store:WorldStore, worker:Worker, agent:(server:string)=>string|null, interval:number) {
    this.store=store; this.worker=worker; this.agent=agent; this.interval=interval;
    const db=store.db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS wakes(id TEXT PRIMARY KEY,server TEXT,agent TEXT,eid TEXT,prompt TEXT,
        at INTEGER,status TEXT,started INTEGER, UNIQUE(server,agent,eid));
      CREATE INDEX IF NOT EXISTS wakes_pending ON wakes(status,at);
    `);
    for(const row of db.prepare("SELECT id,server FROM wakes WHERE status='running'").all())
      store.emit("wake.interrupted",String(row.server),"上次进程中断，未自动重跑工具",String(row.id));
    db.exec("UPDATE wakes SET status='interrupted',prompt='' WHERE status='running'");
  }
  start() {
    if(this.timer) return;
    this.timer=setInterval(()=>{ void this.drain().catch(e=>console.warn("[wake]",e)); },2000);
    this.timer.unref();
  }
  stop(){ clearInterval(this.timer); this.timer=undefined; }
  sweep(){
    this.store.db.prepare("DELETE FROM wakes WHERE at<? AND status NOT IN ('queued','running')").run(this.store.now()-7*86400000);
  }
  pending() {
    return this.store.db.prepare("SELECT id,server,agent,at,status FROM wakes WHERE status IN ('queued','running') ORDER BY at,rowid LIMIT 64").all();
  }
  enqueue(server:string, agent:string, prompt:string, eid?:string) {
    const s=this.store, db=s.db, id=randomUUID(), now=s.now();
    const duplicate = eid ? db.prepare("SELECT id FROM wakes WHERE server=? AND agent=? AND eid=?").get(server,agent,eid)
      : db.prepare("SELECT id FROM wakes WHERE server=? AND agent=? AND eid IS NULL AND prompt=? AND at>?").get(server,agent,prompt.slice(0,4000),now-this.interval);
    if(duplicate) {
      s.emit("wake.duplicate",server,"同一事件已接收",String(duplicate.id)); return;
    }
    const count=db.prepare("SELECT count(*) AS n FROM wakes WHERE server=? AND status='queued'").get(server)!;
    if(Number(count.n)>=8) { s.emit("wake.overflow",server,"待处理已达 8 条，本次未执行",id); return; }
    db.prepare("INSERT INTO wakes VALUES(?,?,?,?,?,?,'queued',NULL)").run(id,server,agent,eid||null,prompt.slice(0,4000),now);
    s.emit("wake.queued",server,"等待 "+agent+" 处理",id,prompt);
    return id;
  }
  async drain() {
    const db=this.store.db;
    const rows=db.prepare("SELECT * FROM wakes WHERE status='queued' ORDER BY at,rowid").all() as unknown as Job[];
    const seen=new Set<string>();
    await Promise.all(rows.map(async j=>{

      const now=this.store.now();
      const finish=(status:string, reason:string)=>{
        db.prepare("UPDATE wakes SET status=?,prompt='' WHERE id=?").run(status,j.id);
        this.store.emit("wake."+status,j.server,reason,j.id);
      };
      if(now-j.at>=TTL || now<j.at) return finish("expired","超过 15 分钟，取消过时唤醒");
      if(seen.has(j.server) || this.active.has(j.server)) return;
      seen.add(j.server);
      const current=this.agent(j.server);
      if(!current) return; // allow reconnection after startup
      if(current!==j.agent) return finish("cancelled","接收角色已变更");
      const last=db.prepare("SELECT max(started) AS t FROM wakes WHERE server=?").get(j.server)!;
      if(last.t!=null && now-Number(last.t)<this.interval) return;
      if(!db.prepare("UPDATE wakes SET status='running',started=? WHERE id=? AND status='queued'").run(now,j.id).changes) return;
      this.active.add(j.server);
      try {
        this.store.emit("wake.running",j.server,"开始处理",j.id);
        const result=await this.worker(j.server,j.prompt,j.eid??undefined,j.id);
        finish("done",result.reason);
      } catch { finish("error","运行失败，未自动重试"); }
      finally { this.active.delete(j.server); }
    }));
  }
}
