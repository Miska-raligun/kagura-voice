import { World as Engine } from "../world/index.ts";
import type { Options, Extensions } from "../world/behavior.ts";
import type { WakeQueue } from "./wakes.ts";
import { presentation } from "./presentation.ts";
import { behaviors, guards } from "./reminders.ts";
import { thrWake } from "./thr.ts";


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
        s.project("presence.observed",(event,input)=>{
          const {status,source,at}=input as {status:string;source:string;at?:number};
          const dev=event.source, old=s.get("user.presence");
          if(!s.publish("user","presence",{status,dev},source,source==="ble"?0.8:1,at))
            throw new Error("无效或过时的观测");
          if(old?.value.status!==status||old?.stale) s.emit("presence."+status,dev,source);
        });
        s.project("device.sample",(event,input)=>{
          const {facts,reading}=input as {facts:any;reading:unknown};
          const id=event.source, old=s.get("device."+id);
          if(!s.publish("device",id,facts,id,facts.trusted?1:0.3)) throw new Error("无效遥测");
          if(reading&&facts.trusted){
            if(!s.publish("environment",id,reading,id)) throw new Error("无效环境读数");
          }else s.remove("environment."+id);
          if(!old || old.stale || old.value.offline) s.emit("device.online",id,"收到心跳");
          if(old && old.value.usb!==facts.usb && facts.usb!==null) s.emit("power.changed",id,facts.usb?"接入 USB":"断开 USB");
          if(old && old.value.received===false && facts.received===true) s.emit("charge.received",id,"设备已收到充电策略");
        });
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
    this.store.emit("presence.observed",dev,source,"",{status,source,at});
  }
  heartbeat(id:string,d:any,reading:unknown,trusted:boolean,desired:any){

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
    this.store.emit("device.sample",id,trusted?"心跳":"非受信，未参与决策","",{facts,reading});
  }
  sweep(){
    this.wakes?.sweep();
    super.sweep();
  }
  snapshot(){
    return {...super.snapshot(),pending:this.wakes?.pending()??[],quietEvents:["device.sample","presence.observed"],
      eventGroups:[["attention.","主动判断"],["wake.","MCP 唤醒"]]};
  }
}
