import type { WorldStore } from "./store.ts";
import type { Signal } from "./events.ts";
import { Executor } from "./executor.ts";
import { Catalog, type Behavior, type Channel, type Context, type Extensions, type Guard, type Options } from "./behavior.ts";
const minute=60000;
type Episode = {since:number; last:number; reason:string; sent:boolean};
type Runtime=Pick<WorldStore,"now"|"fresh"|"freshValues"|"get"|"put"|"remove"|"removePrefix"|"save"|"read"|"atomic"|"emit">
  & {events:Pick<WorldStore["events"],"on">};
const budgetFields = [
  {key:"cooldown",label:"冷却分钟数",initial:30,min:1,max:240},
  {key:"hourly",label:"每小时最多提醒",initial:2,min:1,max:10}
];
export class Attention {
  private s:Runtime;
  private guards:Guard[];
  private channels:Map<string,Channel>;
  private executor=new Executor();
  readonly catalog:Catalog;
  rules:Options;
  constructor(store:Runtime,ext:Extensions){
    this.s=store;
    this.guards=ext.guards??[];
    this.catalog=new Catalog(ext.behaviors??[],this.guards,budgetFields);
    this.channels=new Map(Object.entries(ext.channels??{}));
    this.rules=Object.freeze(this.catalog.parse(store.read("rules",this.catalog.initial)));
    for(const [kind,behaviors] of this.catalog.triggers){
      store.events.on(kind,event=>{
        if(this.rules.mode==="off") return;
        for(const b of behaviors){
          if(!this.rules[b.id]) continue;
          try { this.evaluate(b,structuredClone(event)); }
          catch { store.emit("attention.failed",event.source,b.label+" 评估异常",event.id); }
        }
      });
    }
  }
  configure(raw:unknown){
    const next=Object.freeze(this.catalog.parse(raw));
    this.s.atomic(()=>{
      this.s.save("rules",next);
      for(const b of new Set([...this.catalog.triggers.values()].flat())){
        const keys=[b.id,...(b.fields??[]).map(f=>f.key)];
        if(next.mode!==this.rules.mode || keys.some(k=>next[k]!==this.rules[k]))
          this.s.removePrefix("episode."+b.id+".");
      }
    });
    this.rules=next;
    this.s.emit("attention.policy","admin",String(next.mode));
  }
  private context(event:Signal):Context{
    const s=this.s;
    return {event:Object.freeze(event),now:s.now(),options:this.rules,
      read:key=>s.fresh(key),matching:prefix=>s.freshValues(prefix)};
  }
  private evaluate(b:Behavior,event:Signal){
    const s=this.s,ctx=this.context(event),now=ctx.now,r=ctx.options;
    const key="episode."+b.id+"."+(b.scope?.(ctx)??event.source);
    const old=s.get(key);
    const intent=b.evaluate(ctx);
    if(intent===undefined) return;
    const channel=intent?this.channels.get(intent.channel):undefined;
    if(!intent || channel?.accepts?.(ctx,intent)===false){
      if(old){
        s.remove(key);
        s.emit("attention.cleared",event.source,b.label+" 条件解除或数据失效",event.id);
      }
      return;
    }
    const e:Episode=old&&!old.stale?old.value:{since:now,last:now,reason:"",sent:false};
    e.last=now;
    const save=(value:Episode)=>{if(!s.put(key,value,event.source,b.ttlMs)) throw Error("episode write");};
    if(e.sent){save(e);return;}
    const budget=b.budgetKey?"budget."+b.budgetKey(ctx,intent):"budget";
    const history=(at:number)=>s.read<number[]>(budget,[]).filter(t=>at-t<240*minute);
    const block=(c:Context,times:number[])=>{
      if(!channel) return "未注册输出渠道";
      if(c.now-e.since<(intent.delayMs??0)) return "等待持续达标";
      for(const g of this.guards){
        const reason=g.block(c,intent);
        if(reason) return reason;
      }
      if(times.some(t=>c.now-t<Number(c.options.cooldown)*minute)) return "提醒冷却中";
      if(times.filter(t=>c.now-t<60*minute).length>=Number(c.options.hourly)) return "本小时已达提醒上限";
      return channel.ready(intent.target)?"":"目标不可用或推送策略不允许";
    };
    const reason=block(ctx,history(now))||(this.executor.busy(budget)?"已有待投递行为":"");
    const decision=reason || (r.mode==="observe"?"仅观察，条件已满足":"请求投递");
    const changed=decision!==e.reason;
    e.reason=decision;
    save(e);
    if(changed) s.emit("attention.decision",event.source,b.label+" "+decision,event.id);
    if(reason||!channel||r.mode!=="active") return;
    this.executor.submit(budget,channel,intent,()=>{
      const current=this.context(event);
      const active=s.fresh(key) as Episode|undefined;
      if(current.options.mode!=="active"||!current.options[b.id]||!active||active.sent||
          active.since!==e.since||channel.accepts?.(current,intent)===false) return false;
      const times=history(current.now);
      if(block(current,times)) return false;
      s.atomic(()=>{
        save({...active,sent:true});
        s.save(budget,[...times,current.now]);
      });
      return true;
    },(ok,result)=>s.emit(ok?"attention.routed":"attention.failed",intent.target,result,event.id));
  }
}
