import { useState } from "preact/hooks";
import { api, enc } from "../api.ts";
import { Btn, Err, useLoad } from "../ui.tsx";

const labels:Record<string,string>={running:"执行中",completed:"本轮结束",interrupted:"已中断",
  needs_review:"待核对",failed:"失败",cancelled:"已取消",confirmed:"有回执",pending:"未收到回执",unknown:"结果未知"};

export function ContinuityPanel({agent,session,busy,onChange}:{agent:string;session:string;busy:boolean;onChange:()=>void}){
  const base="/agents/"+enc(agent)+"/continuity";
  const [selected,select]=useState("");
  const [text,write]=useState("");
  const [data,reload,error]=useLoad(()=>api<any>(base+"?session="+enc(session)+"&run="+enc(selected)),[base,session,selected]);
  const post=async(body:object)=>{
    await api(base,{body:{...body,session}});
    await reload();
    onChange();
  };
  const runs:any[]=data?.runs??[];
  const row=runs.find(r=>r.id===selected);
  const recover=row&&row.trusted&&row.purpose==="chat"&&row.id===runs[0]?.id&&["failed","interrupted","needs_review"].includes(row.status);
  const verified=row?.trusted&&row.status==="completed"&&data?.detail?.actions.some((a:any)=>a.status==="confirmed");
  return <div style={{padding:"8px 12px",maxHeight:"38vh",overflow:"auto"}}>
    <Err msg={error}/>
    <div class="actions">
      <select value={selected} onChange={e=>select(e.currentTarget.value)}>
        <option value="">选择最近一次运行查看回执</option>
        {runs.map(r=><option key={r.id} value={r.id}>{new Date(r.started).toLocaleString()} · {labels[r.status]} · {r.purpose}</option>)}
      </select>
      <Btn small onClick={reload}>刷新</Btn>
    </div>
    {row&&<div>
      {data?.detail?.actions.map((a:any)=><div key={a.call}>{a.name} · {labels[a.status]}</div>)}
      {recover?<p>仅用已有记录整理进度，不调用工具。结果未知的操作请先核对。
        <Btn small disabled={busy} onClick={()=>post({op:"recover",run:row.id})}>整理中断进度</Btn></p>:null}
    </div>}
    <p class="muted">仅供本会话的主人对话参考。阶段目标保留 30 天，经历保留 90 天。请核实工具结果后再保存经历。</p>
    <textarea rows={2} maxLength={400} value={text} style={{width:"100%"}} placeholder="输入阶段目标或已核实的经历" onInput={e=>write(e.currentTarget.value)}/>
    <div class="actions">
      <Btn small disabled={!text.trim()} onClick={async()=>{await post({op:"remember",kind:"goal",text});write("");}}>保存目标</Btn>
      <Btn small disabled={!text.trim()||!verified} onClick={async()=>{await post({op:"remember",kind:"experience",text,run:selected});write("");}}>关联本次运行保存经历</Btn>
    </div>
    {data?.memories.map((m:any)=><p key={m.id}>{m.kind==="goal"?"目标":"经历"} · {m.body}　{m.expires<=Date.now()?"已到期":
      <Btn small onClick={()=>post({op:"enable",id:m.id,enabled:!m.enabled})}>{m.enabled?"停用":"恢复"}</Btn>}</p>)}
  </div>;
}
