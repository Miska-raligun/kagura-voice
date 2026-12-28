// 外部任务：一件活交给一个或几个外部 agent，各在单独的副本里做；并排看结果和改动，决定合并还是丢弃
import { useEffect, useState } from "preact/hooks";
import { api, enc, fmtTime, go } from "../api.ts";
import { Badge, Btn, Card, Empty, Err, Field, Input, Select, TextArea, confirmDo, toast, toastErr, useInterval, useLoad, usePage } from "../ui.tsx";
import { Patch } from "./common.tsx";
import { NotedPatch, clearNotes, useNotes, type Draft } from "./diffnotes.tsx";
import { compose } from "../notes.ts";
import { renderMarkdown } from "../md.ts";

const ST: Record<string, [string, string]> = { running: ["running", "在做"], done: ["ok", "做完了"], failed: ["error", "失败"], stopped: ["deferred", "停了"], merged: ["ok", "已合并"], dropped: ["skipped", "已丢弃"] };
const isOpen = (r: any) => r.status !== "merged" && r.status !== "dropped";
const St = ({ r }: { r: any }) => { const [s, t] = ST[r.busy ? "running" : r.status] ?? [r.status, r.status]; return <Badge s={s} text={t} />; };
const Stat = ({ r }: { r: any }) => r.files ? <span class="muted">{r.files} 个文件 <span class="plus">+{r.add}</span> <span class="minus">−{r.del}</span></span> : <span class="muted">没有改动</span>;

export function Works({ arg }: { arg: string }) {
  if (arg === "new") return <NewWork />;
  if (arg) return <Detail id={arg} key={arg} />;
  return <List />;
}

function List() {
  const [list, reload, err] = useLoad(() => api<any[]>("/works"));
  useInterval(reload, 5000);
  const [rows, pager] = usePage(list ?? [], 20);
  return <>
    <div class="row"><Btn kind="primary" onClick={() => go("works", "new")}>＋ 新建外部任务</Btn></div>
    <Err msg={err} />
    <Card>{rows.length ? <table class="hover"><thead><tr><th>任务</th><th>谁在做</th><th>时间</th></tr></thead>
      <tbody>{rows.map((w) => <tr onClick={() => go("works", String(w.id))}>
        <td>#{w.id} {w.title}<br /><small class="muted">{w.repo}</small></td>
        <td>{w.runs.map((r: any) => <div>{r.name} <St r={r} /> <Stat r={r} /></div>)}</td>
        <td>{fmtTime(w.created)}</td></tr>)}</tbody></table> : list && <Empty>把一件活交给一个或几个外部 agent，各自在项目的单独副本里做，看过改动再决定合并哪一份</Empty>}{pager}</Card>
  </>;
}

function NewWork() {
  const [agents] = useLoad(() => api<any[]>("/agents"));
  const ext = (agents ?? []).filter((a) => a.external && !a.external.terminal);
  const dirs = [...new Set(ext.map((a) => a.external.cwd as string))];
  const [f, set] = useState({ task: "", repo: "", other: "", pick: [] as string[] });
  if (agents && !ext.length) return <Card><Empty>还没有外部 agent。<a onClick={() => go("agents")}>去添加</a></Empty></Card>;
  const repo = f.repo === "*" ? f.other.trim() : f.repo || dirs[0];
  const submit = async () => {
    try {
      const w = await api("/works", { body: { task: f.task, repo, agents: f.pick } });
      if (w.dirty) toast(`主目录里有 ${w.dirty} 个没提交的改动，副本里没有`);
      go("works", String(w.id));
    } catch (e) { toastErr(e); }
  };
  return <Card title="新建外部任务" actions={<Btn kind="ghost" onClick={() => go("works")}>取消</Btn>}>
    <div class="form">
      <Field label="项目" hint="要是 git 仓库；从现在的提交开副本，没提交的改动不带过去"><Select value={f.repo || dirs[0] || ""} onChange={(v) => set({ ...f, repo: v })} options={[...dirs.map((d) => [d, d] as [string, string]), ["*", "其它目录…"]]} /></Field>
      {f.repo === "*" && <Field label="目录"><Input value={f.other} onInput={(v) => set({ ...f, other: v })} placeholder="D:\code\myapp" /></Field>}
      <Field label="交给谁" hint="选几个就各做一份，做完并排比" wide><div class="chips">{ext.map((a) => <a class={f.pick.includes(a.id) ? "on" : ""} onClick={() => set({ ...f, pick: f.pick.includes(a.id) ? f.pick.filter((x) => x !== a.id) : [...f.pick, a.id] })}>{a.name}</a>)}</div></Field>
      <Field label="要做什么" wide><TextArea rows={7} value={f.task} onInput={(v) => set({ ...f, task: v })} placeholder="目标、相关文件、做到什么程度算完" /></Field>
    </div>
    <Btn kind="primary" onClick={submit} disabled={!f.task.trim() || !f.pick.length || !repo}>开始</Btn>
  </Card>;
}

function Detail({ id }: { id: string }) {
  const [w, reload, err] = useLoad(() => api(`/works/${id}`), [id]);
  useInterval(reload, 2500);
  const [diff, setDiff] = useState("");
  // 合并 / 丢弃了的，没发出去的意见用不上了
  useEffect(() => { for (const r of w?.runs ?? []) if (!isOpen(r)) clearNotes(id, r.agent); }, [w]);
  if (!w) return <Err msg={err} />;
  const left = w.runs.filter(isOpen), idle = left.filter((r: any) => !r.busy);
  const act = (r: any, name: string, body: any = {}) => async () => { try { const x = await api(`/works/${id}/${enc(r.agent)}/${name}`, { body }); if (x.text) toast(x.text); } catch (e) { toastErr(e); } await reload(); };
  const dropRest = async () => { for (const r of idle) await act(r, "drop")(); };
  const shown = w.runs.find((r: any) => r.agent === diff);
  return <>
    <div class="titlebar"><h3>#{w.id} {w.title}</h3><div class="actions">
      <Btn kind="ghost" onClick={() => go("works")}>← 返回</Btn>
      {left.length > 0 && left.length < w.runs.length && idle.length > 0 && <Btn onClick={confirmDo(`丢弃剩下的 ${idle.length} 份？`, dropRest)}>丢弃剩下的</Btn>}
      {!left.length && <Btn kind="ghost" onClick={confirmDo("删除这条记录？", async () => { await api(`/works/${id}`, { method: "DELETE" }); go("works"); })}>删除记录</Btn>}
    </div></div>
    <Card><div class="pre">{w.task}</div><small class="muted">{w.repo} · 从 {w.branch || "（没有分支）"} 的 {w.base.slice(0, 8)} 开始 · {fmtTime(w.created)}{w.dirty ? ` · 当时主目录有 ${w.dirty} 个没提交的改动，副本里没有` : ""}</small></Card>
    <div class="works">{w.runs.map((r: any) => <Card title={<>{r.name} <St r={r} /></>} actions={<Btn small kind="ghost" onClick={() => go("sessions", `${r.agent}|${r.session}`)}>看过程</Btn>}>
      <div>{r.busy ? <span class="muted">{r.stage || "正在做"}</span> : <Stat r={r} />}</div>
      <Err msg={r.busy ? "" : r.error} />
      {r.result && <div class="msg"><div class="md work-result" dangerouslySetInnerHTML={{ __html: renderMarkdown(r.result) }} /></div>}
      <div class="actions wrap">
        {(isOpen(r) || r.commit) && <Btn small onClick={() => setDiff(diff === r.agent ? "" : r.agent)}>{diff === r.agent ? "收起改动" : "看改动"}</Btn>}
        {isOpen(r) && !r.busy && <>
          <Btn small kind="primary" disabled={!r.files || !w.now} title={w.now ? "" : "主目录现在不在任何分支上"} onClick={confirmDo(`把 ${r.name} 的改动合并进主目录的 ${w.now} 分支？`, act(r, "merge", { into: w.now }))}>合并进 {w.now || "…"}</Btn>
          <Btn small kind="danger" onClick={confirmDo(`丢弃 ${r.name} 的这份改动？`, act(r, "drop"))}>丢弃</Btn></>}
        {r.busy && <Btn small onClick={act(r, "stop")}>停下</Btn>}
      </div>
      {isOpen(r) && !r.busy && <More now={w.now} send={(text) => act(r, "continue", { text })()} />}
      {isOpen(r) && <small class="muted path">{r.cwd}</small>}
    </Card>)}</div>
    {shown && <Diff key={shown.agent} id={id} r={shown} sent={reload} />}
  </>;
}

function More({ now, send }: { now: string; send: (t: string) => Promise<void> }) {
  const [t, set] = useState("");
  return <div class="more"><Input value={t} onInput={set} placeholder="让它接着改…" />
    <Btn small disabled={!t.trim()} onClick={async () => { await send(t); set(""); }}>发送</Btn>
    {now && <Btn small kind="ghost" title="合并有冲突时用" onClick={() => send(`主目录的 ${now} 分支有了新的提交。把 ${now} 合并进你现在的分支（git merge ${now}），解决冲突，确认没弄坏两边的改动，再提交。`)}>同步 {now}</Btn>}</div>;
}

function Diff({ id, r, sent }: { id: string; r: any; sent: () => Promise<void> }) {
  const base = `/works/${id}/${enc(r.agent)}/diff`, live = isOpen(r);
  // 它又做完一轮就重新取；不靠换 key 重建，正在写的意见不能丢
  const [d, reload, err] = useLoad(() => api(base), [r.finished, r.status]);
  const [cur, setCur] = useState(""), [extra, setExtra] = useState("");
  const [notes, setNotes] = useNotes(id, r.agent), [draft, setDraft] = useState<Draft | null>(null);
  const files: any[] = d?.files ?? [], file = files.some((f) => f.path === cur) ? cur : files[0]?.path || "";
  const [p, , perr] = useLoad(async () => ({ file, text: d && file ? (await api(`${base}?tree=${d.tree}&file=${enc(file)}`)).patch as string : "" }), [d?.tree, file]);
  const count = (f: string) => notes.filter((n) => n.file === f).length;
  const gone = [...new Set(notes.map((n) => n.file))].filter((f) => d && !files.some((x) => x.path === f));
  /** 正在写的先记下：换一行、发送的时候都不能丢 */
  const keep = () => {
    let all = notes;
    if (draft?.text.trim()) {
      const n = { ...draft.note, text: draft.text.trim() };
      all = notes.some((x) => x.id === n.id) ? notes.map((x) => (x.id === n.id ? n : x)) : [...notes, n];
      setNotes(() => all);
    }
    setDraft(null);
    return all;
  };
  const send = async () => {
    const all = keep();
    if (!all.length) return;
    await api(`/works/${id}/${enc(r.agent)}/continue`, { body: { text: compose(all, extra) } });
    const ids = new Set(all.map((n) => n.id));
    setNotes((old) => old.filter((n) => !ids.has(n.id)));
    setExtra("");
    toast(`${all.length} 条意见发给 ${r.name} 了`);
    await sent();
  };
  return <Card title={`${r.name} 的改动`} actions={live && <Btn small onClick={reload}>刷新</Btn>}>
    <Err msg={err || perr} />
    {live && (notes.length || draft ? <div class="notes-bar"><b>{notes.length} 条意见</b><Input value={extra} onInput={setExtra} placeholder="还有什么要一起说的（可不填）" />
      <Btn small kind="primary" disabled={r.busy || !notes.length && !draft} title={r.busy ? "它还在做，等做完再发" : ""} onClick={send}>{r.busy ? "等它做完再发" : `一起发给 ${r.name}`}</Btn>
      <Btn small kind="ghost" disabled={!notes.length} onClick={confirmDo(`清空这 ${notes.length} 条意见？`, () => setNotes(() => []))}>清空</Btn></div>
      : files.length > 0 && <small class="muted">点行号写意见，拖动可以选多行；写完一起发给它。</small>)}
    {gone.map((f) => <div class="note"><div><small class="muted">{f}，现在没有改动了</small>{notes.filter((n) => n.file === f).map((n) => <div class="pre">{n.text}</div>)}</div>
      <div class="actions"><a onClick={() => setNotes((old) => old.filter((n) => n.file !== f))}>删</a></div></div>)}
    {d && !files.length ? <Empty>没有改动</Empty> : <div class="diff">
      <div class="diff-files">{files.map((f) => <a class={f.path === file ? "on" : ""} title={f.path} onClick={() => setCur(f.path)}><span>{f.path}</span><small>{count(f.path) > 0 && <span class="cnt" title="意见">{count(f.path)}</span>} {f.binary ? "二进制" : <><span class="plus">+{f.add}</span> <span class="minus">−{f.del}</span></>}</small></a>)}</div>
      {!p || p.file !== file ? <pre /> : live ? <NotedPatch file={file} text={p.text} notes={notes} draft={draft} open={(x) => { keep(); setDraft(x); }} save={keep} cancel={() => setDraft(null)}
        remove={(n) => setNotes((old) => old.filter((x) => x.id !== n))} /> : <Patch text={p.text} />}
    </div>}
  </Card>;
}
