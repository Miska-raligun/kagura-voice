import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

/** A family owns an exact namespace and all its subjects, including dotted IDs. */
export interface StateFamily {
  name:string;
  ttlMs:number|null;
  validate?:(value:unknown)=>boolean;
  describe?:(value:any,subject:string)=>string;
  expired?:{kind:string; reason:string};
}
export interface Fact<T=any> {
  key: string; value: T; source: string; observed: number; received: number; expires: number|null;
  confidence: number; revision: number; stale: boolean;
}
export type Signal = { id: string; kind: string; source: string; at: number; reason: string; trace: string; factKey?:string };
export class WorldStore {
  db: DatabaseSync;
  private families=new Map<string,StateFamily>();
  private listeners = new Set<(e: Signal) => void>();
  private projectors = new Map<string,Array<(event:Signal,data:unknown)=>void>>();
  private sweepAt = 0;
  now: () => number;
  constructor(file: string, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=1500;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS facts(key TEXT PRIMARY KEY,value TEXT,source TEXT,observed INTEGER,
        received INTEGER,expires INTEGER,confidence REAL,revision INTEGER);
      CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY,kind TEXT,source TEXT,at INTEGER,reason TEXT,trace TEXT);
      CREATE INDEX IF NOT EXISTS signals_at ON signals(at);
      CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
    `);
    // Keep the original facts schema writable by older versions on rollback.
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS facts_due ON facts(expires) WHERE expires IS NOT NULL;
      CREATE TABLE IF NOT EXISTS expired_facts(key TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS reset_expiry AFTER UPDATE ON facts
        BEGIN DELETE FROM expired_facts WHERE key=NEW.key; END;
      CREATE TRIGGER IF NOT EXISTS clear_expiry AFTER DELETE ON facts
        BEGIN DELETE FROM expired_facts WHERE key=OLD.key; END;
    `);
  }
  register(f:StateFamily){
    if(!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(f.name)||this.families.has(f.name))
      throw new Error("状态命名空间重复或无效 "+f.name);
    if(f.ttlMs!==null && (!Number.isSafeInteger(f.ttlMs)||f.ttlMs<0)) throw new Error("无效的状态有效期");
    this.families.set(f.name,f);
  }
  describe(f:Fact){
    const [name,...parts]=f.key.split(".");
    return this.families.get(name)?.describe?.(f.value,parts.join("."));
  }
  publish(name:string,subject:string,value:unknown,source:string,confidence=1,observed=this.now()){
    const family=this.families.get(name);
    if(!family) throw new Error("未注册的状态 "+name);
    return this.put(subject?name+"."+subject:name,value,source,family.ttlMs,confidence,observed);
  }
  remove(key:string){
    return !!this.db.prepare("DELETE FROM facts WHERE key=?").run(key).changes;
  }
  removePrefix(prefix:string){
    if(!prefix) throw new Error("需要状态前缀");
    return this.db.prepare("DELETE FROM facts WHERE instr(key,?)=1").run(prefix).changes;
  }
  subscribe(fn: (e: Signal) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  /** Raw input is available to source adapters only during emission and is never journaled. */
  project(kind:string,fn:(event:Signal,data:unknown)=>void){
    const list=this.projectors.get(kind)??[];
    list.push(fn);
    this.projectors.set(kind,list);
  }
  emit(kind: string, source: string, reason = "", trace = "", data?:unknown) {
    const e=this.journal(kind,source,reason,trace);
    this.dispatch(e,data);
    return e.id;
  }
  private journal(kind:string,source:string,reason:string,trace:string):Signal{
    const e = { id: randomUUID(), kind, source, at: this.now(), reason: reason.slice(0,240), trace };
    this.db.prepare("INSERT INTO signals VALUES(?,?,?,?,?,?)").run(e.id,kind,source,e.at,e.reason,trace);
    return e;
  }
  private dispatch(e:Signal,data?:unknown){
    for(const fn of this.projectors.get(e.kind)??[]){
      try { fn(e,data); } catch { console.warn("[world] projection failed",e.kind); }
    }
    for (const listener of this.listeners) {
      try { listener(e); } catch (err) { console.warn("[world] subscriber", err); }
    }
  }
  private decode(row:Record<string,unknown>,now:number):Fact{
    const r=row as unknown as Fact;
    return {...r,value:JSON.parse(String(r.value)),stale:(r.expires!==null&&r.expires<=now)||r.observed>now};
  }
  get(key: string): Fact | undefined {
    const r = this.db.prepare("SELECT * FROM facts WHERE key=?").get(key);
    if (!r) return;
    return this.decode(r,this.now());
  }
  put(key: string, value: unknown, source: string, ttl: number|null, confidence = 1, observed = this.now()) {
    const now = this.now();
    if (!key || observed>now || !Number.isSafeInteger(observed) || !Number.isFinite(confidence)
      || confidence<0 || confidence>1 || (ttl!==null && (ttl<0 || !Number.isSafeInteger(observed+ttl)))) return false;
    const family=this.families.get(key.split(".",1)[0]);
    if(family?.validate && !family.validate(value)) return false;
    const encoded=JSON.stringify(value);
    if(encoded===undefined) return false;
    const w = this.db.prepare(`INSERT INTO facts(key,value,source,observed,received,expires,confidence,revision) VALUES(?,?,?,?,?,?,?,1)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,source=excluded.source,observed=excluded.observed,
      received=excluded.received,expires=excluded.expires,confidence=excluded.confidence,revision=facts.revision+1
      WHERE excluded.observed>=facts.observed`).run(key,encoded,source,observed,now,ttl===null?null:observed+ttl,confidence);
    return !!w.changes;
  }
  freshValues(prefix:string):unknown[] {
    const now=this.now();
    return this.db.prepare("SELECT value FROM facts WHERE instr(key,?)=1 AND observed<=? AND (expires IS NULL OR expires>?)")
      .all(prefix,now,now).map(r=>JSON.parse(String(r.value)));
  }
  all() {
    const now=this.now();
    const rows=this.db.prepare("SELECT * FROM facts ORDER BY received DESC LIMIT 256").all();
    return rows.map(r=>this.decode(r,now));
  }
  recent() { return this.db.prepare("SELECT * FROM signals ORDER BY rowid DESC LIMIT 100").all(); }
  read<T>(k: string, fallback: T): T {
    const row = this.db.prepare("SELECT v FROM settings WHERE k=?").get(k);
    return row ? JSON.parse(String(row.v)) : fallback;
  }
  save(k: string, v: unknown) {
    this.db.prepare("INSERT OR REPLACE INTO settings VALUES(?,?)").run(k,JSON.stringify(v));
  }
  sweep() {
    const now = this.now();
    // Expiry is independent of pagination and never rewrites an observation.
    const due=this.db.prepare(`SELECT key,revision,source FROM facts
      WHERE expires<=? AND NOT EXISTS (SELECT 1 FROM expired_facts x WHERE x.key=facts.key)`).all(now);
    for(const row of due){
      const key=String(row.key);
      const event=this.families.get(key.split(".",1)[0])?.expired;
      let signal:Signal|undefined;
      this.db.exec("BEGIN IMMEDIATE");
      try{
        const claimed=this.db.prepare(`INSERT OR IGNORE INTO expired_facts(key)
          SELECT key FROM facts WHERE key=? AND revision=? AND expires<=?`).run(key,row.revision,now);
        if(claimed.changes && event) signal=this.journal(event.kind,String(row.source),event.reason,"");
        this.db.exec("COMMIT");
      }catch(err){ this.db.exec("ROLLBACK"); throw err; }
      if(signal) this.dispatch({...signal,factKey:key},{key,revision:row.revision});
    }
    if (now < this.sweepAt) return;
    this.sweepAt = now + 60000;
    const cutoff = now - 7 * 86400000;
    this.db.prepare("DELETE FROM signals WHERE at < ? OR rowid <= (SELECT rowid FROM signals ORDER BY rowid DESC LIMIT 1 OFFSET 9999)").run(cutoff);
    this.db.prepare("DELETE FROM facts WHERE expires < ?").run(cutoff);

  }
}
