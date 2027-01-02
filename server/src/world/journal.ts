import type { DatabaseSync } from "node:sqlite";
import type { Signal } from "./events.ts";

export function atomic<T>(db:DatabaseSync,fn:()=>T):T{
  db.exec("SAVEPOINT world_write");
  try{
    const result=fn();
    db.exec("RELEASE world_write");
    return result;
  }catch(err){
    db.exec("ROLLBACK TO world_write; RELEASE world_write");
    throw err;
  }
}

/** Side table preserves the old six-column journal and its retention policy. */
export class EventJournal {
  private db:DatabaseSync;
  constructor(db:DatabaseSync){
    this.db=db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS signals(id TEXT PRIMARY KEY,kind TEXT,source TEXT,at INTEGER,reason TEXT,trace TEXT);
      CREATE INDEX IF NOT EXISTS signals_at ON signals(at);
      CREATE TABLE IF NOT EXISTS signal_meta(id TEXT PRIMARY KEY,correlationId TEXT,causationId TEXT,
        subject TEXT,version INTEGER,occurredAt INTEGER,factKey TEXT,status TEXT);
      CREATE TRIGGER IF NOT EXISTS clear_signal_meta AFTER DELETE ON signals
        BEGIN DELETE FROM signal_meta WHERE id=OLD.id; END;
    `);
  }
  commit(e:Signal,project:()=>void,claim?:()=>boolean){
    const db=this.db;
    return atomic(db,()=>{
      if(claim&&!claim()) return false;
      db.prepare("INSERT INTO signals VALUES(?,?,?,?,?,?)").run(e.id,e.kind,e.source,e.at,e.reason,e.trace);
      let ok=true;
      try{ atomic(db,project); }catch{ ok=false; }
      db.prepare("INSERT INTO signal_meta VALUES(?,?,?,?,?,?,?,?)").run(e.id,e.correlationId,
        e.causationId??null,e.subject??null,e.version,e.occurredAt,e.factKey??null,ok?"ok":"failed");
      return ok;
    });
  }
  recent(){
    return this.db.prepare(`SELECT s.*,m.correlationId,m.causationId,m.subject,m.version,m.occurredAt,m.factKey,m.status
      FROM signals s LEFT JOIN signal_meta m ON m.id=s.id ORDER BY s.rowid DESC LIMIT 100`).all();
  }
  prune(cutoff:number){
    this.db.prepare("DELETE FROM signals WHERE at < ? OR rowid <= (SELECT rowid FROM signals ORDER BY rowid DESC LIMIT 1 OFFSET 9999)").run(cutoff);
  }
}
