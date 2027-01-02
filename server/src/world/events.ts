import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { types } from "node:util";

export interface Input<T=unknown> {
  kind:string; source:string; subject?:string; version?:number; occurredAt?:number;
  reason?:string; trace?:string; payload?:T; factKey?:string;
}
export type Signal<T=unknown> = Readonly<Input<T> & {
  id:string; at:number; occurredAt:number; version:number; reason:string; trace:string;
  correlationId:string; causationId?:string;
}>;
type Handler=(event:Signal)=>unknown;
type Projector=(event:Signal,input:unknown)=>unknown;
type Phase="subscriber"|"limit"|"projection"|"journal";
export interface EventOptions {
  clock?:()=>number;
  maxDepth?:number;
  maxEvents?:number;
  report?:(phase:Phase,kind:string)=>void;
  /** Synchronously commit metadata and projections together. Never receives raw input. */
  commit?:(event:Signal,project:()=>void,claim?:()=>boolean)=>boolean;
}
type Chain={id:string; correlationId:string; depth:number; budget:{count:number}; aborted:boolean};
type Item={claim?:()=>boolean; event:Signal; chain:Chain; input:unknown; payload:unknown};
function copy<T>(value:T):T{
  return value===undefined?value:structuredClone(value);
}

/** FIFO within the process. Async observers may finish later and retain causal context. */
export class EventBus {
  private readonly scope=new AsyncLocalStorage<Chain>();
  private readonly listeners=new Set<Handler>();
  private readonly projections=new Map<string,Set<Projector>>();
  private readonly queue:Item[]=[];
  private readonly options:EventOptions;
  constructor(options:EventOptions={}){
    this.options=options;
  }
  private report(phase:Phase,kind:string){
    if(this.options.report) this.options.report(phase,kind);
    else console.warn("[events]",phase,kind);
  }
  subscribe(fn:Handler){
    this.listeners.add(fn);
    return ()=>this.listeners.delete(fn);
  }
  on(kind:string,fn:Handler){
    return this.subscribe(e=>e.kind===kind?fn(e):undefined);
  }
  project(kind:string,fn:Projector){
    if(types.isAsyncFunction(fn)) throw new TypeError("投影必须同步完成");
    const set=this.projections.get(kind)??new Set<Projector>();
    set.add(fn);
    this.projections.set(kind,set);
    return ()=>set.delete(fn);
  }
  /** Public payloads are cloned per observer. Private input is only passed to projectors. */
  publish<T>(input:Input<T>,privateInput?:unknown,claim?:()=>boolean):string{
    const {kind,source,subject,factKey,version=1,trace="",reason=""}=input;
    const parent=this.scope.getStore();
    const depth=parent?parent.depth+1:0;
    const budget=parent?.budget??{count:0};
    if(parent?.aborted) return "";
    if(depth>(this.options.maxDepth??32)||budget.count>=(this.options.maxEvents??512)){
      this.report("limit",kind);
      return "";
    }
    const at=(this.options.clock??Date.now)();
    const occurredAt=input.occurredAt??at;
    if(!kind.trim()||!Number.isSafeInteger(version)||version<1||!Number.isSafeInteger(occurredAt))
      throw new TypeError("无效事件");
    const id=randomUUID(), correlationId=parent?.correlationId??id;
    const event=Object.freeze({id,kind,source,subject,factKey,at,occurredAt,version,
      trace,reason:reason.slice(0,240),correlationId,causationId:parent?.id});
    const chain={id,correlationId,depth,budget,aborted:false};
    const item={claim,event,chain,input:copy(privateInput),payload:copy(input.payload)};
    budget.count++;
    if(this.queue.push(item)>1) return id;
    try{
      for(let i=0;i<this.queue.length;i++){
        const next=this.queue[i];
        this.scope.run(next.chain,()=>this.dispatch(next));
      }
    }finally{this.queue.length=0;}
    return id;
  }
  private dispatch({claim,event,chain,input,payload}:Item){
    const pending=this.queue.length;
    const view=():Signal=>payload===undefined?event:Object.freeze({...event,payload:copy(payload)});
    const project=()=>{
      for(const fn of [...this.projections.get(event.kind)??[]]){
        const result=fn(view(),copy(input));
        if(result===false) throw new Error("投影拒绝写入");
        if(result && typeof (result as PromiseLike<unknown>).then==="function"){
          void Promise.resolve(result).catch(()=>{});
          throw new TypeError("异步投影");
        }
      }
    };
    try{
      if(this.options.commit){
        if(!this.options.commit(event,project,claim)){
          chain.aborted=true;
          this.queue.length=pending;
          this.report("projection",event.kind);
          return;
        }
      }else project();
    }catch(err){
      chain.aborted=true;
      this.queue.length=pending;
      if(this.options.commit) throw err;
      this.report("projection",event.kind);
      return;
    }
    for(const fn of [...this.listeners]){
      try{
        const result=fn(view());
        if(result) void Promise.resolve(result).catch(()=>this.report("subscriber",event.kind));
      }catch{this.report("subscriber",event.kind);}
    }
  }
}
