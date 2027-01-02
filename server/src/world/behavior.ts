import type { Signal, WorldStore, StateFamily } from "./store.ts";

export type Options = Record<string, string | number | boolean>;
export type Field = { key:string; label:string } & (
  { initial:boolean } | { initial:number; min:number; max:number }
);
export interface Context {
  event: Readonly<Signal>;
  now: number;
  options: Readonly<Options>;
  /** Only fresh facts are visible. No database, tool or network handles. */
  read(key:string): any;
  matching(prefix:string): any[];
}
export interface Intent {
  target:string;
  text?:string;
  payload?:unknown;
  channel:string;
  delayMs?:number;
}
export interface Behavior {
  id:string;
  label:string;
  events:readonly string[];
  enabled:boolean;
  fields?:readonly Field[];
  priority?:number;
  /** Absent means the shared application-wide budget. */
  budgetKey?:(ctx:Context,intent:Intent)=>string;
  /** Maximum gap between matching events. A gap starts a new episode. */
  ttlMs:number;
  /** Stable episode identity; by default one per event source. */
  scope?:(ctx:Context)=>string;
  /** null clears the episode, undefined leaves it unchanged. */
  evaluate(ctx:Context):Intent|null|undefined;
}
export interface Guard {
  fields?:readonly Field[];
  block(ctx:Context, intent:Intent): string | undefined;
}
export interface Channel {
  accepts?(ctx:Context, intent:Intent):boolean;
  ready(target:string):boolean;
  send(intent:Intent):Promise<boolean>;
}
export interface Extensions {
  states?:readonly StateFamily[];
  connect?(store:WorldStore):void;
  labels?:Record<string,string>;
  describe?(key:string,value:any):string|undefined;
  behaviors?:Behavior[];
  guards?:Guard[];
  channels?:Record<string,Channel>;
}

export class Catalog {
  readonly fields:Field[]=[];
  readonly triggers=new Map<string,Behavior[]>();
  readonly initial:Options={mode:"observe"};
  constructor(behaviors:Behavior[],guards:Guard[], shared:Field[]=[]){
    for(const b of behaviors){
      if(!b.events.length || !Number.isSafeInteger(b.ttlMs) || b.ttlMs<=0) throw new Error("行为缺少触发事件或有效期");
      this.fields.push({key:b.id,label:b.label,initial:b.enabled},...b.fields??[]);
      for(const event of new Set(b.events)){
        if(event.startsWith("attention.")) throw new Error("禁止递归订阅决策日志");
        const list=this.triggers.get(event)??[];
        list.push(b);
        this.triggers.set(event,list.sort((a,b)=>(b.priority??0)-(a.priority??0)));
      }
    }
    for(const g of guards) this.fields.push(...g.fields??[]);
    this.fields.push(...shared);
    for(const f of this.fields){
      if(!/^[A-Za-z][\w-]*$/.test(f.key)||f.key in this.initial) throw new Error("配置名重复或无效 "+f.key);
      this.initial[f.key]=f.initial;
    }
  }
  parse(raw:unknown):Options{
    if(!raw || typeof raw!=="object" || Array.isArray(raw)) throw new Error("策略格式无效");
    const r=raw as Options;
    const next:Options={...this.initial};
    for(const k of Object.keys(next)) if(Object.hasOwn(r,k)) next[k]=r[k];
    if(!["off","observe","active"].includes(String(next.mode)) || typeof next.mode!=="string") throw new Error("无效的运行模式");
    for(const f of this.fields){
      const v=next[f.key];
      if("min" in f){
        if(typeof v!=="number"||!Number.isInteger(v)||v<f.min||v>f.max)
          throw new Error(f.label+" 需要 "+f.min+"–"+f.max+" 范围内的整数");
      } else if(typeof v!=="boolean") throw new Error(f.label+" 需要开关值");
    }
    return next;
  }
}
