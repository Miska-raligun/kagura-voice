import { World as Engine } from "../world/index.ts";
import type { Options, Extensions } from "../world/behavior.ts";
import type { WakeQueue } from "../world/wakes.ts";
import { presentation } from "./presentation.ts";
import { behaviors, guards } from "./reminders.ts";
import { thrWake } from "./thr.ts";
import { HB_SILENT_SECS } from "../heartbeat.ts";

type Outputs = {
  busy:(id:string)=>boolean;
  ready:(id:string)=>boolean;
  speak:(id:string,text:string)=>Promise<boolean>;
};
export class World extends Engine {
  wakes?: WakeQueue;
  constructor(file:string, out:Outputs, clock=Date.now, extensions:Extensions[]=[]){
    super(file,[presentation,
      {connect(s){
        const old=s.read<Options>("rules",{});
        if(old.mode==="speak") s.save("rules",{...old,mode:"active"});
        s.project("wake.queued",(event,prompt)=>{
          if(typeof prompt==="string") thrWake(s,event.source,prompt,event.trace);
        });
      }},
      {behaviors,guards:[...guards,{
        block(ctx,i){
          if(i.channel==="voice"&&ctx.read("device."+i.target)?.sleeping) return "设备已息屏";
          if(out.busy(i.target)) return "正在对话";
        }
      }],channels:{voice:{
        accepts:(ctx,i)=>!!i.text && ctx.read("device."+i.target)?.trusted===true,
        ready:id=>out.ready(id),
        send:i=>out.speak(i.target,i.text!)
      }}},
      ...extensions
    ],clock);
  }
  presence(status:string,dev:string,source:string,at?:number){
    const s=this.store;
    const old=s.get("user.presence");
    if(s.put("user.presence",{status,dev},source,12*3600000,source==="ble"?0.8:1,at)
        && (old?.value.status!==status||old?.stale)) s.emit("presence."+status,dev,source);
  }
  heartbeat(id:string,d:any,reading:unknown,trusted:boolean,desired:any){
    const s=this.store, key="device."+id, old=s.get(key);
    const bounded=(n:any,max:number)=>Number.isInteger(n)&&n>=0&&n<=max?n:null;
    const c=d.charge?.v===1?d.charge:null;
    const mv=bounded(c?.usb,15000);
    const reported=typeof c?.policy?.mode==="string"?c.policy.mode.slice(0,20):null;
    const facts={
      trusted,battery:bounded(d.bat,100),charging:d.chg===true||d.chg===1,
      usb:mv==null?null:mv>=3900,sleeping:!!d.sleeping,volume:typeof d.vol==="number"?d.vol:null,
      mode:reported,desired:desired?.mode??null,received:desired?desired.rev===c?.policy?.rev:null,
      allowed:typeof c?.allowed==="boolean"?c.allowed:null
    };
    s.put(key,facts,id,HB_SILENT_SECS*1000,trusted?1:0.3);
    const env="environment."+id;
    if(reading && trusted) s.put(env,reading,id,150000);
    else if(s.get(env)) s.db.prepare("DELETE FROM facts WHERE key=?").run(env);
    if(!old || old.stale || old.value.offline) s.emit("device.online",id,"收到心跳");
    if(old && old.value.usb!==facts.usb && facts.usb!==null) s.emit("power.changed",id,facts.usb?"接入 USB":"断开 USB");
    if(old && old.value.received===false && facts.received===true) s.emit("charge.received",id,"设备已收到充电策略");
    s.emit("device.sample",id,trusted?"心跳":"非受信，未参与决策");
  }
  sweep(){
    const s=this.store;
    for(const f of s.all()){
      if(f.key.startsWith("device.") && f.stale && !f.value.offline){
        s.db.prepare("UPDATE facts SET value=?,revision=revision+1 WHERE key=?").run(JSON.stringify({...f.value,offline:true}),f.key);
        s.emit("device.stale",f.source,"心跳过期，停止使用旧遥测");
      }
    }
    this.wakes?.sweep();
    super.sweep();
  }
  snapshot(){
    return {...super.snapshot(),pending:this.wakes?.pending()??[],quietEvents:["device.sample"],
      eventGroups:[["attention.","主动判断"],["wake.","MCP 唤醒"]]};
  }
}
