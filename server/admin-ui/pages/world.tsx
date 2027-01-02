import { useState } from "preact/hooks";
import { api, ago, fmtTime } from "../api.ts";
import { Badge, Btn, Card, Empty, Err, Field, Input, Select, Toggle, toast, useInterval, useLoad } from "../ui.tsx";

const stamp = (ms:number) => fmtTime(ms / 1000);
function Rules({data, reload}:{data:any;reload:()=>Promise<void>}){
  const [r,set]=useState(data.rules);
  const update=(k:string,v:any)=>set({...r,[k]:v});
  const fields: Array<{key:string;label:string;initial:number|boolean;min?:number;max?:number}>=data.fields;
  return <Card title="主动行为" actions={<Btn onClick={async()=>{
    await api("/world",{body:r}); toast("已保存，后续事件将按新策略判断"); await reload();
  }}>保存策略</Btn>}>
    <div style={{display:"flex",gap:16,alignItems:"center",flexWrap:"wrap"}}>
      <Select<string> value={r.mode} onChange={v=>update("mode",v)} options={[["off","关闭"],["observe","仅观察"],["active","开启主动行为"]]}/>
      {fields.filter(f=>typeof f.initial==="boolean").map(f=>
        <Toggle key={f.key} checked={r[f.key]} label={f.label} onChange={v=>update(f.key,v)}/>)}
    </div>
    <p class="muted">仅观察会记录判断，不执行动作。开启后，符合条件的行为通过各自配置的渠道投递。此处仅管理已注册的主动行为。</p>
    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(146px,1fr))",gap:12}}>
      {fields.filter(f=>typeof f.initial==="number").map(f=>
        <Field key={f.key} label={f.label} hint={f.min+" – "+f.max}>
          <Input type="number" value={r[f.key]} onInput={v=>update(f.key,v===""?"":Number(v))}/>
        </Field>)}
    </div>
    <small class="muted">按服务端时间判断，当前 {data.hour} 时。起止相同则全天不静音。同一持续事件只尝试投递一次。</small>
  </Card>;
}

export function WorldPage(){
  const [data,reload,error]=useLoad(()=>api<any>("/world"));
  useInterval(reload,10000);
  const [filter,setFilter]=useState("important");
  const [trace,select]=useState("");
  const events=(data?.events??[]).filter((e:any)=>trace?e.trace===trace||e.id===trace||e.correlationId===trace:
    e.status==="failed"&&filter==="important"||filter==="all"||(filter==="important"?!data.quietEvents.includes(e.kind):e.kind.startsWith(filter)));
  return <>
    <Err msg={error}/>
    {data&&<>
      <Rules key={JSON.stringify(data.rules)} data={data} reload={reload}/>
      <Card title="当前状态" actions={<Btn small kind="ghost" onClick={reload}>刷新</Btn>}>
        {!data.states.length?<Empty>等待状态更新</Empty>:<div style={{overflowX:"auto"}}><table>
          <thead><tr><th>状态</th><th>最近观测</th><th>来源</th><th>有效性</th><th>更新时间</th></tr></thead>
          <tbody>{data.states.map((f:any)=><tr key={f.key}><td>{f.key}</td><td>{f.summary}</td><td>{f.source}</td>
            <td><Badge s={f.stale?"stopped":"online"} text={f.stale?"过期":"有效"}/></td>
            <td title={"接收 "+stamp(f.received)+(f.expires==null?" · 长期有效":" · 到期 "+stamp(f.expires))+" · 版本 "+f.revision+" · 可信度 "+f.confidence}>{stamp(f.observed)}</td></tr>)}</tbody>
        </table></div>}
      </Card>
      {!!data.pending.length&&<Card title="待处理事件">{data.pending.map((j:any)=><p key={j.id}>{j.server} → {j.agent}　{j.status==="running"?"执行中":"排队中"}　{ago(Math.max(0,(Date.now()-j.at)/1000))}</p>)}</Card>}
      <Card title="最近事件" actions={trace?<Btn small onClick={()=>select("")}>退出关联查看</Btn>:
        <Select<string> value={filter} onChange={setFilter} options={[["important","隐藏常规采样"],...data.eventGroups,["all","全部"]]}/>}>
        {!events.length?<Empty>暂无相应事件</Empty>:<div style={{overflowX:"auto"}}><table>
          <thead><tr><th>时间</th><th>来源</th><th>事件</th><th>原因与结果</th><th/></tr></thead>
          <tbody>{events.map((e:any)=><tr key={e.id}><td>{stamp(e.at)}</td><td>{e.source}</td>
            <td title={e.kind}>{Object.hasOwn(data.labels,e.kind)?data.labels[e.kind]:e.kind}</td><td>{e.status==="failed"&&<strong>投影失败 · </strong>}{e.reason||"—"}</td>
            <td>{!trace&&(e.trace||e.correlationId)&&<Btn small kind="ghost" onClick={()=>select(e.trace||e.correlationId)}>关联</Btn>}</td></tr>)}</tbody>
        </table></div>}
      </Card>
    </>}
  </>;
}
