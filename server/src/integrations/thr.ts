import type { WorldStore } from "../world/store.ts";

/** Legacy THR wake adapter. Only recognize an explicit prefix from a known service. */
export function thrWake(s:WorldStore,server:string,prompt:string,id:string){
  if (!/^thr30ii(?:-mcp)?$/i.test(server) || !/^THR (蓝牙连接成功，开始练习|蓝牙已断开，练习结束)。/.test(prompt)) return;
  const connected=prompt.startsWith("THR 蓝牙连接成功");
  s.put("guitar."+server,{connected},server,4*3600000);
  s.emit(connected?"guitar.connected":"guitar.disconnected",server,"蓝牙连接状态，不推算演奏时长",id);
}
