import type { EventBus, Signal } from "./events.ts";

/** The host owns authorization and execution. Providers cannot bypass its action policy. */
export interface CapabilityProvider<T> {
  id:string;
  actions:T;
  events:readonly string[];
  snapshot:()=>readonly {id:string;status:string}[];
  context?:(subject:string)=>string|undefined;
}
export class Capabilities<T> {
  private sources=new Map<string,CapabilityProvider<T>>();
  register(p:CapabilityProvider<T>){
    if(!/^[a-z][a-z0-9._-]*$/i.test(p.id)||this.sources.has(p.id)) throw Error("能力提供者标识冲突 "+p.id);
    this.sources.set(p.id,p);
    return p.actions;
  }
  subscribe(bus:EventBus,id:string,fn:(e:Signal)=>unknown){
    const p=this.sources.get(id);
    if(!p) throw Error("未知能力提供者");
    const off=[...new Set(p.events)].map(name=>bus.on(name,fn));
    return ()=>off.forEach(f=>f());
  }
  describe(){
    return [...this.sources.values()].map(p=>{
      try{return {id:p.id,events:p.events,instances:p.snapshot()};}
      catch{return {id:p.id,events:p.events,instances:[],unavailable:true};}
    });
  }
  context(subject:string){
    const lines:string[]=[];
    for(const p of this.sources.values()){
      try{
        const summary=p.context?.(subject);
        if(summary) lines.push(summary);
      }catch{ /* A disconnected provider cannot block a turn. */ }
    }
    return lines.join("\n").slice(0,600);
  }
}
