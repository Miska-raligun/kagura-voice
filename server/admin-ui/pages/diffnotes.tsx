// 看改动 + 逐行写意见：点行号写，攒着一次发回去
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { Btn } from "../ui.tsx";
import { canNote, clampRange, locate, makeNote, parsePatch, where, type Note } from "../notes.ts";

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
export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function NotedPatch(p: { file: string; text: string; notes: Note[]; draft: Draft | null; open: (d: Draft) => void; save: () => void; cancel: () => void; remove: (id: string) => void }) {
  const lines = useMemo(() => parsePatch(p.text), [p.text]);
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
    <div class="code">{lines.map((l, i) => <>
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
