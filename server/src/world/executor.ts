import type { Channel, Intent } from "./behavior.ts";

/** Final checks and durable reservation happen before the first external side effect. */
export class Executor {
  private pending=new Set<string>();
  busy(key:string){return this.pending.has(key);}
  submit(key:string,channel:Channel,intent:Intent,reserve:()=>boolean,
    report:(ok:boolean,reason:string)=>void){
    if(this.busy(key)) return;
    this.pending.add(key);
    queueMicrotask(async()=>{
      let ok=false,reason="投递前条件已改变";
      try{
        if(reserve()){
          ok=await channel.send(intent);
          reason=ok?"已路由，未确认接收":"未能路由";
        }
      }catch{ reason="投递请求失败"; }
      finally{
        this.pending.delete(key);
        try{report(ok,reason);}catch{console.warn("[executor] result unavailable");}
      }
    });
  }
}
