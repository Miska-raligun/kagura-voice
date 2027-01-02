import { DatabaseSync } from "node:sqlite";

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
export class StateStore {
  db: DatabaseSync;
  private families=new Map<string,StateFamily>();
  now: () => number;
  constructor(file: string, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout=1500;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS facts(key TEXT PRIMARY KEY,value TEXT,source TEXT,observed INTEGER,
        received INTEGER,expires INTEGER,confidence REAL,revision INTEGER);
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
  fresh(key:string){
    const f=this.get(key);
    return f&&!f.stale?f.value:undefined;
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
  expire(notify:(event:{kind:string;source:string;reason:string;factKey:string},
    data:{key:string;revision:number},claim:()=>boolean)=>void){
    const now = this.now();
    // Expiry is independent of pagination and never rewrites an observation.
    const due=this.db.prepare(`SELECT key,revision,source FROM facts
      WHERE expires<=? AND NOT EXISTS (SELECT 1 FROM expired_facts x WHERE x.key=facts.key)`).all(now);
    for(const row of due){
      const key=String(row.key);
      const event=this.families.get(key.split(".",1)[0])?.expired;
      const claim=()=>!!this.db.prepare(`INSERT OR IGNORE INTO expired_facts(key)
          SELECT key FROM facts WHERE key=? AND revision=? AND expires<=?`).run(key,row.revision,now).changes;
      if(event) notify({...event,source:String(row.source),factKey:key},{key,revision:Number(row.revision)},claim);
      else claim();
    }
  }
  pruneFacts(cutoff:number){
    this.db.prepare("DELETE FROM facts WHERE expires < ?").run(cutoff);
  }
}
