import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

export interface Fact {
  key: string; value: any; source: string; observed: number; received: number; expires: number;
  confidence: number; revision: number; stale: boolean;
}
export type Signal = { id: string; kind: string; source: string; at: number; reason: string; trace: string };
export class WorldStore {
  db: DatabaseSync;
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
    const e = { id: randomUUID(), kind, source, at: this.now(), reason: reason.slice(0,240), trace };
    this.db.prepare("INSERT INTO signals VALUES(?,?,?,?,?,?)").run(e.id,kind,source,e.at,e.reason,trace);
    for(const fn of this.projectors.get(kind)??[]){
      try { fn(e,data); } catch { console.warn("[world] projection failed",kind); }
    }
    for (const listener of this.listeners) {
      try { listener(e); } catch (err) { console.warn("[world] subscriber", err); }
    }
    return e.id;
  }
  get(key: string): Fact | undefined {
    const r = this.db.prepare("SELECT * FROM facts WHERE key=?").get(key) as unknown as Fact | undefined;
    if (!r) return;
    return { ...r, value: JSON.parse(r.value), stale: r.expires <= this.now() || r.observed > this.now() };
  }
  put(key: string, value: unknown, source: string, ttl: number, confidence = 1, observed = this.now()) {
    const now = this.now();
    if (observed > now || !Number.isFinite(observed) || ttl < 0 || confidence < 0 || confidence > 1) return false;
    const w = this.db.prepare(`INSERT INTO facts VALUES(?,?,?,?,?,?,?,1)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,source=excluded.source,observed=excluded.observed,
      received=excluded.received,expires=excluded.expires,confidence=excluded.confidence,revision=facts.revision+1
      WHERE excluded.observed>=facts.observed`).run(key,JSON.stringify(value),source,observed,now,observed+ttl,confidence);
    return !!w.changes;
  }
  freshValues(prefix:string):unknown[] {
    const now=this.now();
    return this.db.prepare("SELECT value FROM facts WHERE instr(key,?)=1 AND observed<=? AND expires>?")
      .all(prefix,now,now).map(r=>JSON.parse(String(r.value)));
  }
  all() {
    const now=this.now();
    const rows=this.db.prepare("SELECT * FROM facts ORDER BY received DESC LIMIT 256").all() as unknown as Fact[];
    return rows.map(r=>({...r,value:JSON.parse(r.value),stale:r.expires<=now||r.observed>now}));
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
    if (now < this.sweepAt) return;
    this.sweepAt = now + 60000;
    const cutoff = now - 7 * 86400000;
    this.db.prepare("DELETE FROM signals WHERE at < ? OR rowid <= (SELECT rowid FROM signals ORDER BY rowid DESC LIMIT 1 OFFSET 9999)").run(cutoff);
    this.db.prepare("DELETE FROM facts WHERE expires < ?").run(cutoff);

  }
}
