import { WorldStore } from "./store.ts";
import { Attention } from "./attention.ts";
import type { Extensions, Channel } from "./behavior.ts";

/** Composition only. Empty by default, no devices, model, network or implicit actions. */
export class World {
  private readonly modules:readonly Extensions[];
  readonly store:WorldStore;
  readonly attention:Attention;
  constructor(file:string, modules:readonly Extensions[]=[], clock=Date.now){
    this.modules=modules;
    const channels=new Map<string,Channel>();
    for(const mod of modules){
      for(const [name,handler] of Object.entries(mod.channels??{})){
        if(channels.has(name)) throw new Error("重复渠道 "+name);
        channels.set(name,handler);
      }
    }
    this.store=new WorldStore(file,clock);
    try {
      for(const m of modules) for(const f of m.states??[]) this.store.register(f);
      for(const m of modules) m.connect?.(this.store);
      this.attention=new Attention(this.store,{
        channels:Object.fromEntries(channels),
        behaviors:modules.flatMap(m=>m.behaviors??[]),
        guards:modules.flatMap(m=>m.guards??[])
      });
    } catch(e){ this.store.db.close(); throw e; }
  }
  record(kind:string,source:string,reason="",trace=""){
    try { this.store.emit(kind,source,reason,trace); }
    catch(e){ console.warn("[world] record",e); }
  }
  sweep(){ this.store.sweep(); }
  snapshot(){
    const labels=Object.assign({},...this.modules.map(m=>m.labels??{}));
    const states=this.store.all().map(f=>{
      let summary:string|undefined;
      try { summary=this.store.describe(f); } catch { /* allow fallback formatters */ }
      if(summary===undefined) for(const m of this.modules){
        try { summary=m.describe?.(f.key,f.value); } catch { continue; }
        if(summary!==undefined) break;
      }
      return {...f,summary:summary??"—"};
    });
    return {fields:this.attention.catalog.fields,rules:this.attention.rules,labels,
      states,events:this.store.recent(),hour:new Date(this.store.now()).getHours()};
  }
}
