import type { Extensions } from "../world/behavior.ts";
import { HB_SILENT_SECS } from "../heartbeat.ts";

const labels:Record<string,string> = {
  "chat.started":"开始对话", "chat.ended":"结束对话", "device.touch":"触摸交互", "charge.requested":"充电设置",
  "scheduler.agentTurn":"定时任务","scheduler.systemEvent":"系统任务","scheduler.heartbeat":"定时观察",
  "device.online":"设备心跳恢复", "device.stale":"遥测已过期", "power.changed":"供电变化",
  "device.sample":"设备采样", "charge.received":"充电策略", "wake.queued":"唤醒入队",
  "wake.running":"开始唤醒", "wake.outcome":"唤醒结果", "wake.done":"处理完成","wake.error":"处理失败",
  "wake.overflow":"队列已满", "wake.expired":"唤醒超时", "wake.interrupted":"运行中断",
  "wake.cancelled":"唤醒取消", "wake.duplicate":"重复事件", "attention.policy":"规则更新",
  "attention.decision":"主动判断", "attention.cleared":"条件解除", "attention.routed":"已路由",
  "attention.failed":"路由失败", "presence.home":"在家", "presence.away":"离家",
  "guitar.connected":"音箱连接", "guitar.disconnected":"音箱断开"
};
export const presentation:Extensions={
  labels,
  states:[
    {name:"device",ttlMs:HB_SILENT_SECS*1000,
      expired:{kind:"device.stale",reason:"心跳过期，停止使用旧遥测"},
      describe:v=>[
        v.trusted?"受信":"未受信", v.usb===null?"供电未知":v.usb?"USB":"无 USB",
        v.battery==null?"电量未知":v.battery+"%", v.sleeping?"息屏":"唤醒",
        v.desired?"充电策略 "+v.desired+(v.received?" · 已收到":" · 待确认"):""
      ].filter(Boolean).join(" · ")},
    {name:"environment",ttlMs:150000,
      describe:v=>v.co2_ppm+" ppm · "+v.temperature_c+" °C · "+v.humidity_pct+"%"},
    {name:"user",ttlMs:12*3600000,
      describe:(v,id)=>id==="presence"?(v.status==="home"?"在家":"离家"):"—"},
    {name:"guitar",ttlMs:4*3600000,describe:v=>v.connected?"蓝牙已连接":"蓝牙已断开"}
  ],
  describe:(key,value)=>key.startsWith("episode.")?value.reason:undefined
};
