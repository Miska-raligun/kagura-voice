import type { WorldStore } from "./store.ts";

export const defaults = {
  mode:"observe", air:true, battery:true, ppm:1200, minutes:5, low:20,
  quietStart:23, quietEnd:8, cooldown:30, hourly:2, requireHome:true, deferGuitar:true
};
export type Rules = typeof defaults;
export function valid(x:any): x is Rules {
  const int=(n:number,a:number,b:number)=>Number.isInteger(n)&&n>=a&&n<=b;
  return !!x && ["off","observe","speak"].includes(x.mode)
    && ["air","battery","requireHome","deferGuitar"].every(k=>typeof x[k]==="boolean")
    && int(x.ppm,500,5000) && int(x.minutes,1,60) && int(x.low,5,50)
    && int(x.quietStart,0,23) && int(x.quietEnd,0,23) && int(x.cooldown,1,240) && int(x.hourly,1,10);
}

export type Outputs = {
  busy: (id:string)=>boolean;
  ready: (id:string)=>boolean;
  speak: (id:string,text:string)=>Promise<boolean>;
};
const minute=60000;
type Episode = {since:number; last:number; reason:string; sent:boolean};
export class Attention {
  private s:WorldStore;
  private out:Outputs;
  rules:Rules;
  constructor(store:WorldStore,out:Outputs){
    this.s=store; this.out=out;
    this.rules=store.read("rules",defaults);
    store.subscribe(e=>{
      if(e.kind==="device.sample") this.evaluate(e.source,e.id);
    });
  }
  configure(r:Rules){
    if(!valid(r)) throw new Error("请检查模式、时段和阈值");
    const next={...defaults};
    for(const k of Object.keys(defaults)) Object.assign(next,{[k]:r[k as keyof Rules]});
    this.s.save("rules",next);
    this.rules=next;
    this.s.db.exec("DELETE FROM facts WHERE key LIKE 'episode.%'");
    this.s.emit("attention.policy","admin",next.mode);
  }
  private block(id:string, sleeping:boolean){
    const s=this.s, r=this.rules, now=s.now(), hour=new Date(now).getHours();
    const a=r.quietStart,b=r.quietEnd;
    if(a<b ? hour>=a && hour<b : a>b && (hour>=a || hour<b)) return "静音时段";
    const presence=s.get("user.presence");
    if(presence?.value.status==="away") return "用户已离家";
    if(r.requireHome && (!presence || presence.stale || presence.value.status!=="home")) return "缺少有效在家信息";
    if(sleeping) return "设备已息屏";
    if(this.out.busy(id)) return "正在对话";
    if(r.deferGuitar && s.all().some(f=>f.key.startsWith("guitar.")&&!f.stale&&f.value.connected)) return "音箱已连接，暂缓打扰";
    const budget=s.read<number[]>("budget",[]).filter(t=>now-t<Math.max(60,r.cooldown)*minute);
    if(budget.some(t=>now-t<r.cooldown*minute)) return "提醒冷却中";
    if(budget.filter(t=>now-t<60*minute).length>=r.hourly) return "本小时已达提醒上限";
    if(!this.out.ready(id)) return "原设备不可用或推送策略不允许";
    return "";
  }
  private evaluate(id:string,trace:string){
    const s=this.s,r=this.rules, now=s.now(), device=s.get("device."+id), air=s.get("environment."+id);
    if(!device||device.stale||!device.value.trusted||r.mode==="off") return;
    const d=device.value;
    const ppm=air&&!air.stale ? air.value.co2_ppm : null;
    const battery=d.battery;
    for(const kind of ["air","battery"] as const){
      if(!r[kind]) continue;
      const key="episode."+kind+"."+id;
      const old=s.get(key);
      const e:Episode=old&&!old.stale?old.value:{since:now,last:now,reason:"",sent:false};
      const high=kind==="air" ? ppm!==null && ppm>=r.ppm
        : battery!=null && battery<=r.low && d.usb===false && !d.charging;
      if(!high){
        if(old&&!old.stale){
          s.db.prepare("DELETE FROM facts WHERE key=?").run(key);
          s.emit("attention.cleared",id,kind+" 条件解除或读数失效",trace);
        }
        continue;
      }
      e.last=now;
      const save=()=>s.put(key,e,id,150000);
      if(e.sent){ save(); continue; }
      const delay=kind==="air"?r.minutes*minute:minute;
      const reason=now-e.since<delay?"等待持续达标":this.block(id,d.sleeping);
      const decision=reason || (r.mode==="observe"?"仅观察，条件已满足":"请求播报");
      if(decision!==e.reason){
        e.reason=decision;
        s.emit("attention.decision",id,(kind==="air"?"CO₂ ":"低电量 ")+decision,trace);
      }
      if(reason || r.mode!=="speak"){ save(); continue; }
      // Reserve before async TTS. One attempt per episode; do not replay ambiguous results.
      e.sent=true; save();
      s.save("budget",[...s.read<number[]>("budget",[]).filter(t=>now-t<240*minute),now]);
      const text=kind==="air" ? "房间里的二氧化碳读数持续偏高，现在是 "+ppm+" ppm，方便的话开窗透透气吧。"
        : "我的电量剩下 "+battery+"% 了，方便的话帮我接上电源吧。";
      void Promise.resolve().then(()=>this.out.speak(id,text)).then(ok=>{
        s.emit(ok?"attention.routed":"attention.failed",id,ok?"已路由，未确认播放":"未能路由",trace);
      }).catch(()=>s.emit("attention.failed",id,"播报请求失败",trace));
    }
  }
}
