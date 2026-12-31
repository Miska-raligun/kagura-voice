// 定时任务：列表 + 新建向导（at/every/cron、会话、投递、活跃时段）；立即运行；运行历史；从 OpenClaw 导入
import { useState } from "preact/hooks";
import { api, enc, fmtTime, go, money } from "../api.ts";
import { ResultReview } from "./diffnotes.tsx";
import { Badge, Btn, Card, Empty, Err, Field, Input, Select, TextArea, Toggle, confirmDo, toast, toastErr, useInterval, useLoad, usePage } from "../ui.tsx";

export function scheduleText(s: any) {
  if (!s) return "—";
  if (s.kind === "at") return `一次：${fmtTime(s.at)}`;
  if (s.kind === "every") return s.every_secs % 3600 === 0 ? `每 ${s.every_secs / 3600} 小时` : `每 ${Math.round(s.every_secs / 60)} 分钟`;
  return `cron ${s.expr}${s.tz ? ` (${s.tz})` : ""}`;
}

export function Jobs({ arg }: { arg: string }) {
  const [jobs, reload, err] = useLoad(() => api<any[]>("/jobs"));
  useInterval(reload, 15_000);
  if (arg === "new") return <JobForm done={() => { reload(); go("jobs"); }} />;
  if (arg) {
    const j = jobs?.find((x) => x.id === arg);
    return j ? <JobDetail j={j} reload={reload} /> : <Err msg={err || (jobs ? "没有这个任务" : "")} />;
  }
  return (
    <>
      <div class="row"><Btn kind="primary" onClick={() => go("jobs", "new")}>＋ 新建任务</Btn><ImportOpenClaw done={reload} /></div>
      <Err msg={err} />
      <Card>{jobs?.length ? <JobTable jobs={jobs} reload={reload} /> : <Empty>暂无定时任务</Empty>}</Card>
    </>
  );
}

/** 任务多了以后：搜索、按 agent / 状态筛、分页（每页 20） */
function JobTable({ jobs, reload }: { jobs: any[]; reload: () => void }) {
  const [q, setQ] = useState("");
  const [agent, setAgent] = useState("");
  const [state, setState] = useState("");
  const agents = [...new Set(jobs.map((j) => j.agent))].sort();
  const STATES: [string, string, (j: any) => boolean][] = [
    ["", "全部", () => true],
    ["on", "启用中", (j) => j.enabled],
    ["off", "已暂停", (j) => !j.enabled],
    ["fail", "失败", (j) => j.last_status === "error"],
    ["hb", "heartbeat", (j) => j.kind === "heartbeat"],
  ];
  const needle = q.trim().toLowerCase();
  const shown = jobs
    .filter((j) => !agent || j.agent === agent)
    .filter(STATES.find(([k]) => k === state)![2])
    .filter((j) => !needle || `${j.name} ${j.agent} ${j.delivery} ${j.prompt ?? ""}`.toLowerCase().includes(needle))
    // 失败的排前面，再按下次运行时间
    .sort((a, b) => (b.last_status === "error" ? 1 : 0) - (a.last_status === "error" ? 1 : 0) || (a.enabled ? 0 : 1) - (b.enabled ? 0 : 1) || (a.next_run ?? 9e12) - (b.next_run ?? 9e12));
  const [page, pager] = usePage(shown, 20);
  const count = (f: (j: any) => boolean) => jobs.filter((j) => (!agent || j.agent === agent) && f(j)).length;
  return (
    <>
      <div class="row">
        <Input value={q} onInput={setQ} placeholder="搜索任务名、内容、投递目标…" />
        {agents.length > 1 && <Select value={agent} onChange={setAgent} options={[["", "所有 agent"], ...agents.map((a) => [a, a] as [string, string])]} />}
      </div>
      <div class="chips">{STATES.map(([k, l, f]) => {
        const n = count(f);
        return k && !n ? null : <a class={k === state ? "on" : ""} onClick={() => setState(k)}>{l}{k ? ` ${n}` : ""}</a>;
      })}</div>
      {shown.length ? <>
        <table class="hover">
          <thead><tr><th>名称</th><th>agent</th><th>时间</th><th>投递</th><th>下次</th><th>上次</th><th>启用</th></tr></thead>
          <tbody>{page.map((j: any) => (
            <tr onClick={() => go("jobs", j.id)}>
              <td>{j.name}{j.kind === "heartbeat" && <small class="tag">heartbeat</small>}{j.source === "openclaw" && <small class="tag">OpenClaw 导入</small>}</td>
              <td>{j.agent}{j.worker && " → " + j.worker}</td><td>{scheduleText(j.schedule)}</td><td><code>{j.delivery}</code></td>
              <td>{j.enabled ? fmtTime(j.retry_at ?? j.next_run) : "—"}</td>
              <td>{j.last_status ? <Badge s={j.last_status} /> : "—"}{j.fail_count > 0 && <small class="over"> ×{j.fail_count}</small>}</td>
              <td onClick={(e) => e.stopPropagation()}><input type="checkbox" checked={j.enabled} onChange={async (e) => {
                try { await api(`/jobs/${enc(j.id)}`, { method: "PATCH", body: { enabled: (e.target as HTMLInputElement).checked } }); } catch (x) { toastErr(x); }
                reload();
              }} /></td>
            </tr>))}</tbody></table>
        {pager}
      </> : <Empty>没有符合条件的任务</Empty>}
    </>
  );
}

function ImportOpenClaw({ done }: { done: () => void }) {
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState("");
  const [rep, setRep] = useState<any>(null);
  if (!open) return <Btn onClick={() => setOpen(true)}>从 OpenClaw 导入</Btn>;
  return (
    <Card title="从 OpenClaw 导入" actions={<Btn kind="ghost" onClick={() => setOpen(false)}>关闭</Btn>} class="wide">
      <p class="muted">导入人设、记忆与定时任务；任务导入后为暂停状态。</p>
      <div class="row"><Input value={dir} onInput={setDir} placeholder="OpenClaw 目录（留空自动查找）" />
        <Btn kind="primary" onClick={async () => { try { const r = await api("/import/openclaw", { body: { dir: dir || undefined } }); setRep(r); done(); } catch (e) { toastErr(e); } }}>导入</Btn></div>
      {rep && <pre class="log">{rep.lines.join("\n")}</pre>}
    </Card>
  );
}

/** 投递目标：自动 / 设备 + 已接入的 IM 聊天（绑定过或者手填） */
export function DeliveryPicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [devs] = useLoad(() => api<any[]>("/devices"));
  const opts: [string, string][] = [["auto", "自动（在线的设备或手机，都不在就发手机通知）"], ["none", "不投递（只记录）"], ["webchat", "网页聊天"],
    ...(devs ?? []).map((d) => [`device:${d.id}`, `${d.kind === "phone" ? "手机" : "设备"} ${d.name || d.id}`] as [string, string])];
  const custom = !opts.some((o) => o[0] === value);
  return (
    <div class="row">
      <Select value={custom ? "__custom" : value} onChange={(v) => onChange(v === "__custom" ? "" : v)} options={[...opts, ["__custom", "其它（手填）"]]} />
      {custom && <Input value={value} onInput={onChange} placeholder="device:<id> / feishu:<账号>:<聊天id>" />}
    </div>
  );
}

function toLocalInput(sec: number) {
  const d = new Date(sec * 1000);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function JobForm({ j, done }: { j?: any; done: () => void }) {
  const [agents] = useLoad(() => api<any[]>("/agents"));
  const s = j?.schedule ?? { kind: "cron", expr: "0 8 * * *" };
  const [f, set] = useState({
    agent: j?.agent ?? "", worker: j?.worker ?? "", name: j?.name ?? "", kind: j?.kind ?? "agentTurn", session: j?.session ?? "isolated",
    message: j?.message ?? "", delivery: j?.delivery ?? "none", active_hours: j?.active_hours ?? "", idle_only: j?.idle_only ?? false,
    max_retries: j?.max_retries ?? 2, model: j?.model ?? "",
    skind: s.kind, at: s.kind === "at" ? toLocalInput(s.at) : toLocalInput(Date.now() / 1000 + 3600),
    every: s.kind === "every" ? String(Math.round(s.every_secs / 60)) : "60", expr: s.kind === "cron" ? s.expr : "0 8 * * *", tz: s.tz ?? "",
  });
  const hb = j?.kind === "heartbeat";
  const schedule = () => f.skind === "at" ? { kind: "at", at: new Date(f.at).getTime() / 1000 }
    : f.skind === "every" ? { kind: "every", every_secs: Number(f.every) * 60 } : { kind: "cron", expr: f.expr, ...(f.tz ? { tz: f.tz } : {}) };
  const submit = async () => {
    const body: any = { name: f.name, schedule: schedule(), message: f.message, delivery: f.delivery, active_hours: f.active_hours, idle_only: f.idle_only, max_retries: Number(f.max_retries), model: f.model };
    if (!hb) Object.assign(body, { kind: f.kind, session: f.session, worker: f.kind === "agentTurn" ? f.worker : "" });
    if (j) await api(`/jobs/${enc(j.id)}`, { method: "PATCH", body });
    else await api("/jobs", { body: { ...body, agent: f.agent || agents?.[0]?.id } });
    toast("已保存");
    done();
  };
  return (
    <Card title={j ? `编辑：${j.name}` : "新建定时任务"} actions={<Btn kind="ghost" onClick={done}>取消</Btn>}>
      {hb && <p class="muted">heartbeat 任务，可在 agent 的 Heartbeat 页设置。</p>}
      <div class="form">
        {!j && <Field label="agent"><Select value={f.agent || agents?.[0]?.id || ""} onChange={(v) => set({ ...f, agent: v })} options={(agents ?? []).map((a) => [a.id, a.name] as [string, string])} /></Field>}
        <Field label="名称"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <Field label="时间">
          <Select value={f.skind} onChange={(v) => set({ ...f, skind: v })} options={[["at", "一次性"], ["every", "固定间隔"], ["cron", "cron 表达式"]]} />
        </Field>
        {f.skind === "at" && <Field label="什么时候"><input type="datetime-local" value={f.at} onInput={(e) => set({ ...f, at: (e.target as HTMLInputElement).value })} /></Field>}
        {f.skind === "every" && <Field label="每隔（分钟）"><Input type="number" value={f.every} onInput={(v) => set({ ...f, every: v })} /></Field>}
        {f.skind === "cron" && <Field label="cron（分 时 日 月 周）" hint="如 0 8 * * *（每天 8 点）"><Input value={f.expr} onInput={(v) => set({ ...f, expr: v })} /></Field>}
        {f.skind === "cron" && <Field label="时区" hint="留空为服务器时区"><Input value={f.tz} onInput={(v) => set({ ...f, tz: v })} placeholder="Asia/Shanghai" /></Field>}
        {!hb && f.kind === "agentTurn" && <Field label="执行者" hint={f.worker ? "请选择原生 agent 作为委托人。到点加入待办，每个执行者每 5 小时最多 3 条。静默期结束后按待办设置汇报。" : ""}>
          <Select value={f.worker} onChange={worker => set({ ...f, worker })} options={[["", "自己做"], ...(agents ?? []).filter(a => a.external && !a.external.terminal).map(a => [a.id, a.name] as [string, string])]} />
        </Field>}
        {!hb && <Field label="类型"><Select value={f.kind} onChange={(v) => set({ ...f, kind: v })} options={[["agentTurn", "agentTurn"], ["systemEvent", "systemEvent"]]} /></Field>}
        {!hb && <Field label="会话" hint="isolated 每次全新上下文；main 共享日常上下文"><Select value={f.session} onChange={(v) => set({ ...f, session: v })} options={[["isolated", "isolated（独立）"], ["main", "main（主会话）"]]} /></Field>}
        <Field label="投递到"><DeliveryPicker value={f.delivery} onChange={(v) => set({ ...f, delivery: v })} /></Field>
        <Field label="活跃时段" hint="如 08:00-23:00"><Input value={f.active_hours} onInput={(v) => set({ ...f, active_hours: v })} /></Field>
        <Field label="失败重试次数"><Input type="number" value={f.max_retries} onInput={(v) => set({ ...f, max_retries: v })} /></Field>
        <Field label="模型" hint="留空使用 agent 的模型"><Input value={f.model} onInput={(v) => set({ ...f, model: v })} placeholder="provider/model" /></Field>
        <Field label="其他" wide><Toggle checked={f.idle_only} onChange={(v) => set({ ...f, idle_only: v })} label="设备正在对话时延后执行" /></Field>
        <Field label={hb ? "提示词（留空用默认的 heartbeat 提示）" : "到点交给 agent 的指令"} wide><TextArea value={f.message} onInput={(v) => set({ ...f, message: v })} rows={5} placeholder="例：讲讲今天的天气和三条科技新闻，一分钟以内" /></Field>
      </div>
      <Btn kind="primary" onClick={submit} disabled={!hb && !f.message.trim()}>保存</Btn>
    </Card>
  );
}

/** 每次运行都是全新上下文，意见只发回那个会话下次就忘了：在网页对话里说，让它顺手把任务的指令改好 */
async function reviseJob(j: any, run: any, text: string) {
  const lasting = j.kind === "heartbeat" ? "以后每次都适用的，写进你的 HEARTBEAT.md（在原来的基础上改，别丢掉原来的内容）"
    : j.schedule?.kind === "at" ? "" : `以后每次都适用的，用 cron_update 改任务 ${j.id} 的 message（在下面这份原来的指令上改，别丢掉原来的要求）`;
  const msg = `关于定时任务「${j.name}」（编号 ${j.id}）${fmtTime(run.started)} 那次：${text}\n\n先按意见把这次的重做给我看。${lasting ? `${lasting}；只针对这一次内容的不用写进去。改了指令的话把新的贴出来给我确认。` : ""}`
    + (j.message ? `\n\n原来的指令：\n${j.message}` : "") + `\n\n那次的完整输出：\n${run.output}`;
  const session = `${j.agent}:webchat:${Date.now().toString(36)}`;
  const r = await fetch("/api/admin/chat?stream=1", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent: j.agent, session, text: msg }) });
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
  void r.text().then((t) => { const e = t.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((x) => x.type === "error"); if (e) toastErr(new Error(e.error)); }).catch(() => {});
  go("sessions", `${j.agent}|${session}`);
}

function JobDetail({ j, reload }: { j: any; reload: () => void }) {
  const [edit, setEdit] = useState(false);
  const [runs, reloadRuns] = useLoad(() => api<any[]>(`/jobs/${enc(j.id)}/runs`), [j.id]);
  const [runPage, runPager] = usePage(runs ?? [], 20);
  const [open, setOpen] = useState(0);
  const [agents] = useLoad(() => api<any[]>("/agents"));
  // 陌生人建的任务，内容可能是他写的：不往你自己的对话里带。外部 agent 改不了我们的定时任务
  const canReview = !j.untrusted && agents?.some((a) => a.id === j.agent && !a.external);
  const shown = canReview && runs?.find((r) => r.id === open);
  if (edit) return <JobForm j={j} done={() => { setEdit(false); reload(); }} />;
  return (
    <>
      <div class="titlebar"><h3>{j.name} <small class="muted">{j.id}</small></h3>
        <div class="actions">
          <Btn onClick={() => go("jobs")} kind="ghost">← 返回</Btn>
          <Btn onClick={() => setEdit(true)}>编辑</Btn>
          <Btn kind="primary" onClick={async () => { const r = await api(`/jobs/${enc(j.id)}/run`, { body: {} }); toast(`运行完成：${r.status}`); reloadRuns(); reload(); }}>立即运行</Btn>
          {j.kind !== "heartbeat" && <Btn kind="danger" onClick={confirmDo("删除这个任务？", async () => { await api(`/jobs/${enc(j.id)}`, { method: "DELETE" }); reload(); go("jobs"); })}>删除</Btn>}
        </div></div>
      <Card>
        <dl class="kv">
          <dt>agent</dt><dd>{j.agent}{j.worker && " → " + j.worker}</dd><dt>时间</dt><dd>{scheduleText(j.schedule)}</dd>
          <dt>类型 / 会话</dt><dd>{j.kind} / {j.session}</dd><dt>投递</dt><dd><code>{j.delivery}</code></dd>
          <dt>活跃时段</dt><dd>{j.active_hours || "全天"}</dd><dt>状态</dt><dd>{j.enabled ? "启用" : "暂停"} · 下次 {fmtTime(j.retry_at ?? j.next_run)}</dd>
          <dt>指令</dt><dd class="pre">{j.message || "（默认 heartbeat 提示）"}</dd>
        </dl>
      </Card>
      <Card title="运行历史">
        {runs?.length ? <table><thead><tr><th>时间</th><th>结果</th><th>输出</th><th>token</th><th>费用</th><th>投递</th></tr></thead>
          <tbody>{runPage.map((r: any) => (
            <tr class={canReview && r.output ? "link" : ""} onClick={() => canReview && r.output && setOpen(open === r.id ? 0 : r.id)}><td>{fmtTime(r.started)}</td><td><Badge s={r.status} /></td>
              <td class="pre clip">{r.error || r.output}</td><td>{r.tokens_in}/{r.tokens_out}</td><td>{money(r.cost)}</td><td><code>{r.delivered || "—"}</code></td></tr>))}</tbody></table>
          : <Empty>暂无记录</Empty>}
        {runPager}
        {canReview && runs?.some((r) => r.output) && !shown && <small class="muted">点一条记录，看它改了哪些文件、逐行写意见。</small>}
      </Card>
      {shown && <ResultReview key={shown.id} id={`run-${shown.id}`} agent={j.agent} text={shown.output} session={j.kind === "heartbeat" ? `${j.agent}:heartbeat` : j.session === "main" ? `${j.agent}:main` : `${j.agent}:cron:${j.id}`}
        since={shown.started} until={(shown.finished ?? shown.started) + 5} label="开个对话让它改" hint="点行号写意见，拖动可以选多行。发出去会开一个新对话：这次的重做，以后都适用的由它改进任务的指令里。"
        send={(text) => reviseJob(j, shown, text)} />}
    </>
  );
}
