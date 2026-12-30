// 用量：按 agent / 天的 token 与费用；本月预估
import { useState } from "preact/hooks";
import { api, money } from "../api.ts";
import { Card, Empty, Err, Select, useLoad } from "../ui.tsx";
import { Quota } from "./external.tsx";

const COLORS = ["var(--kg-action)", "var(--kg-accent)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--muted)"];

export function Usage() {
  const [days, setDays] = useState("30");
  const [d, , err] = useLoad(() => api<any[]>(`/usage?days=${days}`), [days]);
  const [ext] = useLoad(() => api<any[]>("/external-usage"));
  if (!d) return <Err msg={err} />;
  const allDays = [...new Set(d.flatMap((a) => a.days.map((x: any) => x.day)))].sort() as string[];
  const cost = (a: any, day: string) => a.days.find((x: any) => x.day === day)?.cost ?? 0;
  const max = Math.max(1e-9, ...allDays.map((day) => d.reduce((s, a) => s + cost(a, day), 0)));
  const month = new Date().toISOString().slice(0, 7);
  const monthCost = d.reduce((s, a) => s + a.days.filter((x: any) => x.day.startsWith(month)).reduce((t: number, x: any) => t + (x.cost ?? 0), 0), 0);
  const dayOfMonth = new Date().getDate();
  const daysInMonth = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate();
  // 各 agent 的场景合到一起
  const sceneMap = new Map<string, any>();
  for (const a of d) for (const x of a.scenes ?? []) {
    const s = sceneMap.get(x.scene) ?? { scene: x.scene, calls: 0, input: 0, cache_read: 0, cache_write: 0, cost: 0 };
    s.calls += x.calls; s.input += x.input; s.cache_read += x.cache_read; s.cache_write += x.cache_write; s.cost += x.cost;
    sceneMap.set(x.scene, s);
  }
  const scenes = [...sceneMap.values()].sort((a, b) => (b.input + b.cache_read + b.cache_write) - (a.input + a.cache_read + a.cache_write));
  const W = 640, H = 160, bw = allDays.length ? W / allDays.length : W;
  return (
    <>
      <div class="row"><Select value={days} onChange={setDays} options={[["7", "最近 7 天"], ["30", "最近 30 天"], ["90", "最近 90 天"]]} /></div>
      <div class="grid">
        <Card title="本月"><div class="big">{money(monthCost)}</div><div class="muted">预计整月 {money(monthCost / dayOfMonth * daysInMonth)}</div></Card>
        <Card title="说明"><p class="muted">按设置中的模型单价（每百万 token）计算。</p></Card>
      </div>
      <Card title="每天费用">
        {allDays.length ? <>
          <svg viewBox={`0 0 ${W} ${H + 20}`} class="chart">
            {allDays.map((day, i) => {
              let y = H;
              return <g>{d.map((a, k) => { const h = (cost(a, day) / max) * H; y -= h; return <rect x={i * bw + 1} y={y} width={Math.max(1, bw - 2)} height={h} fill={COLORS[k % COLORS.length]}><title>{a.name} {day} {money(cost(a, day))}</title></rect>; })}
                {(allDays.length <= 15 || i % 5 === 0) && <text x={i * bw + bw / 2} y={H + 14} text-anchor="middle">{day.slice(5)}</text>}</g>;
            })}
          </svg>
          <div class="legend">{d.map((a, k) => <span><i style={{ background: COLORS[k % COLORS.length] }} />{a.name}</span>)}</div>
        </> : <Empty>无调用</Empty>}
      </Card>
      <Card title="缓存命中（按场景）">
        {scenes.length ? <>
          <table><thead><tr><th>场景</th><th>调用</th><th>输入 token</th><th style={{ width: "34%" }}>命中缓存</th><th>写缓存</th><th>费用</th></tr></thead>
            <tbody>{scenes.map((s) => {
              const total = s.input + s.cache_read + s.cache_write;
              const rate = total ? s.cache_read / total : 0;
              const reported = s.cache_read + s.cache_write > 0;
              return <tr><td>{s.scene}</td><td>{s.calls}</td><td>{total.toLocaleString()}</td>
                <td>{reported ? <span class="hit"><i><b style={{ width: `${Math.round(rate * 100)}%` }} /></i>{Math.round(rate * 100)}%</span> : <span class="muted">服务商没报</span>}</td>
                <td>{s.cache_write ? s.cache_write.toLocaleString() : "—"}</td><td>{money(s.cost)}</td></tr>;
            })}</tbody></table>
          <p class="muted">命中 = 这次请求的开头和上一次一样、服务商直接复用（便宜、快）。命中低的场景，多半是系统提示每轮在变（近况、今昨笔记），或两次调用隔得太久缓存过期了。</p>
        </> : <Empty>无调用</Empty>}
      </Card>
      {ext && ext.length > 0 && <Card title="外部 agent">
        <table><thead><tr><th>agent</th><th>7 天输入 / 输出 token</th><th>30 天</th><th>30 天折合</th><th>账号限额</th></tr></thead>
          <tbody>{ext.map((a) => <tr><td>{a.name}</td><td>{a.week.input.toLocaleString()} / {a.week.output.toLocaleString()}</td><td>{a.month.input.toLocaleString()} / {a.month.output.toLocaleString()}</td><td>{a.month.usd ? `$${a.month.usd.toFixed(2)}` : "—"}</td><td><Quota q={a.quota} /></td></tr>)}</tbody></table>
        <p class="muted">只算从 Kagura 里用的。折合 = 它自己按 API 价报的，用订阅登录的不是真花的钱；不算进上面的费用。</p>
      </Card>}
      <Card title="按 agent 汇总">
        <table><thead><tr><th>agent</th><th>调用</th><th>输入 token</th><th>输出 token</th><th>命中缓存</th><th>命中率</th><th>费用</th></tr></thead>
          <tbody>{d.map((a) => {
            const s = a.days.reduce((t: any, x: any) => ({ calls: t.calls + x.calls, input: t.input + (x.input ?? 0), output: t.output + (x.output ?? 0), cache: t.cache + (x.cache_read ?? 0), write: t.write + (x.cache_write ?? 0), cost: t.cost + (x.cost ?? 0) }), { calls: 0, input: 0, output: 0, cache: 0, write: 0, cost: 0 });
            const all = s.input + s.cache + s.write;
            return <tr><td>{a.name}</td><td>{s.calls}</td><td>{s.input.toLocaleString()}</td><td>{s.output.toLocaleString()}</td><td>{s.cache.toLocaleString()}</td><td>{s.cache + s.write > 0 && all ? `${Math.round(s.cache / all * 100)}%` : "—"}</td><td>{money(s.cost)}</td></tr>;
          })}</tbody></table>
      </Card>
    </>
  );
}
