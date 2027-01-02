import { useState } from "preact/hooks";
import { api, ago, fmtTime } from "../api.ts";
import { Badge, Btn, Card, Empty, Err, Field, Input, Select, Toggle, toast, useInterval, useLoad } from "../ui.tsx";

const stamp = (ms:number) => fmtTime(ms / 1000);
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
function describe(f:any) {
  const v=f.value;
  if(f.key.startsWith("device.")) return [
    v.trusted?"受信":"未受信", v.usb===null?"供电未知":v.usb?"USB":"无 USB",
    v.battery==null?"电量未知":v.battery+"%", v.sleeping?"息屏":"唤醒",
    v.desired?"充电策略 "+v.desired+(v.received?" · 已收到":" · 待确认"):""
  ].filter(Boolean).join(" · ");
  if(f.key.startsWith("environment.")) return v.co2_ppm+" ppm · "+v.temperature_c+" °C · "+v.humidity_pct+"%";
  if(f.key==="user.presence") return v.status==="home"?"在家":"离家";
  if(f.key.startsWith("guitar.")) return v.connected?"蓝牙已连接":"蓝牙已断开";
  return v.reason || "—";
}

function Rules({data, reload}:{data:any;reload:()=>Promise<void>}){
  const [r,set]=useState(data.rules);
  const update=(k:string,v:any)=>set({...r,[k]:v});
  const toggle=(k:string,label:string)=><Toggle checked={r[k]} label={label} onChange={v=>update(k,v)}/>;
  const num=(k:string,label:string)=><Field label={label}><Input type="number" value={r[k]} onInput={v=>update(k,v===""?"":Number(v))}/></Field>;
  return <Card title="主动提醒" actions={<Btn onClick={async()=>{
    await api("/world",{body:r}); toast("已保存，新样本将按新策略判断"); await reload();
  }}>保存策略</Btn>}>
    <div style={{display:"flex",gap:16,alignItems:"center",flexWrap:"wrap"}}>
      <Select<string> value={r.mode} onChange={v=>update("mode",v)} options={[["off","关闭"],["observe","仅观察"],["speak","允许原设备播报"]]}/>
      {toggle("air","CO₂ 持续偏高")}{toggle("battery","电池电量低")}
      {toggle("requireHome","仅确认在家时")}{toggle("deferGuitar","音箱连接时暂缓")}
    </div>
    <p class="muted">仅观察会记录判断，既不调用模型也不播报。启用后仅在受信设备上提醒，对话中、已离家或息屏时暂缓。原有闹钟、MCP 唤醒与明确通知不受此开关影响。</p>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(146px,1fr))",gap:12}}>
      {num("ppm","CO₂ 阈值 (ppm)")}{num("minutes","持续分钟数")}{num("low","低电量 (%)")}
      {num("quietStart","静音开始 (0–23)")}{num("quietEnd","静音结束 (0–23)")}
      {num("cooldown","冷却分钟数")}{num("hourly","每小时最多提醒")}
    </div>
    <small class="muted">按服务端时间判断，当前 {data.hour} 时。起止相同则全天不静音。低电量需持续 1 分钟且未接 USB。同一次持续异常只尝试提醒一次。</small>
  </Card>;
}

export function WorldPage(){
  const [data,reload,error]=useLoad(()=>api<any>("/world"));
  useInterval(reload,10000);
  const [filter,setFilter]=useState("important");
  const [trace,select]=useState("");
  const events=(data?.events??[]).filter((e:any)=>trace?e.trace===trace||e.id===trace:
    filter==="all"||(filter==="important"?e.kind!=="device.sample":e.kind.startsWith(filter)));
  return <>
    <Err msg={error}/>
    {data&&<>
      <Rules key={JSON.stringify(data.rules)} data={data} reload={reload}/>
      <Card title="当前状态" actions={<Btn small kind="ghost" onClick={reload}>刷新</Btn>}>
        {!data.states.length?<Empty>等待传感器或设备心跳</Empty>:<div style={{overflowX:"auto"}}><table>
          <thead><tr><th>状态</th><th>最近观测</th><th>来源</th><th>有效性</th><th>更新时间</th></tr></thead>
          <tbody>{data.states.map((f:any)=><tr key={f.key}><td>{f.key}</td><td>{describe(f)}</td><td>{f.source}</td>
            <td><Badge s={f.stale?"stopped":"online"} text={f.stale?"过期":"有效"}/></td>
            <td title={"接收 "+stamp(f.received)+" · 到期 "+stamp(f.expires)+" · 版本 "+f.revision+" · 可信度 "+f.confidence}>{stamp(f.observed)}</td></tr>)}</tbody>
        </table></div>}
      </Card>
      {!!data.pending.length&&<Card title="MCP 待处理">{data.pending.map((j:any)=><p key={j.id}>{j.server} → {j.agent}　{j.status==="running"?"执行中":"排队中"}　{ago(Math.max(0,(Date.now()-j.at)/1000))}</p>)}</Card>}
      <Card title="最近事件" actions={trace?<Btn small onClick={()=>select("")}>退出关联查看</Btn>:
        <Select<string> value={filter} onChange={setFilter} options={[["important","隐藏常规采样"],["attention.","主动判断"],["wake.","MCP 唤醒"],["all","全部"]]}/>}>
        {!events.length?<Empty>暂无相应事件</Empty>:<div style={{overflowX:"auto"}}><table>
          <thead><tr><th>时间</th><th>来源</th><th>事件</th><th>原因与结果</th><th/></tr></thead>
          <tbody>{events.map((e:any)=><tr key={e.id}><td>{stamp(e.at)}</td><td>{e.source}</td>
            <td title={e.kind}>{labels[e.kind]??e.kind}</td><td>{e.reason||"—"}</td>
            <td>{!trace&&e.trace&&<Btn small kind="ghost" onClick={()=>select(e.trace)}>关联</Btn>}</td></tr>)}</tbody>
        </table></div>}
      </Card>
    </>}
  </>;
}
