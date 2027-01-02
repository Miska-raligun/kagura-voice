import {Director} from "../../src/visual/driver.ts";
import { foreground } from "../portrait/follow.ts";
import {Stage} from "../portrait/Stage.tsx";
// 会话（含网页聊天）：按 agent 浏览所有会话，任意会话都能接着聊；「新对话」开一个新的网页会话；
// 回复边生成边显示（Markdown 渲染）；可以发图片（选择 / 粘贴 / 拖进来）和文件；压缩、导出、清空上下文、删除。
// 路由：#/sessions/<agent>|<会话 key>
import { ContinuityPanel } from "./continuity.tsx";
import { useLayoutEffect, useEffect, useRef, useState } from "preact/hooks";
import { api, download, enc, fmtTime, go, money } from "../api.ts";
import { ask, Btn, Card, Empty, Err, Pop, SideList, Split, TextArea, confirmDo, toast, toastErr, useInterval, useLoad } from "../ui.tsx";
import { animatedPreset, characters } from "../../src/appearance.ts";
import { switchPreset, useSkin, TabFace, palette, source } from "../skins.tsx";
import { SpeakerLabel, Speaker, Message } from "./common.tsx";
import { renderMarkdown } from "../md.ts";
import { A2ADock } from "./a2a.tsx";

const CHANNEL: Record<string, string> = { webchat: "网页", device: "设备", system: "定时任务", a2a: "agent 通信", feishu: "飞书", qq: "QQ", onebot: "OneBot" };

/**
 * 会话从哪来。按 key 认后台的几种（heartbeat / 定时任务 / 待办 / 子任务），其余看渠道；
 * <agent>:main 是主会话（设备、主人私聊开了 owner_main 都进这里）
 */
function sourceOf(agent: string, s: { key: string; channel: string }): { group: string; label: string } {
  const rest = s.key.slice(agent.length + 1);
  if (rest === "main") return { group: "main", label: "主会话" };
  if (rest === "heartbeat") return { group: "bg", label: "heartbeat" };
  if (rest.startsWith("cron:")) return { group: "bg", label: "定时任务" };
  if (rest.startsWith("task:")) return { group: "bg", label: "待办" };
  if (rest.startsWith("sub:")) return { group: "bg", label: "子任务" };
  if (rest.startsWith("a2a:")) return { group: "bg", label: `agent 通信 · ${rest.split(":")[1]}` };
  if (s.channel === "a2a") return { group: "bg", label: "agent 通信" };
  if (["feishu", "qq", "onebot"].includes(s.channel)) return { group: "im", label: CHANNEL[s.channel] ?? s.channel };
  if (s.channel === "device") return { group: "device", label: "设备" };
  if (s.channel === "webchat") return { group: "web", label: "网页" };
  return { group: "bg", label: CHANNEL[s.channel] ?? s.channel };
}
const GROUPS: [string, string][] = [["", "全部"], ["main", "主会话"], ["web", "网页"], ["device", "设备"], ["im", "IM"], ["bg", "后台"]];

const recent = new Map<string,string>();
const scroll = new Map<string,number>();
const drafts = new Map<string,{text:string;images:Img[];files:Att[]}>();
function fresh(id:string) { return id+":webchat:"+Date.now().toString(36); }
function hidden() { try { return localStorage.getItem("kg-hide-art")==="1"; } catch { return false; } }

function AgentPicker({ agents, agent, choose }: { agents: any[]; agent: string; choose: (id:string)=>void }) {
  const [open, show] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runs, refresh] = useLoad(() => api<any[]>("/runs"));
  const trigger = useRef<HTMLButtonElement>(null);
  const name = agents.find(a => a.id===agent)?.name || agent;
  useEffect(()=>{ if(open)void refresh(); },[open]);
  useEffect(()=>{
    if(!open)return;
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"){show(false);trigger.current?.focus()}};
    window.addEventListener("keydown",escape);
    return ()=>window.removeEventListener("keydown",escape);
  },[open]);
  return <div class="cast" onFocusOut={e=>{if(e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) show(false)}}>
    <button class="agent-trigger" ref={trigger} aria-expanded={open} aria-controls="agent-drawer" onClick={()=>show(!open)}>
      <TabFace id={agent} name={name}/><strong>{name}</strong><span aria-hidden="true">⌄</span>
    </button>
    {open && <>
      <div class="cast-cover" onClick={()=>show(false)}/>
      <section id="agent-drawer" aria-label="选择智能体">
        <header>切换智能体 <small>{agents.length}</small></header>
        {agents.map(a=><button key={a.id} aria-pressed={a.id===agent} onClick={()=>{show(false);choose(a.id);trigger.current?.focus()}}>
          <TabFace id={a.id} name={a.name} portrait/>
          <span><strong>{a.name}</strong><small>{a.external?"外部 · ":""}{runs?.some(r=>r.agent===a.id)?"执行中":runs?"空闲":"状态未知"}</small></span>
          {a.id===agent&&<b aria-label="当前智能体">✓</b>}
        </button>)}
        <header>仅切换当前外观 · {name}</header>
        <div class="preset-row">
          {characters.map(id => {
            const skin = animatedPreset(id);
            return <button disabled={saving} onClick={async () => {
              show(false);
              setSaving(true);
              try { await switchPreset(agent, id); } catch (e) { toastErr(e); }
              finally { setSaving(false); }
            }}>
              <img class="kg-face" src={source(agent, skin.portrait)} alt="" />{skin.name}
            </button>;
          })}
        </div>
      </section>
    </>}
  </div>
}

import { wakeDetail } from "./health.tsx";

export function Sessions({ arg }: { arg: string }) {
  const [agents] = useLoad(()=>api<any[]>("/agents"));
  const available = (agents ?? []).filter(a=>!a.external?.terminal);
  const requestedId = arg.split("|")[0];
  const agent = (!agents || available.some(a=>a.id===requestedId)) && requestedId || available[0]?.id || "";
  useEffect(()=>{if(agent&&agents)window.dispatchEvent(new CustomEvent("kg-agent",{detail:agent}))},[agent,!!agents]);
  const wake = arg.match(/\|wake=([a-f0-9-]{36})$/)?.[1] ?? "";
  const requested = (wake ? arg.slice(0,-42) : arg).split("|").slice(1).join("|");
  const explicit = requested.startsWith(agent+":") ? requested : "";
  const [hide,setHide] = useState(hidden);
  const [drawer,open] = useState(false);
  const skin = useSkin(agent);
  const [response, setResponse] = useState<{key: string; kind: "success" | "failure"}>();
  const [mood,setMood] = useState<{id:string;state:"idle"|"think"|"speak"|"listen"|"tool"}>();
  const name = agents?.find(a=>a.id===agent)?.name || agent;
  if (agent && (explicit || !recent.has(agent))) recent.set(agent,explicit || fresh(agent));
  const key = recent.get(agent) || "";
  const state = mood?.id===key ? mood.state : "idle";
  const art = skin && source(agent,skin[state==="tool"?"think":state] || skin.portrait);
  const scene = skin && source(agent,skin.scene);
  useEffect(()=>open(false),[arg]);
  const [index, reload, err] = useLoad(async () => ({ agent, list:agent ? await api<any[]>(`/agents/${enc(agent)}/sessions`) : [] }), [agent]);
  const list = index && index.agent===agent ? index.list : [];
  // 飞书、设备、heartbeat 随时会新开会话 / 开始回复：列表每 5 秒刷新一次
  useInterval(reload, 5000);
  const [group, setGroup] = useState("");
  const shown = (list ?? []).filter((s) => !group || sourceOf(agent, s).group === group);
  const select = (id:string,k:string) => {open(false);go("sessions",id+"|"+k);};
  const newChat = () => select(agent,fresh(agent));
  return (
    <div class={"studio"+(drawer?" history-open":"")} style={skin?palette(skin):{}}>
      <div class="stage">
        <div class="switcher">
          <AgentPicker agents={available} agent={agent} choose={id=>{foreground(id); select(id,recent.get(id) || fresh(id));}}/>
          <button title="会话历史与定时任务消息" aria-expanded={drawer} onClick={()=>open(!drawer)}>历史</button>
          <button title="新对话" onClick={newChat}>＋</button>
          <button class="toggle-art" onClick={()=>{setHide(!hide);try{localStorage.setItem("kg-hide-art",hide?"0":"1");}catch{}}}>{hide?"显示":"隐藏"}立绘</button>
        </div>
        {drawer && <button class="veil" aria-label="关闭历史" onClick={()=>open(false)}/>}
        <Split left={<>
        <div class="actions"><Btn kind="primary" onClick={newChat}>＋ 新对话</Btn><Btn onClick={()=>open(false)}>关闭</Btn></div>
        <Err msg={err} />
        <div class="chips">{GROUPS.map(([g, l]) => {
          const n = g ? (list ?? []).filter((s) => sourceOf(agent, s).group === g).length : (list ?? []).length;
          return n || !g ? <a class={g === group ? "on" : ""} onClick={() => setGroup(g)}>{l}{g ? ` ${n}` : ""}</a> : null;
        })}</div>
        <SideList groups={[{ id: "all", items: shown }]} placeholder="搜索会话标题"
          match={(x: any, q) => `${x.title} ${x.key} ${sourceOf(agent, x).label}`.toLowerCase().includes(q)}
          empty={<Empty>暂无会话</Empty>}
          render={(x: any) => (
            <li class={x.key === key ? "on" : ""} onClick={() => select(agent,x.key)}>
              <b>{x.title || x.key.slice(agent.length + 1)}</b>
              <small>{sourceOf(agent, x).label} · {x.messages} 条 · {fmtTime(x.updated)}{x.busy ? " · 回复中" : ""}</small>
            </li>)} />
        {drawer && <Inbox key={agent} agent={agent} />}
      </>}>
        <Speaker.Provider value={{id:agent,name,skin}}>
          {key && <Conversation wake={wake} key={key + wake} agent={agent} name={name} skey={key} onChange={reload}
            react={kind=>setResponse({key,kind})} mood={state=>setMood({id:key,state})}/>}
        </Speaker.Provider>
      </Split>
      </div>
      {!hide && skin && (art || scene || skin.model) && <figure key={agent} class="portrait">
        {scene && <img class="scene" src={scene} alt=""/>}
        {(art || skin.model) && <Stage session response={response?.key === key ? response : undefined} key={key} id={agent} skin={skin} name={name} state={state} src={k=>source(agent,k)}/>}
        <figcaption><i>✦</i> {skin.name}</figcaption>
      </figure>}
    </div>
  );
}

/** 没选会话时：说明 + 投递到网页聊天的定时任务结果 */
function Inbox({ agent }: { agent: string }) {
  const [runs] = useLoad(() => api<any[]>("/job-runs?limit=100"));
  const inbox = (runs ?? []).filter((r) => r.delivered === "webchat" && r.agent === agent).slice(0, 10);
  return (
    <>
      {inbox.length > 0 && <Card title="定时任务消息">{inbox.map((r) => (
        <div class="msg a"><div class="who">任务 {r.job} · {fmtTime(r.started)}</div><div class="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(r.output) }} /></div>))}</Card>}
    </>
  );
}

function Activity({ agent }: {agent:string}) {
  const [data,reload] = useLoad(()=>api("/overview"));
  useInterval(reload,10000);
  const devices = data?.devices?.filter((x:any)=>x.agent===agent && x.online) ?? [];
  const runs = data?.runs?.filter((x:any)=>x.agent===agent) ?? [];
  return <div class="activity">
    {runs.map((r:any)=><a onClick={()=>go("sessions",agent+"|"+r.session)}>
      {r.stage} · {r.tool || r.purpose} · {r.secs} 秒<progress aria-label="执行中"/></a>)}
    {devices.map((x:any)=><a onClick={()=>go("devices")}>{x.name || x.id} · 在线</a>)}
    {data?.setup_needed && <a onClick={()=>go("settings","wizard")}>接入模型开始文字聊天 · 无需语音设备 →</a>}
  </div>;
}

interface LiveRun { purpose: string; channel: string; since: number; messages: any[]; partial: { thinking: string; text: string }; tools: string[]; trace?: string }
const A2A_TOOLS = new Set(["sessions_send", "sessions_spawn"]);
/** 这一轮有没有找别的 agent / 派子任务（正在调，或者已经调过） */
const usesA2A = (r: LiveRun) => r.tools.some((t) => A2A_TOOLS.has(t))
  || r.messages.some((m) => m.role === "assistant" && (m.content ?? []).some((c: any) => c.type === "toolCall" && A2A_TOOLS.has(c.name)));
const PURPOSE: Record<string, string> = { heartbeat: "heartbeat", cron: "定时任务", task: "待办", a2a: "agent 通信", sub: "子任务" };

/** 逐行读 NDJSON */
async function readLines(r: Response, on: (o: any) => void) {
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (line.trim()) on(JSON.parse(line));
    }
  }
}

/**
 * 订阅会话的实时过程（服务端 Runtime.watchLive）：不管这一轮是网页发的、飞书 / 设备来的、还是 heartbeat / 待办，
 * 打开会话就能看到思考、工具调用和结果、正在生成的回复；中途切走再回来也接得上。断了 2 秒后重连。
 */
function useLive(base: string, onEnd: (outcome?: "success" | "failure") => Promise<void>): [LiveRun | null, boolean] {
  const [run, setRun] = useState<LiveRun | null>(null);
  // 知不知道她现在忙不忙（刚打开页面、还没连上时不知道，排着的先别发）
  const [known, setKnown] = useState(false);
  const endRef = useRef(onEnd);
  endRef.current = onEnd;
  useEffect(() => {
    const ac = new AbortController();
    let cur: LiveRun | null = null;
    let raf = 0;
    const flush = () => { raf = 0; setKnown(true); setRun(cur ? { ...cur, messages: [...cur.messages], partial: { ...cur.partial }, tools: [...cur.tools] } : null); };
    const later = () => { if (!raf) raf = requestAnimationFrame(flush); };
    // 这一轮落盘了：先把历史重新拉回来再收起实时那块，免得中间空一下
    const finish = (err?: string, confirmed = false) => {
      const was = cur;
      cur = null;
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (err && !/终止/.test(err)) toast(err, "err");      // 主人自己点的「停止」不用报错
      const outcome = !confirmed || !was || /终止|取消|abort|cancel/i.test(err || "") ? undefined : err ? "failure" : "success";
      endRef.current(outcome).finally(() => { if (!cur || cur === was) flush(); });
    };
    const handle = (e: any) => {
      if (e.type === "idle") setKnown(true);
      if (e.type === "start") { cur = e.run; later(); }
      else if (e.type === "idle") { if (cur) finish(); }
      else if (e.type === "end") finish(e.error, true);
      else if (!cur) return;
      else if (e.type === "delta") { cur.partial[e.kind as "text" | "thinking"] += e.delta; later(); }
      else if (e.type === "message") { cur.messages.push(e.message); cur.partial = { thinking: "", text: "" }; later(); }
      else if (e.type === "tool") {
        if (e.running) cur.tools.push(e.name);
        else { const i = cur.tools.indexOf(e.name); if (i >= 0) cur.tools.splice(i, 1); }
        later();
      }
    };
    (async () => {
      while (!ac.signal.aborted) {
        try {
          const r = await fetch(`/api/admin${base}/live`, { signal: ac.signal });
          if (r.ok && r.body) await readLines(r, handle);
        } catch { /* 断开了，下面重连 */ }
        if (ac.signal.aborted) break;
        await new Promise((ok) => setTimeout(ok, 2000));
      }
    })();
    return () => { ac.abort(); if (raf) cancelAnimationFrame(raf); };
  }, [base]);
  return [run, known];
}

/** 删除会话；正在回复的问一句，停掉再删。返回 false = 主人不删了 */
async function removeSession(agent: string, skey: string, base: string): Promise<boolean> {
  const del = () => api(base, { method: "DELETE" }).then(() => true, (e) => { if (/正在回复/.test(e.message)) return false; throw e; });
  if (await del()) return true;
  if (!await ask("这个会话正在回复。停掉它再删除？")) return false;
  await api("/runs/cancel", { body: { key: `${agent}|${skey}` } }).catch(() => { /* 刚好说完了 */ });
  for (let i = 0; i < 20; i++) { if (await del()) return true; await new Promise((ok) => setTimeout(ok, 500)); }
  throw new Error("它还没停下来，过一会儿再删");
}

interface Queued { id: number; text: string; images: Img[]; files: Att[] }
/** 排着队的消息按会话留着：切到别的页面组件就没了，回来要接着排 / 发 */
const queues = new Map<string, Queued[]>();

function Conversation({ agent, skey, onChange, name, mood, react, wake }: { wake:string; react:(kind:"success"|"failure")=>void; name:string; mood:(v:"idle"|"think"|"listen"|"speak"|"tool")=>void; agent: string; skey: string; onChange: () => void }) {
  const base = `/agents/${enc(agent)}/sessions/${enc(skey)}`;
  const [s, reload, loadError] = useLoad(() => api(`${base}?limit=500&wake=${enc(wake)}`).catch((e) => (/没有这个会话/.test(e.message) ? { messages: [], fresh: true } : Promise.reject(e))), [agent, skey]);
  const [agents] = useLoad(() => api<any[]>("/agents"));
  const isExternal = !!agents?.find((a) => a.id === agent)?.external;
  const cancelled = useRef(false);
  const [run, known] = useLive(base, async outcome => {
    if (outcome && !cancelled.current) react(outcome);
    cancelled.current = false;
    await reload(); setPending(null); onChange();
  });
  // 刚发出去、这一轮还没开始（排队 / 整理上下文）时先把自己说的话摆上
  const [pending, setPending] = useState<any>(null);
  const [sending, setSending] = useState(false);
  const [showOld, setShowOld] = useState(false);
  const [showRuns,toggleRuns]=useState(false);
  const box = useRef<HTMLDivElement>(null);
  // 这一轮她找了别的 agent：底部弹出实时的 Agent 通信动画（这一轮结束后留着，等主人关；同一串调用的后续轮次接着用这个）
  const [dock, setDock] = useState<{ trace: string; live: boolean } | null>(null);
  const [dockClosed, setDockClosed] = useState("");
  const [dockSmall, setDockSmall] = useState(false);
  useEffect(() => {
    if (run?.trace && usesA2A(run) && dockClosed !== run.trace) setDock({ trace: run.trace, live: true });
    else if (!run) setDock((d) => (d && d.live ? { ...d, live: false } : d));
  }, [run]);
  // 只在本来就停在最底下时跟着滚：往上翻看之前的消息 / 详情图标时，生成中每来一个字都把人拽回底部，图标从鼠标下溜走、详情一直闪
  const stick = useRef(!scroll.has(skey));
  useLayoutEffect(() => {
    if(box.current && scroll.has(skey)) box.current.scrollTop=scroll.get(skey)!;
  }, [!!s]);
  const director=useRef(new Director(agent,skey)),sequence=useRef(0);
  useEffect(()=>{
    const type=run?.tools.length?"tool":run?.partial.text?"speak":run||sending?"think":"idle";
    const now=performance.now(),d=director.current;
    d.push({agentId:agent,sessionKey:skey,runId:String(run?.since||""),seq:++sequence.current,source:"session",type},now);
    if(type==="think"&&d.at(now)==="idle"){
      const timer=setTimeout(()=>mood("think"),150);
      return ()=>clearTimeout(timer)
    }
    mood(type)
  },[run?.since,!!run?.partial.text,!!run?.tools.length,sending]);
  useEffect(() => {
    const el = box.current;
    // 鼠标正停在某个详情图标上 / 详情固定着：先别滚
    if (el && stick.current && !el.querySelector(".pop:hover, .pop.open")) el.scrollTo(0, el.scrollHeight);
  }, [s, run, pending]);

  /** 没发出去的那条：放回输入框 */
  const [back, setBack] = useState<{ text: string; images: Img[]; files: Att[] } | null>(null);
  const send = async (text: string, images: Img[], files: Att[], resumeFrom?: number) => {
    stick.current = true;
    let taken = false;
    setPending({ role: "user", content: [...images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })), ...(text ? [{ type: "text", text }] : []),
      ...files.map((f) => ({ type: "text", text: `[附件 ${f.name}（${(f.size / 1024).toFixed(1)}KB）]` }))] });
    cancelled.current = false;
    setSending(true);
    try {
      const r = await fetch("/api/admin/chat?stream=1", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent, session: skey, text, resumeFrom, images: images.map(({ data, mimeType }) => ({ data, mimeType })), files: files.map(({ name, b64 }) => ({ name, b64 })) }),
      });
      if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
      taken = true;
      // 过程由 useLive 显示，这里只等结果（出错由实时那边提示）
      await readLines(r, e => {
        if (resumeFrom && e.type === "error" && e.error?.startsWith("会话已变化")) toastErr(new Error(e.error));
      });
    } catch (e) { toastErr(e); if (!taken) { react("failure"); setBack({ text, images, files }); } }
    setSending(false); setPending(null);
    reload(); onChange();
  };

  // 排队：她还在回复（网页发的、飞书 / 设备来的都算）时发的消息先排在页面上，这一轮结束后按顺序发出；排着的能撤回。
  // 排在页面上而不是直接丢给服务端排队，是为了能撤回、能看见
  const qkey = `${agent}|${skey}`;
  const [queue, setQ] = useState<Queued[]>(() => queues.get(qkey) ?? []);
  const setQueue = (f: Queued[] | ((q: Queued[]) => Queued[])) => {
    const next = typeof f === "function" ? f(queues.get(qkey) ?? []) : f;
    if (next.length) queues.set(qkey, next); else queues.delete(qkey);
    setQ(next);
  };
  const busyNow = sending || !!run;
  useEffect(() => { setQ(queues.get(qkey) ?? []); }, [qkey]);
  useEffect(() => {
    if (busyNow || !known || !queue.length) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    send(next.text, next.images, next.files);
  }, [busyNow, known, queue]);
  const enqueue = (text: string, images: Img[], files: Att[], front = false) => {
    const item = { id: Date.now() + Math.random(), text, images, files };
    if (!busyNow && !queue.length) send(text, images, files);
    else setQueue((q) => (front ? [item, ...q] : [...q, item]));
  };
  /** 终止正在跑的这一轮（问题和已经说出口的部分服务端会照样记下、注明被打断） */
  const stop = async () => {
    cancelled.current = true;
    try { await api("/runs/cancel", { body: { key: `${agent}|${skey}` } }); }
    catch (e: any) { cancelled.current = false; if (!/已经结束/.test(String(e?.message))) toastErr(e); }
  };

  if (!s) return loadError ? <Err msg={loadError}/> : <div class="muted">加载中…</div>;
  const msgs = (s.messages ?? []).filter((m: any) => !m.compacted || showOld);
  const tail = msgs.at(-1);
  const old = (s.messages ?? []).length - msgs.length;
  // 系统事件（压缩等）按时间穿插：已压缩的消息隐藏时，早于第一条可见消息的事件也不显示
  const events: any[] = (s.events ?? []).filter((e: any) => showOld || !msgs.length || e.ts >= msgs[0].ts || !old);
  const evs = placeEvents(events, msgs);
  return (
    <Card class={`chat ${dock ? "withdock" : ""} ${dock && dockSmall ? "docksmall" : ""}`} title={s.fresh ? "新对话" : `${sourceOf(agent, { key: skey, channel: s.channel ?? "" }).label} · ${s.title || skey.slice(agent.length + 1)}`} actions={!s.fresh && <>
      {!isExternal && <Btn small onClick={()=>toggleRuns(!showRuns)}>{showRuns?"收起进度":"进度与记忆"}</Btn>}
      {!isExternal && <Btn small onClick={async () => { const r = await api(`${base}/compact`, { body: {} }); toast(r.compacted ? "已压缩" : "太短了，不用压缩"); reload(); }}>压缩</Btn>}
      <Btn small onClick={() => download(`${skey.replace(/:/g, "_")}.json`, JSON.stringify(s, null, 2))}>导出</Btn>
      <Btn small onClick={confirmDo("清空上下文？历史记录保留。", async () => { await api(`${base}/reset`, { body: {} }); toast("已清空上下文"); reload(); })}>清空上下文</Btn>
      <Btn small kind="danger" onClick={confirmDo("永久删除此会话的全部记录？", async () => {
        try { if (!(await removeSession(agent, skey, base))) return; recent.set(agent,fresh(agent)); drafts.delete(skey); scroll.delete(skey); toast("已删除"); onChange(); go("sessions", agent); } catch (e) { toastErr(e); }
      })}>删除</Btn></>}>
      {!s.fresh && !isExternal && showRuns && <ContinuityPanel key={agent+"|"+skey} agent={agent} session={skey} busy={busyNow} onChange={()=>{void reload();onChange();}}/>}
      {!!s.wakes?.length && <details open={!!wake || !msgs.length} style={{maxHeight:"35vh",overflow:"auto"}}>
        <summary>唤醒记录 · {s.wakes.length}</summary>
        {s.wakes.map((e:any) => <p>{new Date(e.ts*1000).toLocaleString()} · {e.ms} ms · {wakeDetail(e.detail ?? {})}</p>)}
      </details>}
      {s.summary && <details class="summary"><summary><b>较早对话的摘要</b></summary><div>{s.summary}</div></details>}
      <div class="msgs" ref={box} onScroll={(e) => { const el = e.currentTarget as HTMLDivElement; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60; if(stick.current)scroll.delete(skey);else scroll.set(skey,el.scrollTop); }}>
        {old > 0 && <a class="muted small" onClick={() => setShowOld(true)}>还有 {old} 条已清空 / 已压缩的记录</a>}
        {!msgs.length && !s.wakes?.length && !run && !pending && <div class="hello"><h1>{["凌晨好","早上好","下午好","晚上好"][Math.floor(new Date().getHours()/6)]}，<br/>{name} 在这里。<i>✦</i></h1>
          <p>今天想做点什么？</p><small>支持粘贴或拖入图片与文件</small><Activity agent={agent}/></div>}
        {evs.lead.length > 0 && <div class="turnmeta"><CompactPop events={evs.lead} /></div>}
        {msgs.map((m: any, i: number) => <>
          <Message m={m} agent={agent} />
          {m.msg?.role === "assistant" && turnEnds(msgs, i) && <TurnMeta msgs={msgs} end={i} events={evs.at.get(i) ?? []} />}
        </>)}
        {tail?.msg?.kctx?.unconfirmed?.length > 0 && !tail.compacted && !busyNow &&
          <div class="turnmeta over small">请先核对 {tail.msg.kctx.unconfirmed.join("、")} 的实际结果，再发送下一条消息。</div>}
        {tail?.msg?.kctx?.resumable && !tail.compacted && !isExternal && !busyNow && !queue.length &&
          <div class="turnmeta"><Btn small disabled={!known} onClick={() => send(
            "请接着上一轮未完成的请求继续。先核对已有工具结果，不重复已完成的操作，结果不明的外部操作先向我确认。", [], [], tail.id
          )}>继续这一轮</Btn></div>}
        {evs.tail.length > 0 && <div class="turnmeta"><CompactPop events={evs.tail} /></div>}
        {pending && !run?.messages.length && <>
          <Message m={{ msg: pending }} agent={agent} />
          <div class="msg a"><div class="who"><SpeakerLabel/> <small class="muted">{run ? "整理上下文…" : "排队中…"}</small></div></div>
        </>}
        {run && (run.messages.length > 0 || !pending) && <>
          {run.channel !== "webchat" || PURPOSE[run.purpose] ? <div class="muted small">— {PURPOSE[run.purpose] ?? CHANNEL[run.channel] ?? run.channel} 发起的一轮，进行中 —</div> : null}
          {run.messages.map((m) => <Message m={{ msg: m }} agent={agent} />)}
          <div class="msg a">
            <div class="who"><SpeakerLabel/> <small class="muted">{run.tools.length ? "执行工具…" : run.partial.text ? "回复中…" : !run.messages.length ? "整理上下文…" : "思考中…"}</small></div>
            {run.partial.thinking && <details class="think" open><summary>思考</summary>{run.partial.thinking}</details>}
            {run.tools.map((t) => <div class="tool">🔧 <code>{t}</code> <span class="muted">执行中…</span></div>)}
            {run.partial.text && <div class="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(run.partial.text) }} />}
          </div>
        </>}
        {queue.map((q) => (
          <div class="queued">
            <Message m={{ msg: { role: "user", content: [...q.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })), ...(q.text ? [{ type: "text", text: q.text }] : []),
              ...q.files.map((f) => ({ type: "text", text: `[附件 ${f.name}]` }))] } }} agent={agent} />
            <div class="qbar muted small">排队中，这一轮说完就发 · <a onClick={() => setQueue((x) => x.filter((y) => y.id !== q.id))}>撤回</a></div>
          </div>))}
      </div>
      {dock && <A2ADock key={dock.trace} trace={dock.trace} live={dock.live} onClose={() => { setDockClosed(dock.trace); setDock(null); setDockSmall(false); }} onSmall={setDockSmall} />}
      <Composer skey={skey} focus={v=>{if(!busyNow)mood(v?"listen":"idle");}} busy={busyNow} back={back} onSend={(t, im, f) => enqueue(t, im, f)}
        onInterrupt={(t, im, f) => { enqueue(t, im, f, true); void stop(); }} onStop={stop} />
    </Card>
  );
}

/**
 * 压缩等系统事件挂到哪一轮：发生在某一轮结束之后（下一轮开始之前）就挂在那一轮的图标上；
 * 比第一轮还早的放最上面，最后一轮没结束（出错 / 没回复）之后的放最下面
 */
function placeEvents(events: any[], msgs: any[]) {
  const ends = msgs.map((m, i) => (m.msg?.role === "assistant" && turnEnds(msgs, i) ? i : -1)).filter((i) => i >= 0);
  const at = new Map<number, any[]>();
  const lead: any[] = [], tail: any[] = [];
  for (const e of events) {
    let owner = -1;
    for (const i of ends) if (msgs[i].ts <= e.ts) owner = i;
    if (owner < 0) { lead.push(e); continue; }
    const nextUser = msgs.findIndex((m, j) => j > owner && m.msg?.role === "user");
    const lastEnd = ends.at(-1)!;
    if (owner === lastEnd && nextUser >= 0 && msgs[nextUser].ts <= e.ts) { tail.push(e); continue; }
    at.set(owner, [...(at.get(owner) ?? []), e]);
  }
  return { at, lead, tail };
}

const SCENE: Record<string, string> = { owner: "主人对话", guest: "群聊 / 陌生人", heartbeat: "heartbeat", cron: "定时任务", task: "待办", sub: "子任务", a2a: "agent 间对话" };
const TRIGGER: Record<string, string> = { before: "回复前（历史超过阈值）", background: "回复后在后台预先压缩", overflow: "服务商报上下文超长", manual: "手动" };
const TARGET: Record<string, string> = { user: "USER.md", long: "MEMORY.md", daily: "今天的笔记" };
const fileLabel = (f: string) => (f === "daily" ? "每日笔记" : f.replace(".md", ""));

/** 这条助手消息之后到下一条用户消息之间没有别的助手消息 = 这一轮的最后一条 */
function turnEnds(msgs: any[], i: number) {
  for (let j = i + 1; j < msgs.length; j++) {
    const r = msgs[j].msg?.role;
    if (r === "user") return true;
    if (r === "assistant") return false;
  }
  return true;
}

const k = (n: number) => (n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));

/** 每轮回复下面的小图标：ⓘ 这一轮的上下文和 token，🗜 这一轮之后发生的压缩。鼠标放上去看，点一下固定 */
function TurnMeta({ msgs, end, events }: { msgs: any[]; end: number; events: any[] }) {
  const info = turnInfo(msgs, end);
  if (!info && !events.length) return null;
  return (
    <div class="turnmeta">
      {info && <Pop icon={info.guard ? "⚠" : "ⓘ"} class={info.guard ? "bad" : ""} tip={info.tip}>{info.body}</Pop>}
      {events.length > 0 && <CompactPop events={events} />}
    </div>
  );
}

/**
 * 一轮的详情：系统层放进上下文的东西（场景、人设文件、近况、摘要、自动回忆、截短的旧工具结果、单轮上限）
 * 和 token（服务商报的输入 / 缓存读写 / 输出 / 思考 / 费用，以及按字数估算的上下文构成）
 */
function turnInfo(msgs: any[], end: number) {
  let start = end;
  while (start > 0 && msgs[start - 1].msg?.role !== "user") start--;
  const calls = msgs.slice(start, end + 1).filter((m) => m.msg?.role === "assistant" && m.msg.usage);
  const sum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 };
  for (const c of calls) {
    const u = c.msg.usage;
    sum.input += u.input ?? 0; sum.output += u.output ?? 0; sum.cacheRead += u.cacheRead ?? 0; sum.cacheWrite += u.cacheWrite ?? 0;
    sum.reasoning += u.reasoning ?? 0; sum.cost += u.cost?.total ?? 0;
  }
  const total = sum.input + sum.output + sum.cacheRead + sum.cacheWrite;
  const c = msgs[end].msg?.kctx;
  const t = c?.trace;
  if (!total && !t) return null;              // 主动开口记进来的那种：没调模型、也没组装上下文
  const tip = [total ? `${k(total)} token` : "", sum.cost ? money(sum.cost) : "", (c?.calls ?? calls.length) > 1 ? `${c?.calls ?? calls.length} 次调用` : "",
    t ? `${t.files.length} 个人设文件` : "", c?.recall?.hits?.length ? `回忆 ${c.recall.hits.length} 条` : "",
    t?.summary ? "带较早对话摘要" : "", c?.interruption || (c?.guard ? `⚠️ ${c.guard}，已叫停` : "")].filter(Boolean).join(" · ");
  const body = <>
    {t && <>
      <h5>上下文（{SCENE[t.scene] ?? t.scene}）</h5>
      <div>人设：{t.files.map((f: any) => `${fileLabel(f.name)}（${f.mode === "toc" ? "目录" : `${f.chars} 字${f.clipped ? "，超上限已截断" : ""}`}）`).join("、") || "无"}</div>
      {t.notLoaded?.length > 0 && <div>没加载：{t.notLoaded.map(fileLabel).join("、")}（需要时她自己读）</div>}
      {t.daily > 0 && <div>今昨笔记：{t.daily} 字{t.dailyTotal > t.daily ? `（两天共 ${t.dailyTotal} 字，只带最近的、不带后台流水）` : ""}</div>}
      <div>近况：{c.recent?.items ? `${c.recent.items} 条，${c.recent.chars} 字` : "无"}</div>
      <div>较早对话摘要：{t.summary ? `${t.summary} 字` : "无"}</div>
      <div>自动回忆：{c.recall?.hits?.length ? `${c.recall.hits.length} 条（${c.recall.ms}ms）` : c.recall?.why || "没检索"}</div>
      {c.recall?.hits?.map((h: string) => <div class="hit">· {h}</div>)}
      <div>工具 {c.toolCount ?? "?"} 个{c.deferred?.length ? `（还有 ${c.deferred.length} 组没摆出来：${c.deferred.join("、")}，她要用时自己加载）` : ""} · 技能 {t.skills} 个 · 可联系的 agent {t.peers} 个</div>
      {c.pruned > 0 && <div>之前几轮的工具结果有 {c.pruned} 条截短后放进上下文（库里存全文）</div>}
      {c.limit && <div>压缩阈值：历史超过 {k(c.limit)} token 时压缩</div>}
      {c.interruption ? <div class="over">{c.interruption}</div> : c.guard && <div class="over">单轮上限：{c.guard}</div>}
      {!!c.thinkingChars && <div>思考流累计 {c.thinkingChars} 字，Token 仅含服务商已返回的用量</div>}
      {c.a2a && <div><a onClick={() => go("a2a", c.a2a)}>看这一轮的 Agent 通信 →</a></div>}
    </>}
    {total > 0 && <>
      <h5>Token</h5>
      <div>输入 {k(sum.input)} · 缓存读 {k(sum.cacheRead)} · 缓存写 {k(sum.cacheWrite)} · 输出 {k(sum.output)}{sum.reasoning ? `（思考 ${k(sum.reasoning)}）` : ""}{sum.cost ? ` · ${money(sum.cost)}` : ""}</div>
      {c?.reasoningLimited && <div>已触发纯思考保护，合计包含上次推理已返回的用量。</div>}
      {c && <div>上下文 ≈ 系统提示 {k(c.sys)} + 工具定义 {k(c.tools)} + 历史 {k(c.hist)} = {k(c.sys + c.tools + c.hist)}（窗口 {k(c.win)}）</div>}
      {calls.length > 1 && <table>
        <thead><tr><th>#</th><th>输入</th><th>缓存读</th><th>缓存写</th><th>输出</th><th>费用</th></tr></thead>
        <tbody>{calls.map((x, i) => { const u = x.msg.usage; return (
          <tr><td>{i + 1}</td><td>{k(u.input ?? 0)}</td><td>{k(u.cacheRead ?? 0)}</td><td>{k(u.cacheWrite ?? 0)}</td><td>{k(u.output ?? 0)}{u.reasoning ? `（思考 ${k(u.reasoning)}）` : ""}</td><td>{money(u.cost?.total)}</td></tr>); })}</tbody>
      </table>}
    </>}
  </>;
  return { tip, body, guard: !!(c?.guard || c?.interruption) };
}

/** 压缩事件的图标：为什么压、压了多少、剩多少、顺手记了什么；失败的标红 */
function CompactPop({ events }: { events: any[] }) {
  const failed = events.filter((e) => e.kind === "compact_failed");
  const ok = events.filter((e) => e.kind === "compact");
  const last = ok.at(-1)?.data;
  const tip = [ok.length ? `压缩 ${ok.reduce((n, e) => n + (e.data?.messages ?? 0), 0)} 条 → 摘要 ${last?.summary ?? 0} 字${ok.some((e) => e.data?.remembered?.length) ? "，记下了记忆" : ""}` : "",
    failed.length ? `压缩失败 ${failed.length} 次` : ""].filter(Boolean).join(" · ");
  return (
    <Pop icon="🗜" class={failed.length && !ok.length ? "bad" : ""} tip={tip}>
      {events.map((e) => {
        const d = e.data ?? {};
        const time = new Date(e.ts * 1000).toLocaleString("zh-CN", { hour12: false });
        if (e.kind === "compact_failed") return <><h5 class="over">压缩失败 · {time}</h5><div>{TRIGGER[d.trigger] ?? d.trigger}：{d.error}</div></>;
        return <>
          <h5>压缩 · {time}</h5>
          <div>原因：{TRIGGER[d.trigger] ?? d.trigger}{d.size ? `（历史约 ${k(d.size)} token，阈值 ${k(d.limit ?? 0)}）` : ""}</div>
          <div>压掉 {d.messages} 条（约 {k(d.oldTokens ?? 0)} token）→ 摘要 {d.summary} 字；留下最近 {d.kept} 条（约 {k(d.keptTokens ?? 0)} token）</div>
          <div>摘要模型 {d.model}，分 {d.chunks} 段{d.failed ? `，${d.failed} 段没总结成（只留了用户说过的话）` : ""}，用时 {(d.ms / 1000).toFixed(1)} 秒</div>
          {d.refs !== undefined && <div>{d.refs ? `摘要里注了 ${d.refs} 处原话出处（她能按编号翻回原文）` : "摘要没注原话出处（摘要模型没照做；她还能按关键词搜原文）"}</div>}
          {d.remembered?.map((r: any) => <div class="hit">· 记进 {TARGET[r.target] ?? r.target}：{r.text}</div>)}
        </>;
      })}
    </Pop>
  );
}

interface Img { data: string; mimeType: string; name: string }
interface Att { name: string; b64: string; size: number }

function b64(buf: ArrayBuffer) {
  let out = "";
  const u = new Uint8Array(buf);
  for (let i = 0; i < u.length; i += 0x8000) out += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(out);
}

/** 大图先压一下（长边 1600、JPEG），省 token 也省上传；尺寸和体积都不大的原样发 */
async function toImg(file: File): Promise<Img> {
  const bmp = await createImageBitmap(file);
  if (file.size < 700 * 1024 && Math.max(bmp.width, bmp.height) <= 1600 && /png|jpe?g|webp|gif/.test(file.type)) {
    return { data: b64(await file.arrayBuffer()), mimeType: file.type, name: file.name };
  }
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  c.getContext("2d")!.drawImage(bmp, 0, 0, c.width, c.height);
  const blob: Blob = await new Promise((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.85));
  return { data: b64(await blob.arrayBuffer()), mimeType: "image/jpeg", name: file.name };
}

type SendFn = (text: string, images: Img[], files: Att[]) => void;
/** 输入框。她在回复时：Enter / 「排队发送」先排着；「停止并发送」打断这一轮立刻发；没打字时「停止」只打断 */
function Composer({ skey, focus, busy, back, onSend, onInterrupt, onStop }: { skey:string; focus:(v:boolean)=>void; busy: boolean; back: { text: string; images: Img[]; files: Att[] } | null; onSend: SendFn; onInterrupt: SendFn; onStop: () => void }) {
  const [text, setText] = useState(drafts.get(skey)?.text ?? "");
  const [images, setImages] = useState<Img[]>(drafts.get(skey)?.images ?? []);
  const [files, setFiles] = useState<Att[]>(drafts.get(skey)?.files ?? []);
  useLayoutEffect(()=>{
    if(text || images.length || files.length) drafts.set(skey,{text,images,files});
    else drafts.delete(skey);
  },[text,images,files]);
  const [drag, setDrag] = useState(false);
  // 没发出去的放回来（这期间又写了别的就接在后面）
  useEffect(() => {
    if (!back) return;
    setText((t) => (t ? `${t}\n${back.text}` : back.text)); setImages((x) => [...x, ...back.images]); setFiles((x) => [...x, ...back.files]);
  }, [back]);
  const add = async (list: File[]) => {
    for (const f of list) {
      try {
        if (f.type.startsWith("image/")) { const im = await toImg(f); setImages((x) => [...x, im].slice(0, 6)); }
        else if (f.size > 20 * 1024 * 1024) toast(`${f.name} 太大（上限 20MB）`, "err");
        else { const a: Att = { name: f.name, b64: b64(await f.arrayBuffer()), size: f.size }; setFiles((x) => [...x, a]); }
      } catch (e) { toastErr(e); }
    }
  };
  const empty = !text.trim() && !images.length && !files.length;
  const submit = (interrupt = false) => {
    if (empty) return;
    (interrupt ? onInterrupt : onSend)(text.trim(), images, files);
    setText(""); setImages([]); setFiles([]);
  };
  return (
    <div class={`composer2 ${drag ? "drag" : ""}`}
      onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
      onDrop={(e) => { e.preventDefault(); setDrag(false); add([...(e.dataTransfer?.files ?? [])]); }}>
      {(images.length > 0 || files.length > 0) && <div class="attach">
        {images.map((im, i) => <span class="chip"><img src={`data:${im.mimeType};base64,${im.data}`} /><a onClick={() => setImages(images.filter((_, j) => j !== i))}>×</a></span>)}
        {files.map((f, i) => <span class="chip">📎 {f.name} <small class="muted">{(f.size / 1024).toFixed(1)}KB</small><a onClick={() => setFiles(files.filter((_, j) => j !== i))}>×</a></span>)}
      </div>}
      <div class="composer">
        <Btn title="添加图片或文件" onClick={() => {
          const el = document.createElement("input");
          el.type = "file"; el.multiple = true;
          el.onchange = () => add([...(el.files ?? [])]);
          el.click();
        }}>📎</Btn>
        <div class="grow" onFocusIn={()=>focus(true)} onFocusOut={()=>focus(false)} onPaste={(e: ClipboardEvent) => {
          const fs = [...(e.clipboardData?.files ?? [])];
          if (fs.length) { e.preventDefault(); add(fs); }
        }} onKeyDown={(e: KeyboardEvent) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit((e.ctrlKey || e.metaKey) && busy); }
        }}>
          <TextArea value={text} onInput={setText} rows={2} placeholder={busy ? "Enter 排队发送 · Ctrl+Enter 停止并发送" : "输入消息…　Shift+Enter 换行"} />
        </div>
        {busy && (empty
          ? <Btn kind="danger" title="终止这一轮（已经说出口的部分会留下）" onClick={onStop}>■ 停止</Btn>
          : <Btn kind="ghost" title="终止这一轮，马上发这条" onClick={() => submit(true)}>停止并发送</Btn>)}
        <Btn kind="primary" onClick={() => submit()} disabled={empty}>{busy ? "排队发送" : "发送"}</Btn>
      </div>
    </div>
  );
}
