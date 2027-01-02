import type { WorldStore, Signal } from "./store.ts";
import { Catalog, type Behavior, type Channel, type Context, type Extensions, type Guard, type Options } from "./behavior.ts";
const minute=60000;
type Episode = {since:number; last:number; reason:string; sent:boolean};
const budgetFields = [
  {key:"cooldown",label:"冷却分钟数",initial:30,min:1,max:240},
  {key:"hourly",label:"每小时最多提醒",initial:2,min:1,max:10}
];
export class Attention {
  private s:WorldStore;
  private guards:Guard[];
  private channels:Map<string,Channel>;
  readonly catalog:Catalog;
  rules:Options;
  constructor(store:WorldStore,ext:Extensions){
    this.s=store;
    this.guards=ext.guards??[];
    this.catalog=new Catalog(ext.behaviors??[],this.guards,budgetFields);
    this.channels=new Map(Object.entries(ext.channels??{}));
    this.rules=this.catalog.parse(store.read("rules",this.catalog.initial));
    store.subscribe(event=>{
      if(this.rules.mode==="off") return;
      for(const b of this.catalog.triggers.get(event.kind)??[]){
        if(!this.rules[b.id]) continue;
        try { this.evaluate(b,event); }
        catch { store.emit("attention.failed",event.source,b.label+" 评估异常",event.id); }
      }
    });
  }
  configure(raw:unknown){
    const next=this.catalog.parse(raw);
    this.s.save("rules",next);
    for(const b of new Set([...this.catalog.triggers.values()].flat())){
      const keys=[b.id,...(b.fields??[]).map(f=>f.key)];
      if(next.mode!==this.rules.mode || keys.some(k=>next[k]!==this.rules[k]))
        this.s.db.prepare("DELETE FROM facts WHERE key GLOB ?").run("episode."+b.id+".*");
    }
    this.rules=next;
    this.s.emit("attention.policy","admin",String(next.mode));
  }
  private evaluate(b:Behavior,event:Signal){
    const s=this.s,now=s.now(),r=this.rules;
    const ctx:Context={
      event,now,options:r,
      read:key=>{const f=s.get(key); return f&&!f.stale?f.value:undefined;},
      matching:prefix=>s.freshValues(prefix)
    };
    const key="episode."+b.id+"."+(b.scope?.(ctx)??event.source);
    const old=s.get(key);
    const intent=b.evaluate(ctx);
    if(intent===undefined) return;
    const channel=intent?this.channels.get(intent.channel):undefined;
    if(!intent || channel?.accepts?.(ctx,intent)===false){
      if(old){
        s.db.prepare("DELETE FROM facts WHERE key=?").run(key);
        s.emit("attention.cleared",event.source,b.label+" 条件解除或数据失效",event.id);
      }
      return;
    }
    const e:Episode=old&&!old.stale?old.value:{since:now,last:now,reason:"",sent:false};
    e.last=now;
    const save=()=>s.put(key,e,event.source,b.ttlMs);
    if(e.sent){save();return;}
    const times=s.read<number[]>("budget",[]).filter(t=>now-t<240*minute);
    const block=()=>{
      if(!channel) return "未注册输出渠道";
      if(now-e.since<(intent.delayMs??0)) return "等待持续达标";
      for(const g of this.guards){
        const reason=g.block(ctx,intent);
        if(reason) return reason;
      }
      if(times.some(t=>now-t<Number(r.cooldown)*minute)) return "提醒冷却中";
      if(times.filter(t=>now-t<60*minute).length>=Number(r.hourly)) return "本小时已达提醒上限";
      if(!channel.ready(intent.target)) return "目标不可用或推送策略不允许";
      return "";
    };
    const reason=block();
    const decision=reason || (r.mode==="observe"?"仅观察，条件已满足":"请求投递");
    if(decision!==e.reason){
      e.reason=decision;
      s.emit("attention.decision",event.source,b.label+" "+decision,event.id);
    }
    if(reason||!channel||r.mode!=="active"){save();return;}
    e.sent=true;
    save();
    s.save("budget",[...times,now]);
    void Promise.resolve().then(()=>channel.send(intent)).then(ok=>{
      s.emit(ok?"attention.routed":"attention.failed",intent.target,ok?"已路由，未确认接收":"未能路由",event.id);
    }).catch(()=>s.emit("attention.failed",intent.target,"投递请求失败",event.id));
  }
}
