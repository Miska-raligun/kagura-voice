// 管理接口：文件版本记录（agent/history.ts）——看、比、恢复、撤销、清空
import type { Router, Req, Res } from "../http/router.ts";
import { json } from "../http/router.ts";
import type { AgentSystem } from "../agent/system.ts";
import { history } from "../agent/history.ts";

export function registerAdminHistory(r: Router, sys: AgentSystem, guard: (h: (req: Req) => Res | Promise<Res>) => (req: Req) => Res | Promise<Res>) {
  const q = (req: Req, k: string) => req.query.get(k) ?? "";
  r.add("GET", "/api/admin/history", guard(async (req) => {
    await history.settle();
    return json({ error: history.error, roots: history.roots(), versions: await history.log({ root: q(req, "root") || undefined, path: q(req, "path") || undefined, limit: Number(q(req, "limit")) || 50 }) });
  }));
  r.add("GET", "/api/admin/history/diff", guard(async (req) => json({ patch: await history.diff(q(req, "root"), q(req, "commit"), q(req, "path")) })));
  // 扩展恢复完要重新加载才用得上
  const reload = (paths: string[]) => { if (paths.some((p) => /(^|\/)extensions\//.test(p))) void sys.extensions.reloadAll().catch((e) => console.log(`[ext] ⚠️  ${e.message}`)); };
  r.add("POST", "/api/admin/history/restore", guard(async (req) => {
    const d = req.json() ?? {}, path = String(d.path ?? "");
    const out = await history.restore(String(d.root), String(d.commit), path, !!d.before);
    reload([path]);
    return json(out);
  }));
  r.add("POST", "/api/admin/history/undo", guard(async (req) => {
    const d = req.json() ?? {}, out = await history.undo(String(d.root), String(d.commit));
    reload(["extensions/"]);
    return json(out);
  }));
  r.add("DELETE", "/api/admin/history", guard(async () => { await history.clear(); return json({ ok: true }); }));
}
