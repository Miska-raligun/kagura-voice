import type { Behavior, Guard } from "../world/behavior.ts";

const air:Behavior={
  id:"air", label:"CO₂ 持续偏高", enabled:true, events:["device.sample"], ttlMs:150000,
  fields:[
    {key:"ppm",label:"CO₂ 阈值 (ppm)",initial:1200,min:500,max:5000},
    {key:"minutes",label:"持续分钟数",initial:5,min:1,max:60}
  ],
  evaluate({event,read,options}){
    const ppm=read("environment."+event.source)?.co2_ppm;
    if(!Number.isFinite(ppm)||ppm<Number(options.ppm)) return null;
    return {channel:"voice",target:event.source,delayMs:Number(options.minutes)*60000,
      text:"房间里的二氧化碳读数持续偏高，现在是 "+ppm+" ppm，方便的话开窗透透气吧。"};
  }
};

const battery:Behavior={
  id:"battery", label:"电池电量低", enabled:true, events:["device.sample"], ttlMs:150000,
  fields:[{key:"low",label:"低电量 (%)",initial:20,min:5,max:50}],
  evaluate({event,read,options}){
    const d=read("device."+event.source);
    if(d?.battery==null||d.battery>Number(options.low)||d.usb!==false||d.charging) return null;
    return {channel:"voice",target:event.source,delayMs:60000,text:"我的电量剩下 "+d.battery+"% 了，方便的话帮我接上电源吧。"};
  }
};

export const behaviors:Behavior[]=[air,battery];
export const guards:Guard[]=[
  {
    fields:[{key:"quietStart",label:"静音开始 (0–23)",initial:23,min:0,max:23},
            {key:"quietEnd",label:"静音结束 (0–23)",initial:8,min:0,max:23}],
    block({options,now}){
      const a=Number(options.quietStart), b=Number(options.quietEnd), h=new Date(now).getHours();
      if(a<b ? h>=a && h<b : a>b && (h>=a || h<b)) return "静音时段";
    }
  },
  {
    fields:[{key:"requireHome",label:"仅确认在家时",initial:true}],
    block({options,read}){
      const status=read("user.presence")?.status;
      if(status==="away") return "用户已离家";
      if(options.requireHome && status!=="home") return "缺少有效在家信息";
    }
  },
  {
    fields:[{key:"deferGuitar",label:"音箱连接时暂缓",initial:true}],
    block({options,matching}){
      if(options.deferGuitar && matching("guitar.").some(g=>g.connected)) return "音箱已连接，暂缓打扰";
    }
  }
];
