// 管理接口：外部 agent（Claude Code、Codex……，走 ACP）。目录、新建、连接测试、登录、更新、批准请求。只许本机。
import path from "node:path";
import { json, type Req, type Res, type Router } from "../http/router.ts";
import type { AgentSystem } from "../agent/system.ts";
import type { AgentInfo } from "../agent/registry.ts";
import { validateCwd } from "../agent/external/host.ts";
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
export function checkExternal(x: any, dataDir: string): any {
  const out = { ...x };
  if (out.cwd !== undefined) out.cwd = validateCwd(out.cwd, dataDir);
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
    return json({ ...c, node: !!which("npx"), uv: !!which("uvx") });
  }));

  /** { id, name, registry_id | command + args, cwd, env, delegates: 哪些自己的 agent 可以派活给它 } */
  r.add("POST", "/api/admin/external", guard(async (req) => {
    const d = req.json() ?? {};
    const x = checkExternal({ cwd: d.cwd ?? "", env: d.env, command: d.command ?? "", args: d.args }, dataDir);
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

  r.add("GET", "/api/admin/approvals", guard(() => { external.approvals.seenAt = Date.now(); return json(external.approvals.list().map((a) => ({ ...a, cwd: path.normalize(a.cwd) }))); }));
  r.add("POST", "/api/admin/approvals/<id>", guard((req) => answerApproval(external.approvals, req.params.id, req.json())));
}
