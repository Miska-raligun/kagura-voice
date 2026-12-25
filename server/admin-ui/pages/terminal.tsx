// 终端窗口：输出走流式 GET，输入一条条 POST（按顺序）
import { useEffect, useRef } from "preact/hooks";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { api } from "../api.ts";
import { toastErr } from "../ui.tsx";

export function TermView({ id, onEnd }: { id: string; onEnd?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({ fontSize: 13, scrollback: 5000, cursorBlink: true, theme: { background: "#0b1212", foreground: "#e8e4da", cursor: css.getPropertyValue("--accent").trim() || "#ffbd38" } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    const ac = new AbortController();
    let chain: Promise<any> = Promise.resolve(), pending = "", over = false, replaying = true;
    // 打字很快时合成一条发，顺序不能乱
    const flush = () => { if (!pending) return; const data = pending; pending = ""; return api(`/terminals/${id}/input`, { body: { data } }).catch((e) => { if (!over) toastErr(e); }); };
    // 重放旧输出时，里面的查询会让终端自动作答，别当成主人敲的发出去
    term.onData((d) => { if (over || replaying) return; pending += d; chain = chain.then(flush); });
    const resize = () => { try { fit.fit(); } catch { return; } if (!over) void api(`/terminals/${id}/resize`, { body: { cols: term.cols, rows: term.rows } }).catch(() => {}); };
    const ro = new ResizeObserver(resize);
    ro.observe(box.current!);
    (async () => {
      const r = await fetch(`/api/admin/terminals/${id}/stream`, { signal: ac.signal });
      if (!r.ok || !r.body) throw new Error("这个终端已经关了");
      const reader = r.body.getReader(), dec = new TextDecoder();
      setTimeout(() => { replaying = false; }, 300);
      for (;;) { const { done, value } = await reader.read(); if (done) break; term.write(dec.decode(value, { stream: true })); }
      over = true;
      onEnd?.();
    })().catch((e) => { over = true; if (!ac.signal.aborted) term.write(`\r\n（${e.message}）\r\n`); });
    term.focus();
    return () => { over = true; ac.abort(); ro.disconnect(); term.dispose(); };
  }, [id]);
  return <div class="term" ref={box} />;
}
