// 管理接口：外部 agent（Claude Code、Codex……，走 ACP）。目录、新建、连接测试、登录、更新、批准请求。只许本机。
import path from "node:path";
import { json, type Req, type Res, type Router } from "../http/router.ts";
import type { AgentSystem } from "../agent/system.ts";
import type { AgentInfo } from "../agent/registry.ts";
import { validateCwd } from "../agent/external/host.ts";
import { open, workKey, type Work } from "../agent/external/works.ts";
import { currentBranch } from "../agent/external/git.ts";
import { hostCwd, listDistros } from "../agent/external/wsl.ts";
import { which } from "../agent/external/catalog.ts";
import type { Approvals, Decision } from "../agent/external/approvals.ts";
import { isLocal } from "./admin.ts";

const DECISIONS: Decision[] = ["once", "always", "reject"];
/** 批准请求的答复（管理界面和手机共用） */
export function answerApproval(ap: Approvals, id: string, body: any): Res {
  const d = DECISIONS.includes(body?.decision) ? (body.decision as Decision) : body?.option ? { option: String(body.option) } : null;
  if (!d) return json({ error: "要说明批准还是拒绝" }, 400);
  const r = ap.answer(Number(id), d);
  return r.ok ? json({ ok: true, text: r.text }) : json({ error: r.text }, 409);
}

/** 新建 / 修改时填的那几项，检查过再存 */
export async function checkExternal(x: any, dataDir: string): Promise<any> {
  const out = { ...x };
  if (out.wsl && !(await listDistros()).includes(out.wsl)) throw new Error(`这台电脑的 WSL 里没有 ${out.wsl}`);
  if (out.auto !== undefined && !["ask", "edits", "all"].includes(out.auto)) throw new Error("权限选项不对");
  if (out.cwd !== undefined) out.cwd = validateCwd(out.wsl ? await hostCwd(out.cwd, out.wsl) : out.cwd, dataDir);
  if (out.command !== undefined) out.command = String(out.command).trim();
  delete out.launch; delete out.version;         // 启动方式只从注册表抄，不收页面传来的
  return out;
}

export function registerAdminExternal(r: Router, sys: AgentSystem, dataDir: string, changed: () => void) {
  const { registry, external, runtime } = sys;
  const guard = (h: (req: Req) => Res | Promise<Res>) => async (req: Req): Promise<Res> => {
    if (!isLocal(req)) return json({ error: "管理接口只允许本机访问" }, 403);
    try { return await h(req); } catch (e: any) { return json({ error: String(e.message || e) }, e.status ?? 400); }
  };
  const ext = (id: string): AgentInfo => {
    const a = registry.get(id);
    if (!a?.external) throw Object.assign(new Error(`没有外部 agent ${id}`), { status: 404 });
    return a;
  };
  const idle = (id: string) => { if (runtime.activeRuns().some((x) => x.agent === id)) throw Object.assign(new Error("它正在干活，等做完或者先停掉再改"), { status: 409 }); };

  r.add("GET", "/api/admin/external/catalog", guard(async (req) => {
    const c = await external.catalog.list(req.query.get("refresh") === "1");
    return json({ ...c, node: !!which("npx"), uv: !!which("uvx"), wsl: await listDistros() });
  }));
  r.add("GET", "/api/admin/external-wsl", guard(async () => json(await listDistros())));

  /** { id, name, registry_id | command + args, cwd, env, delegates: 哪些自己的 agent 可以派活给它 } */
  r.add("POST", "/api/admin/external", guard(async (req) => {
    const d = req.json() ?? {};
    const x = await checkExternal({ wsl: String(d.wsl ?? ""), cwd: d.cwd ?? "", env: d.env, command: d.command ?? "", args: d.args, terminal: !!d.terminal && !d.registry_id }, dataDir);
    if (d.registry_id) {
      const e = (await external.catalog.list()).agents.find((a) => a.id === d.registry_id);
      if (!e) throw new Error(`注册表里没有 ${d.registry_id}`);
      Object.assign(x, { registry_id: e.id, version: e.version, launch: e.launch, command: "", args: [] });
    } else if (!x.command) throw new Error("选一个 agent，或者填启动命令");
    const a = registry.create(String(d.id ?? ""), { name: String(d.name || d.id), external: x });
    for (const id of Array.isArray(d.delegates) ? d.delegates.map(String) : []) {
      const n = registry.get(id);
      if (n && !n.external && !registry.canContact(id, a.id)) registry.update(id, { a2a: { allow: [...n.a2a.allow, a.id] } });
    }
    changed();
    console.log(`[external] ➕ ${a.id}（${x.registry_id || x.command}，${a.external!.cwd}）`);
    return json({ id: a.id }, 201);
  }));

  r.add("GET", "/api/admin/external/<id>/status", guard((req) => json(external.info(ext(req.params.id).id))));
  r.add("POST", "/api/admin/external/<id>/test", guard(async (req) => json(await external.test(ext(req.params.id)))));
  r.add("POST", "/api/admin/external/<id>/login", guard(async (req) => json(await external.login(ext(req.params.id), String(req.json()?.method ?? "")))));
  r.add("POST", "/api/admin/external/<id>/stop", guard((req) => { const a = ext(req.params.id); idle(a.id); external.stop(a.id); return json({ ok: true }); }));
  /** 换成注册表里现在的版本 */
  r.add("POST", "/api/admin/external/<id>/update", guard(async (req) => {
    const a = ext(req.params.id);
    idle(a.id);
    const e = (await external.catalog.list(true)).agents.find((x) => x.id === a.external!.registry_id);
    if (!e) throw new Error("注册表里没有它了");
    const before = a.external!.version;
    registry.update(a.id, { external: { ...a.external!, version: e.version, launch: e.launch } });
    external.stop(a.id);
    return json({ version: e.version, changed: e.version !== before });
  }));

  // ── 用量和限额 ──
  const usageOf = (a: AgentInfo) => { const s = runtime.store(a.id); return { id: a.id, name: a.name, day: s.externalUsage(1), week: s.externalUsage(7), month: s.externalUsage(30), quota: external.info(a.id).quota }; };
  r.add("GET", "/api/admin/external-usage", guard(() => json(registry.list().filter((a) => a.external && !a.external.terminal).map(usageOf))));
  r.add("POST", "/api/admin/external/<id>/quota", guard(async (req) => { const a = ext(req.params.id); await external.quota(a.id); return json(usageOf(a)); }));

  // ── 终端 ──
  const T = sys.terminals;
  const size = (d: any): [number, number] => [Math.min(500, Math.max(20, Math.trunc(Number(d?.cols)) || 100)), Math.min(200, Math.max(5, Math.trunc(Number(d?.rows)) || 30))];
  r.add("GET", "/api/admin/terminals", guard((req) => json(T.list(req.query.get("agent") ?? undefined))));
  /** { method } = 在终端里登录；不带 = 打开用终端方式接的那个 agent */
  r.add("POST", "/api/admin/external/<id>/terminal", guard(async (req) => {
    const a = ext(req.params.id), d = req.json() ?? {};
    if (!d.method && !a.external!.terminal) throw new Error("它走 ACP，直接在会话页里用");
    return json(await T.open(a.id, d.method ? `登录 ${a.name}` : a.name, await external.terminalSpec(a, d.method ? String(d.method) : undefined), ...size(d)), 201);
  }));
  r.add("GET", "/api/admin/terminals/<tid>/stream", guard((req) => {
    if (!T.list().some((t) => t.id === req.params.tid)) return json({ error: "这个终端已经关了" }, 404);
    return { status: 200, headers: {}, body: "", raw: (res) => new Promise<void>((done) => {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      let off = () => {};
      const end = () => { off(); done(); };
      res.on("close", end);
      res.flushHeaders();
      off = T.watch(req.params.tid, (s) => { if (s === null) res.end(); else res.write(s); });
    }) };
  }));
  r.add("POST", "/api/admin/terminals/<tid>/input", guard((req) => { T.write(req.params.tid, String(req.json()?.data ?? "")); return json({ ok: true }); }));
  r.add("POST", "/api/admin/terminals/<tid>/resize", guard((req) => { const [c, l] = size(req.json()); T.resize(req.params.tid, c, l); return json({ ok: true }); }));
  r.add("DELETE", "/api/admin/terminals/<tid>", guard((req) => { T.close(req.params.tid); return json({ ok: true }); }));

  // ── 外部任务 ──
  const W = () => { if (!sys.works) throw new Error("外部任务只在内置 agent 模式下可用"); return sys.works; };
  const num = (req: Req) => Number(req.params.wid);
  const live = () => new Map(runtime.activeRuns().map((x) => [x.key, x]));
  const view = (w: Work) => { const m = live(); return { ...w, runs: w.runs.map((x) => { const k = workKey(x.agent, w.id), run = m.get(`${x.agent}|${k}`); return { ...x, name: registry.get(x.agent)?.name ?? x.agent, session: k, busy: !!run || x.status === "running", stage: run?.stage ?? "" }; }) }; };
  r.add("GET", "/api/admin/works", guard(() => json(W().list().map(view))));
  r.add("GET", "/api/admin/works/<wid>", guard(async (req) => {
    const w = W().get(num(req));
    if (!w) return json({ error: "没有这个外部任务" }, 404);
    return json({ ...view(w), now: w.runs.some(open) ? await currentBranch(w.repo).catch(() => "") : "" });
  }));
  r.add("POST", "/api/admin/works", guard(async (req) => {
    const d = req.json() ?? {};
    return json(view(await W().create({ title: d.title ? String(d.title) : undefined, task: String(d.task ?? ""), agents: (Array.isArray(d.agents) ? d.agents : []).map(String), repo: d.repo ? String(d.repo) : undefined, source: "admin" })), 201);
  }));
  r.add("DELETE", "/api/admin/works/<wid>", guard((req) => { W().remove(num(req)); return json({ ok: true }); }));
  const act = (name: string, fn: (id: number, agent: string, d: any) => unknown) =>
    r.add("POST", `/api/admin/works/<wid>/<aid>/${name}`, guard(async (req) => json((await fn(num(req), req.params.aid, req.json() ?? {})) ?? { ok: true })));
  act("continue", (id, a, d) => view(W().resume(id, a, String(d.text ?? ""))));
  act("stop", (id, a) => W().stop(id, a));
  act("merge", (id, a, d) => { if (!d.into) throw new Error("要说明合并到哪个分支"); return W().merge(id, a, String(d.into)); });
  act("drop", (id, a) => W().drop(id, a));
  r.add("GET", "/api/admin/works/<wid>/<aid>/diff", guard(async (req) => {
    const file = req.query.get("file");
    if (file) return json({ patch: await W().patch(num(req), req.params.aid, String(req.query.get("tree") ?? ""), file) });
    return json(await W().measure(num(req), req.params.aid));
  }));

  r.add("GET", "/api/admin/approvals", guard(() => { external.approvals.seenAt = Date.now(); return json(external.approvals.list().map((a) => ({ ...a, cwd: path.normalize(a.cwd) }))); }));
  r.add("POST", "/api/admin/approvals/<id>", guard((req) => answerApproval(external.approvals, req.params.id, req.json())));
}
