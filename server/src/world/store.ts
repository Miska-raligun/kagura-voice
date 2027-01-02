import { StateStore } from "./state.ts";
export type { Fact, StateFamily } from "./state.ts";
import { EventBus, type Signal } from "./events.ts";
import { atomic, EventJournal } from "./journal.ts";
export type { Signal } from "./events.ts";

/** Compatibility facade and SQLite composition root. */
export class WorldStore extends StateStore {
  readonly events:EventBus;
  private journal:EventJournal;
  private sweepAt = 0;
  constructor(file:string,now=Date.now){
    super(file,now);
    this.journal=new EventJournal(this.db);
    this.events=new EventBus({clock:now,commit:(event,project,claim)=>this.journal.commit(event,project,claim)});
  }
  atomic<T>(fn:()=>T){ return atomic(this.db,fn); }
  subscribe(fn:(e:Signal)=>void){ return this.events.subscribe(fn); }
  project(kind:string,fn:(event:Signal,data:unknown)=>void){
    return this.events.project(kind,fn);
  }
  emit(kind:string,source:string,reason="",trace="",data?:unknown){
    return this.events.publish({kind,source,reason,trace},data);
  }
  recent() { return this.journal.recent(); }
  read<T>(k: string, fallback: T): T {
    const row = this.db.prepare("SELECT v FROM settings WHERE k=?").get(k);
    return row ? JSON.parse(String(row.v)) : fallback;
  }
  save(k: string, v: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(k,JSON.stringify(v));
  }
  sweep() {
    const now = this.now();
    this.expire((event,data,claim)=>this.events.publish(event,data,claim));
    if (now < this.sweepAt) return;
    this.sweepAt = now + 60000;
    const cutoff = now - 7 * 86400000;
    this.journal.prune(cutoff);
    this.pruneFacts(cutoff);
  }
}
