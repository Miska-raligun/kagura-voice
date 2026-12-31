import { Workshop, afterCreate } from "../skins.tsx";
// 外部 agent（Claude Code、Codex……）：添加、连接与登录、等着批准的操作
import { useEffect, useRef, useState } from "preact/hooks";
import { api, enc, fmtTime, go } from "../api.ts";
import { TermView } from "./terminal.tsx";
import { Btn, Card, Empty, Err, Field, Input, Select, TextArea, toast, toastErr, useInterval, useLoad } from "../ui.tsx";

const envText = (e: Record<string, string>) => Object.entries(e ?? {}).map(([k, v]) => `${k}=${v}`).join("\n");
function parseEnv(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of s.split("\n")) { const i = l.indexOf("="); if (i > 0) out[l.slice(0, i).trim()] = l.slice(i + 1).trim(); }
  return out;
}
/** 命令行拆成参数，引号里的空格不拆 */
const splitArgs = (s: string) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
const joinArgs = (a: string[]) => a.map((x) => (/\s/.test(x) || !x ? `"${x}"` : x)).join(" ");
const CUSTOM = "*";
const ACCOUNTS = ["claude-acp", "codex-acp"];         // 和 host.ts 的 ACCOUNT_ENV 一致

/** 在 Windows 上跑还是在 WSL 里跑；没有 WSL 就不显示 */
function WhereField({ value, onChange, list }: { value: string; onChange: (v: string) => void; list?: string[] }) {
  const all = [...new Set([...(list ?? []), ...(value ? [value] : [])])];
  if (!all.length) return null;
  return <Field label="在哪运行" hint={value ? "用 WSL 里的登录和配置。Node.js 这些要装在 WSL 里" : "用 Windows 里的登录和配置，和 WSL 里的不通"}>
    <Select value={value} onChange={onChange} options={[["", "Windows"], ...all.map((d) => [d, `WSL：${d}`] as [string, string])]} /></Field>;
}

/** 账号限额：每一项用了多少、什么时候恢复 */
export function Quota({ q }: { q: any }) {
  const meters = (q?.pools ?? []).flatMap((p: any) => p.meters.map((m: any) => ({ ...m, pool: p.label })));
  if (!meters.length) return <span class="muted">—</span>;
  const NAME: Record<string, string> = { "5-hour limit": "5 小时", "5h limit": "5 小时", "Weekly limit": "每周", "Monthly spend limit": "每月花费" };
  return <div class="quota">{meters.map((m: any) => {
    const pct = m.usedPercent ?? (m.limit ? (m.used ?? 0) / m.limit * 100 : null), name = m.label ? NAME[m.label] ?? m.label : m.meterId === "balance" ? "余额" : m.meterId;
    return <div class={m.status === "exceeded" || (pct ?? 0) >= 100 ? "over" : ""}><span>{m.pool && !/^(Plan usage|Credits)$/.test(m.pool) ? `${m.pool} ` : ""}{name}</span>
      {pct !== null ? <><i><b style={{ width: `${Math.min(100, pct)}%` }} /></i>用了 {Math.round(pct)}%</> : m.remaining !== undefined ? `还剩 ${m.remaining} ${m.unit ?? ""}` : ""}
      {m.resetsAt && <small class="muted"> {fmtTime(Date.parse(m.resetsAt) / 1000)} 恢复</small>}</div>;
  })}</div>;
}

export function NewExternal({ list, done }: { list: any[]; done: (id?: string) => void }) {
  const [cat, , err] = useLoad(() => api("/external/catalog"));
  const natives = list.filter((a) => !a.external);
  const [f, set] = useState({ pick: "", id: "", name: "", cwd: "", cmd: "", env: "", how: "acp", wsl: "" });
  const [who, setWho] = useState<string[]>(natives.map((a) => a.id));
  const agents: any[] = cat?.agents ?? [];
  const cur = agents.find((a) => a.id === f.pick);
  const choose = (v: string) => {
    const e = agents.find((a) => a.id === v);
    const base = v === CUSTOM ? "" : v.replace(/-(acp|agent|cli|code)$/g, "").replace(/[^\w-]/g, "-").slice(0, 24);
    let id = base;
    for (let i = 2; id && list.some((a) => a.id === id); i++) id = `${base}-${i}`;
    set({ ...f, pick: v, id, name: e?.name ?? "" });
  };
  const look = useRef(async (_id:string) => {});
  const create = async () => {
    const [command, ...args] = splitArgs(f.cmd);
    const r = await api("/external", { body: { id: f.id, name: f.name || f.id, cwd: f.cwd, wsl: f.wsl, env: parseEnv(f.env), delegates: who, ...(f.pick === CUSTOM ? { command, args, terminal: f.how === "terminal" } : { registry_id: f.pick }) } });
    toast("已添加，正在连接");
    if (!(f.pick === CUSTOM && f.how === "terminal")) await afterCreate(look,r.id);
    done(r.id);
  };
  const how = cur && (f.wsl ? (cur.launch.npx ? "用 WSL 里的 npx 启动" : cur.launch.uvx ? "用 WSL 里的 uvx 启动" : cur.launch.linux ? "第一次用时下载它的程序" : "它没有能在 WSL 里跑的版本") : cur.launch.npx && cat.node ? `用 npx 启动（${cur.launch.npx.package}）` : cur.launch.uvx && cat.uv ? `用 uvx 启动（${cur.launch.uvx.package}）`
    : cur.launch.binary ? "第一次用时下载它的程序" : cur.launch.npx ? "要先装 Node.js（nodejs.org），装好重启 Kagura" : "要先装 uv（docs.astral.sh/uv），装好重启 Kagura");
  return (
    <Card title="添加外部 agent" actions={<Btn kind="ghost" onClick={() => done()}>取消</Btn>}>
      <Err msg={err || cat?.stale || ""} />
      <div class="form">
        <Field label="哪一个" hint={cur ? <>{cur.description} · {how}</> : "来自 ACP 官方注册表"}><Select value={f.pick} onChange={choose} options={[["", cat ? "选择…" : "读取中…"], ...agents.map((a) => [a.id, a.name] as [string, string]), [CUSTOM, "其它（自己填命令）"]]} /></Field>
        {f.pick === CUSTOM && <Field label="启动命令" hint={f.how === "acp" ? "它要支持 ACP（Agent Client Protocol）" : ""}><Input value={f.cmd} placeholder={f.how === "acp" ? "例如 my-agent --acp" : "例如 my-agent"} onInput={(v) => set({ ...f, cmd: v })} /></Field>}
        {f.pick === CUSTOM && <Field label="怎么接" hint={f.how === "terminal" ? "不支持 ACP 的用这个：在这里显示它的终端，你自己操作；不能派活、不能在聊天里用" : ""}><Select value={f.how} onChange={(v) => set({ ...f, how: v })} options={[["acp", "ACP"], ["terminal", "终端"]]} /></Field>}
        <WhereField value={f.wsl} list={cat?.wsl} onChange={(v) => set({ ...f, wsl: v })} />
        <Field label="项目目录" hint="它在这个目录里干活。一个项目加一个"><Input value={f.cwd} placeholder={f.wsl ? "~/myapp 或 D:\\code\\myapp" : "D:\\code\\myapp"} onInput={(v) => set({ ...f, cwd: v })} /></Field>
        <Field label="名字"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <Field label="id" hint="字母、数字、_-"><Input value={f.id} onInput={(v) => set({ ...f, id: v })} /></Field>
        {!(f.pick === CUSTOM && f.how === "terminal") && <Field label="谁可以派活给它"><div class="chips">{natives.map((a) => <a class={who.includes(a.id) ? "on" : ""} onClick={() => setWho(who.includes(a.id) ? who.filter((x) => x !== a.id) : [...who, a.id])}>{a.name}</a>)}</div></Field>}
        <Field label="环境变量" wide hint="每行一个 名字=值。用 API Key 登录的填在这里；用账号登录的留空"><TextArea rows={2} mono value={f.env} onInput={(v) => set({ ...f, env: v })} /></Field>
      </div>
      {!(f.pick === CUSTOM && f.how === "terminal") && <Workshop id={f.id} name={f.name} create={look}/>}
      <Btn kind="primary" onClick={create} disabled={!f.pick || !f.id || !f.cwd || (f.pick === CUSTOM && !f.cmd.trim())}>添加</Btn>
    </Card>
  );
}

const STATE: Record<string, string> = { stopped: "没在运行（用到时自动启动）", starting: "正在启动…", running: "运行中", error: "出错了" };

export function ExternalTab(p: { a: any; save: (p: any) => Promise<void> }) {
  return p.a.external.terminal ? <TerminalTab {...p} /> : <AcpTab {...p} />;
}

function TerminalTab({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const x = a.external;
  const [list, reload] = useLoad(() => api<any[]>(`/terminals?agent=${enc(a.id)}`), [a.id]);
  const [distros] = useLoad(() => api<string[]>("/external-wsl"));
  const [cur, setCur] = useState("");
  const [f, set] = useState({ name: a.name, cwd: x.cwd, wsl: x.wsl ?? "", env: envText(x.env), cmd: joinArgs([x.command, ...x.args]) });
  const id = list?.some((t) => t.id === cur) ? cur : list?.at(-1)?.id ?? "";
  const start = async () => { try { const t = await api(`/external/${enc(a.id)}/terminal`, { body: {} }); setCur(t.id); await reload(); } catch (e) { toastErr(e); } };
  return <>
    <Card title="终端" actions={<>{(list ?? []).length > 1 && <Select value={id} onChange={setCur} options={list!.map((t) => [t.id, `${t.id}${t.exited ? "（结束了）" : ""}`] as [string, string])} />}
      {id && <Btn small onClick={async () => { await api(`/terminals/${id}`, { method: "DELETE" }).catch(toastErr); await reload(); }}>关掉</Btn>}
      <Btn small kind="primary" onClick={start}>打开终端</Btn></>}>
      {id ? <TermView key={id} id={id} onEnd={reload} /> : <Empty>第一次打开会下载终端组件（12 MB 以内）</Empty>}
    </Card>
    <Card title="设置">
      <div class="form">
        <Field label="名字"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <WhereField value={f.wsl} list={distros} onChange={(v) => set({ ...f, wsl: v })} />
        <Field label="项目目录"><Input value={f.cwd} onInput={(v) => set({ ...f, cwd: v })} /></Field>
        <Field label="启动命令"><Input value={f.cmd} onInput={(v) => set({ ...f, cmd: v })} /></Field>
        <Field label="环境变量" wide hint="每行一个 名字=值"><TextArea rows={3} mono value={f.env} onInput={(v) => set({ ...f, env: v })} /></Field>
      </div>
      <Btn kind="primary" onClick={() => { const [command = "", ...args] = splitArgs(f.cmd); return save({ name: f.name, external: { cwd: f.cwd, wsl: f.wsl, env: parseEnv(f.env), command, args } }); }}>保存</Btn>
    </Card>
  </>;
}

function AcpTab({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const [usage, reloadUsage] = useLoad(async () => (await api<any[]>("/external-usage")).find((u) => u.id === a.id), [a.id]);
  const [term, setTerm] = useState("");
  const [distros] = useLoad(() => api<string[]>("/external-wsl"));
  const x = a.external;
  const [st, reload] = useLoad(() => api(`/external/${enc(a.id)}/status`), [a.id]);
  useInterval(reload, 3000);
  const [f, set] = useState({ name: a.name, cwd: x.cwd, wsl: x.wsl ?? "", env: envText(x.env), cmd: joinArgs([x.command, ...x.args].filter(Boolean)), mode: x.mode, auto: x.auto, account: x.account, options: { ...x.options } as Record<string, string> });
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const run = async (what: string, fn: () => Promise<any>) => {
    setBusy(what); setErr("");
    try { await fn(); } catch (e: any) { setErr(String(e?.message ?? e)); }
    setBusy(""); reload();
  };
  const [queue, refresh] = useLoad(() => api<any>("/tasks"));
  useInterval(refresh, 10000);
  const pending = queue?.tasks.filter((t: any) => t.worker === a.id && ["queued", "running"].includes(t.status));
  const test = () => run("test", async () => { await api(`/external/${enc(a.id)}/test`, { body: {} }); toast("连接正常"); await reloadUsage(); });
  // 刚加进来 / 还没连过：自动连一次，好知道登录没有、有哪些模式
  useEffect(() => { if (st && st.state === "stopped" && !st.modes.length && !busy) void test(); }, [!!st]);
  const saveAll = () => {
    const [command = "", ...args] = splitArgs(f.cmd);
    return save({ name: f.name, external: { cwd: f.cwd, wsl: f.wsl, env: parseEnv(f.env), mode: f.mode, auto: f.auto, account: f.account, options: f.options, ...(x.registry_id ? {} : { command, args }) } });
  };
  const ask = st?.modes.find((m: any) => m.value === st.askMode);
  return <>
    <Card title="连接" actions={<>
      <Btn small onClick={() => go("tasks", "new|" + a.id)}>定时派发</Btn>
      <Btn small onClick={() => go("tasks")}>待办{pending && " · 排队或进行中 " + pending.length}</Btn>
      <Btn small onClick={test} disabled={!!busy}>{busy === "test" ? "连接中…" : "测试连接"}</Btn>
      {x.registry_id && <Btn small disabled={!!busy} onClick={() => run("update", async () => { const r = await api(`/external/${enc(a.id)}/update`, { body: {} }); toast(r.changed ? `已换到 ${r.version}` : "已经是最新的"); })}>检查更新</Btn>}
      {(st?.state === "running" || st?.state === "starting") && <Btn small disabled={!!busy && st.state === "running"} onClick={() => run("stop", () => api(`/external/${enc(a.id)}/stop`, { body: {} }))}>停止进程</Btn>}</>}>
      <div>{st?.state === "starting" && st.stage ? st.stage : STATE[st?.state ?? "stopped"]}{st?.title ? ` · ${st.title} ${st.version}` : x.version ? ` · ${x.version}` : ""}{st?.sessions ? ` · ${st.sessions} 个会话` : ""}</div>
      <Err msg={err || st?.error || ""} />
      {st && st.state === "running" && !st.needLogin && (st.modes.length || st.settings.length) && !st.askMode ? <div class="errbox">它没有「每次都问」的模式：执行命令、改文件可能不会先问你。要它问，得在它自己的配置里设。</div> : null}
      {st?.needLogin && <div class="errbox">
        <div>还没登录。</div>
        {st.auth.map((m: any) => <div style="margin:6px 0"><Btn small kind="primary" disabled={!!busy} onClick={() => run("login", async () => {
          if (m.type === "terminal") { setTerm((await api(`/external/${enc(a.id)}/terminal`, { body: { method: m.id } })).id); return; }
          await api(`/external/${enc(a.id)}/login`, { body: { method: m.id } }); toast("登录好了"); })}>{busy === "login" ? "等你登录…" : m.name}</Btn> <small class="muted">{m.description}</small></div>)}
        <small class="muted">用 API Key 的填在下面的环境变量里。按钮不管用时，在这台电脑的终端里打开它自己的程序登录一次，再点「测试连接」。</small>
      </div>}
      {term && <><p>在下面登录，登录好了会自动重新连接。 <Btn small onClick={async () => { await api(`/terminals/${term}`, { method: "DELETE" }).catch(() => {}); setTerm(""); await test(); }}>登录好了</Btn></p>
        <TermView key={term} id={term} onEnd={() => { void test(); }} /></>}
    </Card>
    <Card title="用量和限额" actions={<Btn small disabled={!!busy || st?.state !== "running"} onClick={() => run("quota", async () => { await api(`/external/${enc(a.id)}/quota`, { body: {} }); await reloadUsage(); })}>刷新限额</Btn>}>
      {usage && <div>今天 {(usage.day.input + usage.day.output).toLocaleString()} token · 7 天 {(usage.week.input + usage.week.output).toLocaleString()} · 30 天 {(usage.month.input + usage.month.output).toLocaleString()}{usage.month.usd ? `（按 API 价折合 $${usage.month.usd.toFixed(2)}）` : ""}</div>}
      {usage?.quota?.pools.length ? <Quota q={usage.quota} /> : <small class="muted">账号限额：{st?.state === "running" ? "它没有报" : "连上以后才查得到"}</small>}
    </Card>
    <Card title="设置">
      <div class="form">
        <Field label="名字"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <WhereField value={f.wsl} list={distros} onChange={(v) => set({ ...f, wsl: v })} />
        <Field label="项目目录" hint="它从这里开始干活；能不能碰外面的文件由它自己的权限管"><Input value={f.cwd} onInput={(v) => set({ ...f, cwd: v })} /></Field>
        {!x.registry_id && <Field label="启动命令"><Input value={f.cmd} onInput={(v) => set({ ...f, cmd: v })} /></Field>}
        {st?.modes.length ? <Field label="权限模式" hint={st.modes.find((m: any) => m.value === (f.mode || st.askMode))?.description || (!f.mode && !ask ? "它没有「每次都问」的模式，哪些操作会问由它自己定" : "")}>
          <Select value={f.mode} onChange={(v) => set({ ...f, mode: v })} options={[["", ask ? `默认：先问我（${ask.name}）` : `默认（${st.modes.find((m: any) => m.value === st.mode)?.name ?? st.mode}）`], ...st.modes.map((m: any) => [m.value, m.name] as [string, string])]} /></Field> : null}
        <Field label="外部任务里" hint={f.auto === "all" ? "副本不是沙箱：它执行的命令能碰到副本外面的东西" : f.auto === "edits" ? "副本里的文件随便改，执行命令、碰副本外面的照样问你" : "夜里做的待办没人批准，要问的都会跳过"}>
          <Select value={f.auto} onChange={(v) => set({ ...f, auto: v })} options={[["edits", "改文件不问，命令要问"], ["ask", "都要问"], ["all", "都不问"]]} /></Field>
        {ACCOUNTS.includes(x.registry_id) && <Field label="账号" hint="留空 = 这台电脑上登录的那个；填个名字就单独登录一个（不带你原来的个人配置）"><Input value={f.account} placeholder="例如 work" onInput={(v) => set({ ...f, account: v })} /></Field>}
        {st?.settings.map((o: any) => <Field label={o.name}><Select value={f.options[o.id] ?? ""} onChange={(v) => set({ ...f, options: { ...f.options, [o.id]: v } })}
          options={[["", `默认（${o.choices.find((c: any) => c.value === o.current)?.name ?? o.current}）`], ...o.choices.map((c: any) => [c.value, c.name] as [string, string])]} /></Field>)}
        <Field label="环境变量" wide hint="每行一个 名字=值"><TextArea rows={3} mono value={f.env} onInput={(v) => set({ ...f, env: v })} /></Field>
      </div>
      <Btn kind="primary" onClick={saveAll}>保存</Btn>
    </Card>
  </>;
}

/** 外部 agent 等着批准的操作：不管在哪一页都浮在右下角 */
export function ApprovalBar() {
  const [list, setList] = useState<any[]>([]);
  const load = () => api<any[]>("/approvals").then(setList).catch(() => {});
  useEffect(() => { void load(); }, []);
  useInterval(load, 2000);
  const answer = async (id: number, option: string | null) => {
    try { const r = await api(`/approvals/${id}`, { body: option ? { option } : { decision: "reject" } }); toast(r.text); } catch (e) { toastErr(e); }
    await load();
  };
  if (!list.length) return null;
  return <div class="approvals">{list.map((a) => (
    <div class="approval">
      <div><b>{a.agentName}</b> 想{a.action} <small class="muted">#{a.id}</small> <a class="small" onClick={() => go("sessions", `${a.agent}|${a.session}`)}>看过程</a></div>
      <pre>{a.detail}</pre>
      <small class="muted">{a.cwd}</small>
      <div class="actions">{a.options.map((o: any) => <Btn small kind={o.kind === "allow_once" ? "primary" : undefined} onClick={() => answer(a.id, o.id)}>{o.name}</Btn>)}
        {!a.options.some((o: any) => String(o.kind).startsWith("reject")) && <Btn small onClick={() => answer(a.id, null)}>拒绝</Btn>}</div>
    </div>))}</div>;
}
