import { describe, it, expect, vi, afterEach } from "vitest";
import { El } from "./webdom.ts";

// 管理界面（Preact）在最小 DOM 上跑；用变量当路径，免得按服务端的配置去检查 .tsx
const doc: any = new El("document");
Object.assign(globalThis, { document: doc, window: globalThis, location: { hash: "" } });
const load = (p: string): Promise<any> => import(p);
const { h, render } = await load("preact");
const { useState, useEffect } = await load("preact/hooks");
const ui = await load("../admin-ui/ui.tsx");
const roots: El[] = [];
const mount = (Comp: any, props: any = {}) => { const root = new El(); roots.push(root); render(h(Comp, props), root); return root; };
afterEach(() => { for (const r of roots.splice(0)) render(null, r); vi.unstubAllGlobals(); });
const until = (f: () => unknown) => expect.poll(f, { timeout: 3000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("useLoad：先发的请求后回来，不盖掉新条件的结果", async () => {
  const done: Record<string, (v: string) => void> = {};
  const C = ({ q }: any) => { const [d] = ui.useLoad(() => new Promise((r) => { done[q] = r; }), [q]); return h("b", null, d ?? "…"); };
  const root = mount(C, { q: "90天" }); await until(() => !!done["90天"]).toBe(true);
  render(h(C, { q: "7天" }), root); await until(() => !!done["7天"]).toBe(true);
  done["7天"]("七天的"); await until(() => root.textContent).toBe("七天的");
  done["90天"]("九十天的"); await sleep(50);
  expect(root.textContent).toBe("七天的");
});

it("useInterval：组件一直在重新渲染（动画）也按时触发，用的是最新的回调", async () => {
  const seen: number[] = [];
  const C = () => { const [n, set] = useState(0); useEffect(() => { const t = setTimeout(() => set(n + 1), 10); return () => clearTimeout(t); }, [n]); ui.useInterval(() => { seen.push(n); }, 60); return h("b", null, n); };
  mount(C);
  await until(() => seen.length).toBeGreaterThan(2);
  expect(seen[2]).toBeGreaterThan(seen[0]);
});
