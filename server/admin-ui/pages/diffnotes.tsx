// 看改动 + 逐行写意见：点行号写，攒着一次发回去
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { api, enc } from "../api.ts";
import { Btn, Card, Err, Input, confirmDo, useLoad } from "../ui.tsx";
import { RESULT_INTRO, canNote, clampRange, compose, locate, makeNote, parsePatch, parseText, where, type Note } from "../notes.ts";

const keyOf = (id: string, agent: string) => `kagura-notes-${id}-${agent}`;
const read = (k: string): Note[] => { try { const v = JSON.parse(localStorage.getItem(k) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
export const clearNotes = (id: string, agent: string) => { try { localStorage.removeItem(keyOf(id, agent)); } catch { /* 无痕窗口 */ } };
/** 存在浏览器里：刷新、切走再回来都还在 */
export function useNotes(id: string, agent: string): [Note[], (fn: (old: Note[]) => Note[]) => void] {
  const k = keyOf(id, agent), [notes, set] = useState(() => read(k)), now = useRef(notes);
  return [notes, (fn) => {
    now.current = fn(now.current);
    set(now.current);
    try { if (now.current.length) localStorage.setItem(k, JSON.stringify(now.current)); else localStorage.removeItem(k); } catch { /* 无痕窗口：只在这一页里有效 */ }
  }];
}

/** 正在写的那条。text 直接改在对象上：每打一个字都重画几千行会卡 */
export interface Draft { note: Note; text: string; old?: string }
/**
 * 一处能批注的地方的全部状态：攒着的、正在写的、发送。发送失败都留着。
 * send 收到拼好的消息，成功才清掉发出去的那几条
 */
export function useReview(id: string, agent: string, send: (text: string, n: number) => Promise<unknown>, intro?: (n: number) => string) {
  const [notes, setNotes] = useNotes(id, agent), [draft, setDraft] = useState<Draft | null>(null), [extra, setExtra] = useState("");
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
  const submit = async () => {
    const all = keep();
    if (!all.length) return;
    await send(compose(all, extra, intro), all.length);
    const ids = new Set(all.map((n) => n.id));
    setNotes((old) => old.filter((n) => !ids.has(n.id)));
    setExtra("");
  };
  const props = { notes, draft, open: (x: Draft) => { keep(); setDraft(x); }, save: () => { keep(); }, cancel: () => setDraft(null), remove: (n: string) => setNotes((old) => old.filter((x) => x.id !== n)) };
  /** wait = 现在不能发，按钮上写原因 */
  const bar = (label: string, wait = "", hint = "点行号写意见，拖动可以选多行；写完一起发给它。") => notes.length || draft
    ? <div class="notes-bar"><b>{notes.length} 条意见</b><Input value={extra} onInput={setExtra} placeholder="还有什么要一起说的（可不填）" />
      <Btn small kind="primary" disabled={!!wait} onClick={submit}>{wait || label}</Btn>
      <Btn small kind="ghost" disabled={!notes.length} onClick={confirmDo(`清空这 ${notes.length} 条意见？`, () => setNotes(() => []))}>清空</Btn></div>
    : <small class="muted">{hint}</small>;
  /** 有意见、但现在列表里已经没有的文件 */
  const gone = (files: string[]) => [...new Set(notes.map((n) => n.file))].filter((f) => !files.includes(f)).map((f) => <div class="note" key={f}>
    <div><small class="muted">{f}，现在没有改动了</small>{notes.filter((n) => n.file === f).map((n) => <div class="pre">{n.text}</div>)}</div>
    <div class="actions"><a onClick={() => setNotes((old) => old.filter((n) => n.file !== f))}>删</a></div></div>);
  return { notes, props, bar, gone };
}

const REPLY = "你的回复";
/** 自己的 agent 做完的一件事：回复按行批注，它在那个会话里改过的文件看改动、批注 */
export function ResultReview(p: { id: string; agent: string; text: string; session: string; since?: number; until?: number; label: string; hint?: string; wait?: string; send: (text: string, n: number) => Promise<unknown> }) {
  const [d, , err] = useLoad(() => api(`/history/session?key=${enc(p.session)}&since=${Math.floor(p.since ?? 0)}&until=${Math.ceil(p.until ?? 0)}`), [p.session, p.since, p.until]);
  const [cur, setCur] = useState(REPLY);
  const v = useReview(p.id, p.agent, p.send, RESULT_INTRO);
  const files: any[] = d?.files ?? [], name = (f: any) => f.path as string, f = files.find((x) => name(x) === cur);
  const [t, , perr] = useLoad(async () => ({ of: cur, text: f ? (await api(`/history/diff?root=${enc(f.root)}&commit=${f.to}&from=${f.from}&path=${enc(f.path)}`)).patch as string : "" }), [cur, f?.from, f?.to]);
  const tab = (k: string, label = k) => { const n = v.notes.filter((x) => x.file === k).length; return <a class={(f ? cur : REPLY) === k ? "on" : ""} title={k} onClick={() => setCur(k)}><span>{label}</span>{n > 0 && <small><span class="cnt" title="意见">{n}</span></small>}</a>; };
  return <Card title="看结果、写意见">
    <Err msg={err || perr || (d?.error ? `看不了改过的文件：${d.error}` : "")} />
    {v.bar(p.label, p.wait, p.hint)}
    {d && v.gone([REPLY, ...files.map(name)])}
    <div class="diff">
      <div class="diff-files">{tab(REPLY, "回复")}{files.map((x) => tab(name(x)))}</div>
      {!f ? <NotedPatch key={REPLY} file={REPLY} text={p.text} plain {...v.props} /> : t?.of === cur ? <NotedPatch key={cur} file={cur} text={t.text} {...v.props} /> : <pre />}
    </div>
  </Card>;
}

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function NotedPatch(p: { file: string; text: string; /** 普通文字，不是改动 */ plain?: boolean; notes: Note[]; draft: Draft | null; open: (d: Draft) => void; save: () => void; cancel: () => void; remove: (id: string) => void }) {
  const lines = useMemo(() => (p.plain ? parseText(p.text) : parsePatch(p.text)), [p.text, p.plain]);
  const [sel, setSel] = useState<[number, number] | null>(null);
  const drag = useRef<number | null>(null), last = useRef<number | null>(null), cur = useRef(sel);
  const pick = (a: number, b: number) => { cur.current = clampRange(lines, a, b); setSel(cur.current); };
  const fns = useRef(p); fns.current = p;
  useLayoutEffect(() => { drag.current = last.current = null; setSel(null); }, [lines]);
  useLayoutEffect(() => {
    const up = () => {
      if (drag.current === null || !cur.current) return;
      last.current = drag.current; drag.current = null;
      fns.current.open({ note: makeNote(newId(), fns.current.file, lines, cur.current, ""), text: "" });
      setSel(null);
    };
    document.addEventListener("mouseup", up);
    return () => document.removeEventListener("mouseup", up);
  }, [lines]);

  const mine = p.notes.filter((n) => n.file === p.file && n.id !== p.draft?.note.id);
  const at = new Map<number, Note[]>(), lost: Note[] = [], marked = new Set<number>();
  for (const n of mine) {
    const r = locate(lines, n);
    if (!r) { lost.push(n); continue; }
    at.set(r[1], [...(at.get(r[1]) ?? []), n]);
    for (let i = r[0]; i <= r[1]; i++) marked.add(i);
  }
  const d = p.draft?.note.file === p.file ? p.draft : null, dAt = d && locate(lines, d.note);
  const on = sel ?? dAt;
  const box = d && <Editor key={d.note.id} d={d} save={p.save} cancel={p.cancel} />;
  const card = (n: Note, gone = false) => <div class="note" key={n.id}><div><small class="muted">{where(n)}{gone && "，这段代码后来变了"}</small><div class="pre">{n.text}</div>
    {gone && <pre class="was">{n.code.join("\n")}</pre>}</div>
    <div class="actions"><a onClick={() => p.open({ note: n, text: n.text, old: n.text })}>改</a><a onClick={() => p.remove(n.id)}>删</a></div></div>;
  return <div class="noted">
    {lost.map((n) => card(n, true))}{d && !dAt && box}
    <div class={`code ${p.plain ? "plain" : ""}`}>{lines.map((l, i) => <>
      <div class={`ln ${l.kind} ${marked.has(i) ? "has" : ""} ${on && i >= on[0] && i <= on[1] ? "sel" : ""}`}>
        {canNote(l) ? <span class="no" title="点一下写意见，拖动选多行" onMouseDown={(e) => {
          if (e.button) return;
          e.preventDefault();
          const from = e.shiftKey && last.current !== null ? last.current : i;
          drag.current = from; pick(from, i);
        }} onMouseEnter={() => { if (drag.current !== null) pick(drag.current, i); }}>{l.now ?? l.old}</span> : <span class="no off" />}
        <span class="tx">{l.text || " "}</span></div>
      {at.get(i)?.map((n) => card(n))}{dAt?.[1] === i && box}
    </>)}</div>
  </div>;
}

function Editor({ d, save, cancel }: { d: Draft; save: () => void; cancel: () => void }) {
  const [t, set] = useState(d.text), ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => { ref.current?.focus(); }, []);                              // 画出来之前就给焦点，点完马上打字不丢头几个
  return <div class="note edit">
    <small class="muted">{where(d.note)}</small>
    <textarea ref={ref} rows={3} value={t} placeholder="这里要怎么改…（Ctrl + Enter 记下）" onInput={(e) => { d.text = (e.target as HTMLTextAreaElement).value; set(d.text); }}
      onKeyDown={(e) => { if (e.isComposing) return; if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); if (t.trim()) save(); } else if (e.key === "Escape" && t.trim() === (d.old ?? "")) cancel(); }} />
    <div class="actions"><Btn small kind="primary" disabled={!t.trim()} onClick={save}>记下</Btn><Btn small kind="ghost" onClick={cancel}>取消</Btn></div>
  </div>;
}
