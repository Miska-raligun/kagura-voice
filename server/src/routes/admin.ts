import { saveCharge, readCharge, chargeSamples } from "../charge.ts";
import {installModel,runtime as cubismRuntime} from "../visual/model.ts";
import {Follow} from "../visual/follow.ts";
import {Jobs} from "../visual/jobs.ts";
// 管理接口 /api/admin/*（§7 的后端；页面在 M8）。**只允许本机访问**：来源不是 127.0.0.1 / ::1 一律 403。
// 设备接口照常监听局域网，/monitor 保持原样（局域网 + API_TOKEN）。
import { VERSION } from "../cli.ts";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { readConfigFile } from "../config.ts";
import { packagedFrames } from "../visual/bundled.ts";
import { readSkins, saveSkin, imageType, imageService, generate } from "../skins.ts";
import { baseSkin, bundledCharacter, localId } from "../appearance.ts";
import { bytes, json, viaProxy, type Req, type Res, type Router } from "../http/router.ts";
import type { Ctx } from "../ctx.ts";
import type { AgentSystem } from "../agent/system.ts";
import { DEFAULT_AGENT_NAME, SOUL_FILES, templates } from "../agent/registry.ts";
import { health } from "../agent/health.ts";
import { history, OWNER } from "../agent/history.ts";
import { registerAdminHistory } from "./admin-history.ts";
import { logFilePath } from "../util/logfile.ts";
import { SHARED_FILES, SHARED_TEMPLATES, isShared, ownExtra, sharedDir, sharedPath } from "../agent/persona.ts";
import { POLICY, applyToolPolicy } from "../agent/toolpolicy.ts";
import { BUDGETS, LOADOUT, SCENES, PROMPT_FILES, PRIVATE_FILES, TOC_FILES, applyBudgets, applyLoadout } from "../agent/soul.ts";
import { Memories } from "../agent/tools/memory.ts";
import { importOpenClaw, findOpenClawDirs, describeImport } from "../agent/import-openclaw.ts";
import { scheduleFrom } from "../agent/tools/cron.ts";
import { parseWhen } from "../agent/tools/tasks.ts";
import { nextWindowStart } from "../agent/tasks.ts";
import { inActiveHours } from "../agent/cron.ts";
import { Roles } from "../roles.ts";
import { parseToolsConfig, parseVoicePush } from "../config.ts";
import { SpeechHub, speechReady, parseSpeechConfig, minimaxClone, minimaxActivate, minimaxListCloned } from "../voice/hub.ts";
import { ClonedVoices } from "../voice/minimax-voices.ts";
import { GLOBAL_OWNER } from "../agent/skills.ts";
import { registerAdminChat } from "./admin-chat.ts";
import { registerAdminExternal, checkExternal } from "./admin-external.ts";
import { registerAdminPlugins } from "./admin-plugins.ts";
import { restartSelf } from "../util/restart.ts";
import { unzip } from "../util/zip.ts";
import { resolveInside } from "../agent/paths.ts";
import { applyProxy, activeProxy, proxyStatus, forgetRoutes } from "../util/proxy.ts";
import { search } from "../agent/tools/web.ts";
import { runShell, shellFor, clipOutput } from "../agent/tools/exec.ts";
import { ModelRegistry } from "../agent/models.ts";
import { gracefulExit } from "../util/shutdown.ts";
import { OpenAIEmbedder } from "../agent/memory.ts";
import { loadCases, saveCases, runCases, mineCandidates } from "../agent/recall-eval.ts";

const LOCAL = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
/**
 * 管理接口只许本机浏览器（或本机的 curl）用。光看来源地址不够：
 *   · 你电脑上打开的任何网页都能往 127.0.0.1 发请求（跨站请求伪造）——带 Origin / Sec-Fetch-Site 的跨站请求一律拒绝；
 *   · DNS 重绑定能让恶意域名指向 127.0.0.1——Host 头必须是本机地址。
 * 这两条不挡住，恶意网页就能借管理接口装扩展包、执行命令。
 */

export const isLocal = (req: Req) => {
  if (!LOCAL.has(req.remoteAddr)) return false;
  if (viaProxy(req)) return false;
  if (!LOCAL_HOST.test(req.header("Host"))) return false;
  // 从别的网站点链接打开管理界面（顶层导航、GET）可以；跨站的其它请求不行
  if (req.header("Sec-Fetch-Site") === "cross-site" && !(req.method === "GET" && req.header("Sec-Fetch-Mode") === "navigate")) return false;
  const origin = req.header("Origin");
  if (origin && origin !== "null" && !(req.method === "GET" && req.header("Sec-Fetch-Mode") === "navigate")) {
    try { if (!LOCAL_HOST.test(new URL(origin).host)) return false; } catch { return false; }
  } else if (origin === "null") return false;
  return true;
};

type H = (req: Req) => Res | Promise<Res>;

export function registerAdmin(r: Router, ctx: Ctx, sys: AgentSystem) {
  const { registry, runtime, memories, a2a, skills } = sys;
  const models = { list: () => sys.models.list(), defaultRef: () => sys.models.defaultRef(), cheapRef: () => sys.models.cheapRef() };
  const sched = () => sys.scheduler!;
  const guard = (h: H): H => async (req) => {
    if (!isLocal(req)) return json({ error: "管理接口只允许本机访问" }, 403);
    try { return await h(req); }
    catch (e: any) { return json({ error: String(e.message || e) }, e.status ?? 400); }
  };
  registerAdminHistory(r, sys, guard);
  // 管理界面里改技能、扩展、设置……不一个个接：成功的写操作之后扫一遍这几处
  r.after = (req, res) => {
    if (req.method !== "GET" && res.status < 300 && /^\/api\/admin\/(agents|skills|extensions|packages|mcp|config|channels|external|devices|models)\b/.test(req.path)) history.touch(["settings", "global"], OWNER, "在管理界面修改");
  };
  const get = (p: string, h: H) => r.add("GET", p, guard(h));
  const post = (p: string, h: H) => r.add("POST", p, guard(h));
  const put = (p: string, h: H) => r.add("PUT", p, guard(h));
  const patch = (p: string, h: H) => r.add("PATCH", p, guard(h));
  const del = (p: string, h: H) => r.add("DELETE", p, guard(h));
  // 管理界面编辑人设 / 记忆文件的保存（2026-11，多 agent 共享文件的并发）：页面打开以后，她可能记了新的（memory_write）、整理改过、别的 agent 改过；
  // 直接保存会把这些盖掉。读的时候给个版本（内容 sha1），存的时候带回来（base），对不上就 409、让主人刷新再改。不带 base 的老页面照旧直接存
  const fileVersion = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
  const staleSave = (p: string, base: unknown): Res | null => {
    if (typeof base !== "string" || !base) return null;
    const cur = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    return fileVersion(cur) === base ? null : json({ error: "这个文件在你打开之后被改过了（她记了新东西、整理过，或者别的 agent 改过），为了不把那些改动盖掉没有保存。先复制你改的内容，点「重新加载」看最新的再改", stale: true }, 409);
  };
  const agentOr404 = (id: string) => {
    const a = registry.get(id);
    if (!a) throw Object.assign(new Error(`没有 agent ${id}`), { status: 404 });
    return a;
  };
  const view = (id: string) => { const { dir, workspace, ...rest } = agentOr404(id); return { ...rest, workspace, ...(rest.external ? { device_role: undefined } : {}) }; };
  /** agent 增删改之后：角色表、heartbeat 任务跟着变 */
  const changed = () => {
    // OpenClaw 模式下设备角色仍来自 config.roles，不跟着 agent 列表变
    if (ctx.brain.kind === "pi") ctx.setRoles(new Roles(registry.roleDefs(), ctx.dirs.rolesFile));
    sched().syncHeartbeats();
  };

  /**
   * 上手清单（设置 →「快速开始」）：名字、模型、语音，然后是「怎么和她说话」的几种方式，每步做没做完。
   * 必需的只有模型（网页聊天随时能用）；语音在接了硬件设备或手机之后才算必需。硬件设备、手机、飞书 / QQ、图片、名字都是可选的——
   * 不假定主人有哪种设备（以前把 CoreS3 当成必选，没有它的人永远「还差一步」）
   */
  const hasDefaultModel = () => models.list().some(m => m.ref === models.defaultRef());
  const setupStatus = () => {
    const sp = ctx.cfg.speech;
    const asr = speechReady(ctx.cfg, "asr"), tts = speechReady(ctx.cfg, "tts");
    const t = Date.now() / 1000;
    const phones = new Set((ctx.clients?.list() ?? []).map((c) => c.id));
    const devs = [...ctx.hb.devices.entries()].filter(([id]) => !phones.has(id)).map(([id, rec]) => ({ id, online: t - rec.ts < 180 }));
    const countJpg = (dir: string): number => {
      let n = 0;
      try { for (const e of fs.readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? countJpg(path.join(dir, e.name)) : /\.(jpe?g|png|webp)$/i.test(e.name) ? 1 : 0; } catch { /* 还没传过 */ }
      return n;
    };
    const first = registry.native()[0];
    const ims = sys.channels.status().filter((c) => c.enabled);
    const voiceNeeded = devs.length > 0 || phones.size > 0;
    const steps = {
      // 名字：首次启动的默认 agent 叫「小助手」，起个名字就算做完（不想改也不影响用）
      name: { done: !!first && first.name !== DEFAULT_AGENT_NAME, optional: true, agent: first?.id ?? "", name: first?.name ?? "" },
      model: { done: hasDefaultModel(), ref: models.defaultRef() },
      voice: { done: asr && tts, optional: true, asr, tts, asr_provider: sp.asr, tts_provider: sp.tts },
      device: { done: devs.length > 0, optional: true, devices: devs },
      phone: { done: phones.size > 0, optional: true },
      im: { done: ims.length > 0, optional: true, channels: ims.map((c) => ({ kind: c.kind, name: c.name, state: c.state })) },
      images: { done: countJpg(path.join(ctx.cfg.dataDir, "device_files", "resource")) + countJpg(path.join(ctx.cfg.dataDir, "app_images")) > 0, optional: true, relevant: voiceNeeded },
    };
    return { steps, left: Object.values(steps).filter((s: any) => !s.done && !s.optional).length, brain: ctx.brain.kind, version: VERSION };
  };
  get("/api/admin/setup", () => json(setupStatus()));

  // ── 总览 ──
  get("/api/admin/overview", () => {
    const today = new Date().toISOString().slice(0, 10);
    return json({
      agents: registry.list().map((a) => {
        const day = runtime.store(a.id).usageByDay(1).find((d: any) => d.day === today) as any;
        return { id: a.id, name: a.name, model: a.external ? "外部 agent" : a.model || models.defaultRef(), today: day ?? { calls: 0, cost: 0 } };
      }),
      devices: deviceList().map((d) => ({ id: d.id, kind: d.kind, name: d.name, online: d.online, secs_ago: d.secs_ago, agent: d.agent })),
      failing_jobs: sched().list().filter((j) => j.last_status === "error"),
      heartbeats: sched().list().filter((j) => j.kind === "heartbeat").map((j) => ({ agent: j.agent, enabled: j.enabled, last_status: j.last_status, last_run: j.last_run })),
      models: models.list(),
      setup_needed: !hasDefaultModel(), setup_left: setupStatus().left,
      version: VERSION, update: ctx.updates?.info ?? null,
      channels: sys.channels.status(),
      runs: runtime.activeRuns(),
    });
  });
  // ── 运行状况：每天多少轮、成功多少、失败按类、兜底动作各几次；最近的异常 ──
  get("/api/admin/health", (req) => {
    const days = Math.min(30, Math.max(1, Number(req.query.get("days") ?? 7)));
    return json({ days: health.summary(days), recent: health.recent(Math.min(500, Number(req.query.get("limit") ?? 100)), req.query.get("kind") ?? "") });
  });
  // ── 日志：读 kagura.log 末尾，按关键词 / 只看问题筛（不用再去翻文件）──
  get("/api/admin/logs", (req) => {
    const file = logFilePath();
    if (!file || !fs.existsSync(file)) return json({ lines: [], file: "" });
    const q = (req.query.get("q") ?? "").trim().toLowerCase();
    const issues = req.query.get("level") === "issues";
    const want = Math.min(2000, Math.max(50, Number(req.query.get("lines") ?? 500)));
    // 只读末尾一段（日志最大 5MB），够看最近的事
    const size = fs.statSync(file).size;
    const len = Math.min(size, 3 * 1024 * 1024);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(len);
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    let lines = buf.toString("utf8").split("\n");
    if (len < size) lines.shift();                 // 第一行多半被截了半截
    const ISSUE = /⚠️|❌|🛑|🔁|💭|🫥|📏|\[crash\]|\[exit\]|ERROR|WARN|失败|出错|超时|429|没有正常退出/;
    lines = lines.filter((l) => l && (!issues || ISSUE.test(l)) && (!q || l.toLowerCase().includes(q)));
    return json({ lines: lines.slice(-want), total: lines.length, file, size });
  });
  // ── 正在运行的任务：看谁占着会话、手动终止 ──
  get("/api/admin/runs", () => json(runtime.activeRuns()));
  post("/api/admin/runs/cancel", (req) => {
    const key = String((req.json() ?? {}).key ?? "");
    return runtime.cancelRun(key) ? json({ status: "ok" }) : json({ error: "这一轮已经结束了" }, 404);
  });
  get("/api/admin/meta", () => json({
    budgets: BUDGETS, soul_files: SOUL_FILES,
    loadout: { scenes: SCENES, files: PROMPT_FILES, private: [...PRIVATE_FILES], toc: [...TOC_FILES], current: LOADOUT },
    tool_policy: POLICY,
    tools: runtime.allToolNames(registry.default()),
    fake: ctx.cfg.fakeProviders,
  }));
  get("/api/admin/models", () => json({ default: models.defaultRef(), cheap: models.cheapRef(), models: models.list() }));

  get("/api/admin/appearance/presets/<id>", req => {
    const id = req.params.id;
    if (id !== "kagura" && id !== "rin") return json({ error: "没有这个预设" }, 404);
    return json(packagedFrames(id));
  });
  get("/api/admin/appearance", () => json({ service: imageService() }));
  post("/api/admin/appearance/generate", async req => json(await generate(req.json())));
  const follow=new Follow(ctx,id=>agentOr404(id).dir);
  get("/api/admin/appearance/targets", () => json(registry.list().filter(a => !a.external?.terminal).map(a => {
    const saved = readSkins(a.dir)[0];
    const skin = saved?.skin ?? baseSkin(a.id);
    return { id: a.id, name: a.name, skin: skin.name, ready: !!saved?.core || !!bundledCharacter(skin) };
  })));
  const policy="/api/admin/devices/<id>/visual";
  get(policy, req => {
    const id = req.params.id;
    const target = follow.get(id);
    let actions: string[] = [], frameCount = 0;
    if (target.manifestHash) {
      try {
        const manifest = follow.target(id);
        if ("body" in manifest) {
          const files = JSON.parse(manifest.body).files;
          actions = Object.keys(files);
          frameCount = new Set(Object.values<string[]>(files).map(f => f[0])).size;
        }
      } catch { /* Keep recovery controls available even after a missing package. */ }
    }
    return json({ ...target, actions, frameCount, capable: ctx.hb.devices.get(id)?.data.visual === 1 });
  });
  post(policy,req=>json(follow.configure(req.params.id,req.json())));
  post(policy+"/select",req=>json(follow.choose(req.params.id,req.json().owner,req.json().agent)));
  r.get("/device/visual/<id>",req=>json(follow.target(req.params.id)));
  r.get("/device/visual/<id>/<hash>",req=>bytes(follow.target(req.params.id,req.params.hash) as Buffer,"image/jpeg"));
  r.post("/device/visual/<id>",req=>{
   try{return json(follow.ack(req.params.id,req.json()))}catch{return json({error:"stale selection"},409)}
  });
  const modelUpload="/api/admin/appearance/model";
  r.localLimits.set(modelUpload,32*1024*1024);
  post(modelUpload,req=>json(installModel(agentOr404(req.query.get("agent")||"").dir,req.body)));
  get("/api/admin/appearance/runtime",()=>bytes(cubismRuntime(),"application/javascript",{"Cache-Control":"no-store"}));
  get("/api/admin/agents/<id>/models/<model>/<file>",req=>{
    const {model,file,id}=req.params;
    if(!localId(model)||!(file==="index"||localId(file)))return json({},404);
    const f=path.join(agentOr404(id).dir,"models",model,file==="index"?"index.json":file);
    return bytes(fs.readFileSync(f),file==="index"?"application/json":"application/octet-stream",{"X-Content-Type-Options":"nosniff"})
  });
  const jobs = new Jobs(path.join(ctx.cfg.dataDir,"appearance-jobs"));
  post("/api/admin/appearance/jobs", req=>json(jobs.start(req.json())));
  get("/api/admin/appearance/jobs/<id>", req=>json(jobs.get(req.params.id)));
  post("/api/admin/appearance/jobs/<id>/cancel", req=>json(jobs.cancel(req.params.id)));
  const skins = "/api/admin/agents/<id>/skins";
  get(skins, req => json(readSkins(agentOr404(req.params.id).dir)));
  post(skins, req => json(saveSkin(agentOr404(req.params.id).dir, req.json())));
  get(skins + "/<image>", req => {
    if (!localId(req.params.image)) return json({error:"图片不存在"},404);
    const file = path.join(agentOr404(req.params.id).dir, "portraits", req.params.image);
    const data = fs.existsSync(file) ? fs.readFileSync(file) : null;
    return data && imageType(data) ? bytes(data,imageType(data),{"X-Content-Type-Options":"nosniff"}) : json({error:"图片不存在"},404);
  });
  // ── Agents ──
  get("/api/admin/agents", () => json(registry.list().map((a) => view(a.id))));
  post("/api/admin/agents", (req) => {
    const d = req.json() ?? {};
    const { id, copy_from, external: _x, ...cfg } = d;          // 外部 agent 从 /external 建
    const a = registry.create(String(id ?? ""), cfg);
    if (copy_from) {
      const src = agentOr404(copy_from);
      for (const f of SOUL_FILES) if (f !== "MEMORY.md" && fs.existsSync(path.join(src.workspace, f))) fs.copyFileSync(path.join(src.workspace, f), path.join(a.workspace, f));
    }
    changed();
    return json(view(a.id), 201);
  });
  get("/api/admin/agents/<id>", (req) => json(view(req.params.id)));
  patch("/api/admin/agents/<id>", async (req) => {
    agentOr404(req.params.id);
    const { id: _ignore, ...p } = req.json() ?? {};
    if (p.external) {
      if (runtime.activeRuns().some((r) => r.agent === req.params.id)) return json({ error: "它正在干活，等做完或者先停掉再改" }, 409);
      p.external = await checkExternal({ wsl: agentOr404(req.params.id).external?.wsl ?? "", ...p.external }, ctx.cfg.dataDir);
    }
    const before = agentOr404(req.params.id).workspace;
    const a = registry.update(req.params.id, p);
    if (a.workspace !== before) {
      memories.forget(a.id);          // 记忆索引按旧目录建的
      console.log(`[agent] 📁 ${a.id} 的工作目录 → ${a.workspace}`);
    }
    if (p.external) sys.external.stop(a.id);         // 下一句按新设置重新起
    changed();
    return json(view(req.params.id));
  });
  del("/api/admin/agents/<id>", (req) => {
    if (agentOr404(req.params.id).external) {
      if (sys.works?.holds(req.params.id)) return json({ error: "它还有没处理的外部任务，先合并或丢弃" }, 409);
      sys.external.stop(req.params.id);
      sys.terminals.closeAll(req.params.id);
    }
    runtime.closeStore(req.params.id);
    memories.forget(req.params.id);
    registry.remove(req.params.id);
    changed();
    return json({ status: "ok" });
  });

  // 人设 / 记忆文件：?path=SOUL.md 或 ?path=memory/2026-10-23.md
  const filePath = (id: string, rel: string) => {
    const a = agentOr404(id);
    if ((SOUL_FILES as readonly string[]).includes(rel)) return path.join(a.workspace, rel);
    return Memories.memoryPath(a, rel);
  };
  get("/api/admin/agents/<id>/files", (req) => {
    const a = agentOr404(req.params.id);
    const list: { path: string; size: number; shared?: boolean; extra?: number }[] = [...SOUL_FILES].map((f) => {
      const p = path.join(a.workspace, f);
      const size = fs.existsSync(p) ? fs.statSync(p).size : 0;
      // 共享的三份：extra = 这个 agent 自己多出来的字数（0 = 只用共享的）
      if (!sharedDir() || !isShared(f)) return { path: f as string, size };
      const extra = ownExtra(fs.readFileSync(sharedPath(f), "utf8"), size ? fs.readFileSync(p, "utf8") : "");
      return { path: f as string, size, shared: true, extra: Array.from(extra).length };
    });
    for (const f of fs.readdirSync(path.join(a.workspace, "memory")).sort().reverse()) if (f.endsWith(".md")) list.push({ path: `memory/${f}`, size: fs.statSync(path.join(a.workspace, "memory", f)).size });
    // 主题页（整理时从 MEMORY.md 拆出来的）
    const td = path.join(a.workspace, "topics");
    if (fs.existsSync(td)) for (const f of fs.readdirSync(td).sort()) if (f.endsWith(".md")) list.push({ path: `topics/${f}`, size: fs.statSync(path.join(td, f)).size });
    return json(list);
  });
  get("/api/admin/agents/<id>/file", (req) => {
    const p = filePath(req.params.id, req.query.get("path") ?? "");
    const content = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    return json({ path: req.query.get("path"), content, version: fileVersion(content) });
  });
  put("/api/admin/agents/<id>/file", (req) => {
    const rel = req.query.get("path") ?? "";
    const p = filePath(req.params.id, rel);
    const body = req.json() ?? {};
    const content = body.content;
    if (typeof content !== "string") return json({ error: "content 必须是字符串" }, 400);
    const stale = staleSave(p, body.base);
    if (stale) return stale;
    history.write(p, content, "在管理界面修改", OWNER);
    return json({ status: "ok", path: rel, chars: Array.from(content).length, version: fileVersion(content) });
  });

  // ── 共享人设（USER / AGENTS / TOOLS 全家一份，agent 自己的同名文件只写补充）与恢复默认 ──
  const sharedFileOr400 = (rel: string) => { if (!sharedDir() || !isShared(rel)) throw Object.assign(new Error("只有 USER.md / AGENTS.md / TOOLS.md 是共享的"), { status: 400 }); return sharedPath(rel); };
  get("/api/admin/shared/files", () => json(sharedDir() ? SHARED_FILES.map((f) => ({ path: f, size: fs.existsSync(sharedPath(f)) ? fs.statSync(sharedPath(f)).size : 0 })) : []));
  get("/api/admin/shared/file", (req) => {
    const rel = req.query.get("path") ?? "";
    const p = sharedFileOr400(rel);
    const content = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
    return json({ path: rel, content, version: fileVersion(content) });
  });
  put("/api/admin/shared/file", (req) => {
    const rel = req.query.get("path") ?? "";
    const p = sharedFileOr400(rel);
    const body = req.json() ?? {};
    const content = body.content;
    if (typeof content !== "string") return json({ error: "content 必须是字符串" }, 400);
    const stale = staleSave(p, body.base);
    if (stale) return stale;
    history.write(p, content, "在管理界面修改", OWNER);
    return json({ status: "ok", path: rel, chars: Array.from(content).length, version: fileVersion(content) });
  });
  // 记忆整理（agent/tidy.ts）：看上次结果、立即整理一次
  // running：正在整理的 agent → { stage 做到哪一步, since 这一步开始的时刻, started 整趟开始的时刻 }，页面据此显示进度
  get("/api/admin/memory-tidy", async () => {
    const { describe, RESUME_MAX, RESUME_GAP_MS } = await import("../agent/tidy.ts");
    const last = Object.fromEntries(Object.entries(sys.tidy?.all() ?? {}).map(([k, r]) => [k, { ...r, text: describe(r) }]));
    // pending：没做完的整理（进度存着，会自动接着做；fails 到上限就停下等主人再点）
    const pending = Object.fromEntries(registry.native().map((a: any) => [a.id, sys.tidy?.pending(a.id) ?? []]).filter(([, v]) => (v as any[]).length));
    return json({ every_days: ctx.cfg.memoryTidy?.everyDays ?? 7, last, running: sys.tidy?.progress() ?? {}, pending, resume_max: RESUME_MAX, resume_gap_min: Math.round(RESUME_GAP_MS / 60_000) });
  });
  post("/api/admin/agents/<id>/memory-tidy", async (req) => {
    const a = agentOr404(req.params.id);
    if (!sys.tidy) return json({ error: "记忆整理只在内置 agent 模式下可用" }, 400);
    const { describe } = await import("../agent/tidy.ts");
    const body = req.json() ?? {};
    const scope = body.scope === "memory" || body.scope === "docs" ? body.scope : "all";
    // background：马上返回，页面轮询 GET /api/admin/memory-tidy 看进度和结果（记忆多的要好几分钟，干等着浏览器看不出在干什么）
    if (body.background) {
      if (sys.tidy.progress()[a.id]) return json({ started: false, running: true });
      void sys.tidy.run(a.id, "manual", Date.now(), scope).catch((e) => console.log(`[tidy] ⚠️  ${a.id} 整理出错: ${e?.message ?? e}`));
      return json({ started: true });
    }
    const r = await sys.tidy.run(a.id, "manual", Date.now(), scope);
    return json({ ...r, text: describe(r) });
  });
  /** 改之前先把原文件留一份：<目录>/.persona-backup-<时间>/<文件> */
  const backupFile = (dir: string, rel: string) => {
    const p = path.join(dir, rel);
    if (!fs.existsSync(p) || !fs.readFileSync(p, "utf8").trim()) return "";
    const d = new Date();
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;
    const bdir = path.join(dir, `.persona-backup-${stamp}`);
    fs.mkdirSync(bdir, { recursive: true });
    fs.copyFileSync(p, path.join(bdir, rel));
    return path.relative(dir, path.join(bdir, rel)).split(path.sep).join("/");
  };
  /** 恢复默认：agent = 某个 id / "*"（所有 agent）/ "_shared"（共享那份）。MEMORY.md 不行——那是她的记忆，不是设定 */
  post("/api/admin/persona/reset", (req) => {
    const { agent, path: rel } = req.json() ?? {};
    if (!(SOUL_FILES as readonly string[]).includes(rel) || rel === "MEMORY.md") return json({ error: "这个文件不能恢复默认" }, 400);
    if (agent === "_shared") {
      const p = sharedFileOr400(rel);
      const backup = backupFile(path.dirname(p), rel);
      history.write(p, SHARED_TEMPLATES[rel], "恢复默认", OWNER);
      return json({ status: "ok", reset: ["共享"], backups: backup ? [backup] : [] });
    }
    const targets = agent === "*" ? registry.native() : [agentOr404(String(agent))];
    const reset: string[] = [], backups: string[] = [];
    for (const a of targets) {
      const backup = backupFile(a.workspace, rel);
      // 共享的三份：agent 自己的恢复成「没有补充」（只用共享的）；其它按模板
      const def = sharedDir() && isShared(rel) ? "" : templates(a.name)[rel] ?? "";
      history.write(path.join(a.workspace, rel), def, "恢复默认", OWNER);
      reset.push(a.id);
      if (backup) backups.push(`${a.id}: ${backup}`);
    }
    return json({ status: "ok", reset, backups });
  });
  /** 把 agent 自己那份里多出来的内容挪进共享那份（追加到末尾），自己的清空（先备份） */
  post("/api/admin/persona/promote", (req) => {
    const { agent, path: rel } = req.json() ?? {};
    const a = agentOr404(String(agent));
    const sp = sharedFileOr400(rel);
    const own = path.join(a.workspace, rel);
    const extra = ownExtra(fs.readFileSync(sp, "utf8"), fs.existsSync(own) ? fs.readFileSync(own, "utf8") : "");
    if (!extra) return json({ status: "ok", moved: 0 });
    backupFile(path.dirname(sp), rel);
    const backup = backupFile(a.workspace, rel);
    history.write(sp, fs.readFileSync(sp, "utf8").replace(/\n*$/, "\n\n") + extra.replace(/^#\s.*\n*/, "") + "\n", "挪进共享", OWNER);
    history.write(own, "", "挪进共享", OWNER);
    return json({ status: "ok", moved: Array.from(extra).length, backup });
  });

  // ── 会话 ──
  get("/api/admin/capabilities",()=>json(runtime.capabilities.describe()));
  get("/api/admin/agents/<id>/continuity",req=>{
    agentOr404(req.params.id);
    const c=runtime.store(req.params.id).continuity;
    const session=req.query.get("session")??"",run=req.query.get("run")??"";
    return json({runs:c.list(session),detail:run?c.detail(session,run):undefined,
      memories:c.memories(session),budget:c.profile(req.query.get("model")??"")});
  });
  post("/api/admin/agents/<id>/continuity",async req=>{
    agentOr404(req.params.id);
    const st=runtime.store(req.params.id),c=st.continuity,b=req.json();
    try{
      if(b.op==="budget") return json(c.configure(b.model,b.limits));
      if(typeof b.session!=="string"||!st.getSession(b.session)) return json({error:"未知会话"},404);
      if(b.op==="recover"&&typeof b.run==="string"){
        const result=await runtime.run({agentId:req.params.id,sessionKey:b.session,kind:"chat",channel:"webchat",
          text:"",trusted:true,checkpointId:b.run});
        return json({text:result.text});
      }
      if(b.op==="remember"&&typeof b.text==="string") return json({id:c.remember(b.session,b.kind,b.text,b.run)});
      if(b.op==="enable"&&typeof b.enabled==="boolean") return json({ok:c.enable(b.session,b.id,b.enabled)});
      return json({error:"不支持的操作"},400);
    }catch(e){return json({error:e instanceof Error?e.message:"操作失败"},400);}
  });
  get("/api/admin/agents/<id>/sessions", (req) => {
    agentOr404(req.params.id);
    const st = runtime.store(req.params.id);
    return json(st.listSessions(200).map((s) => ({ ...s, title: st.title(s.key), busy: runtime.busy(req.params.id, s.key) })));
  });
  get("/api/admin/agents/<id>/sessions/<key*>", (req) => {
    agentOr404(req.params.id);
    const st = runtime.store(req.params.id);
    const s = st.getSession(req.params.key);
    const wakes = health.wakes(req.params.id, req.params.key, req.query.get("wake") ?? "");
    if (!s && !wakes.length) return json({ error: "没有这个会话" }, 404);
    const messages = st.transcript(req.params.key, Number(req.query.get("limit") ?? 200));
    // 系统事件（压缩等）：只取这批消息时间范围内的
    return json({ ...s, wakes, runs:st.continuity.list(req.params.key), title: st.title(req.params.key), messages, events: st.events(req.params.key, messages[0]?.ts ?? 0) });
  });
  post("/api/admin/agents/<id>/sessions/<key*>/reset", (req) => { agentOr404(req.params.id); runtime.store(req.params.id).reset(req.params.key); return json({ status: "ok" }); });
  post("/api/admin/agents/<id>/sessions/<key*>/compact", async (req) => {
    if (registry.get(req.params.id)?.external) return json({ error: "外部 agent 自己管上下文，不用压缩" }, 400);
    agentOr404(req.params.id);
    return json({ compacted: await runtime.compact(req.params.id, req.params.key) });
  });

  // ── 记忆 ──
  post("/api/admin/agents/<id>/memory/search", async (req) => {
    agentOr404(req.params.id);
    const d = req.json() ?? {};
    return json(await memories.of(req.params.id).search(String(d.query ?? ""), Number(d.k ?? 8)));
  });
  // 自动回忆的评测（agent/recall-eval.ts）：用例、从会话里挖的候选、使用统计；POST run 跑一遍（可以带还没保存的用例）
  get("/api/admin/agents/<id>/recall-eval", (req) => {
    const a = agentOr404(req.params.id);
    return json({ cases: loadCases(a.dir), candidates: mineCandidates(runtime.store(a.id)), stats: memories.of(a.id).recallStats() });
  });
  r.add("PUT", "/api/admin/agents/<id>/recall-eval", guard((req) => json({ cases: saveCases(agentOr404(req.params.id).dir, req.json()?.cases) })));
  post("/api/admin/agents/<id>/recall-eval/run", async (req) => {
    const a = agentOr404(req.params.id);
    const draft = req.json()?.cases;
    return json(await runCases(memories.of(a.id), Array.isArray(draft) ? draft : loadCases(a.dir)));
  });
  post("/api/admin/agents/<id>/memory/reindex", async (req) => { agentOr404(req.params.id); return json(await memories.of(req.params.id).rebuild()); });

  // ── 用量 / 技能 ──
  get("/api/admin/agents/<id>/usage", (req) => { agentOr404(req.params.id); return json(runtime.store(req.params.id).usageByDay(Number(req.query.get("days") ?? 30))); });
  // ── 技能管理：全局 + 每个 agent 自己的；owner = ~global 或 agent id，name = 技能文件夹名 ──
  get("/api/admin/skills", () => json({
    skills: skills.all(registry).map(({ name, description, scope, folder, owner, dir }) => ({ name, description, scope, folder, owner, dir })),
    owners: [{ id: GLOBAL_OWNER, name: "全局（所有 agent）" }, ...registry.native().map((a) => ({ id: a.id, name: `只给 ${a.name}（${a.id}）` }))],
    global_dir: skills.root(GLOBAL_OWNER, registry),
  }));
  post("/api/admin/skills", (req) => {
    const d = req.json() ?? {};
    const dir = skills.create(skills.root(String(d.owner || GLOBAL_OWNER), registry), String(d.name ?? ""), String(d.description ?? ""), String(d.body ?? ""));
    return json({ dir });
  });
  r.bigBodyPaths.add("/api/admin/skills/upload");
  post("/api/admin/skills/upload", (req) => {
    const d = req.json() ?? {};
    const entries = unzip(Buffer.from(String(d.b64 ?? ""), "base64"));
    const name = skills.installZip(skills.root(String(d.owner || GLOBAL_OWNER), registry), entries, String(d.filename ?? "skill.zip"), !!d.overwrite);
    return json({ name });
  });
  const skillDir = (req: Req) => skills.dirOf(skills.root(req.params.owner, registry), req.params.name);
  get("/api/admin/skills/<owner>/<name>", (req) => {
    const dir = skillDir(req);
    return json({ dir, files: skills.files(dir) });
  });
  del("/api/admin/skills/<owner>/<name>", (req) => { skills.remove(skills.root(req.params.owner, registry), req.params.name); return json({ status: "ok" }); });
  get("/api/admin/skills/<owner>/<name>/file", (req) => {
    const f = resolveInside(skillDir(req), String(req.query.get("path") ?? ""));
    if (!fs.existsSync(f)) return json({ error: "没有这个文件" }, 404);
    const b = fs.readFileSync(f);
    if (b.length > 256 * 1024 || b.subarray(0, 8000).includes(0)) return json({ error: "不是文本文件或太大，不能在这里编辑" }, 400);
    return json({ content: b.toString("utf8") });
  });
  put("/api/admin/skills/<owner>/<name>/file", (req) => {
    const d = req.json() ?? {};
    const data = typeof d.b64 === "string" ? Buffer.from(d.b64, "base64") : Buffer.from(String(d.content ?? ""), "utf8");
    skills.writeFile(skillDir(req), String(req.query.get("path") ?? ""), data);
    return json({ status: "ok", size: data.length });
  });
  del("/api/admin/skills/<owner>/<name>/file", (req) => { skills.deleteFile(skillDir(req), String(req.query.get("path") ?? "")); return json({ status: "ok" }); });

  get("/api/admin/agents/<id>/skills", (req) => json(skills.list(agentOr404(req.params.id)).map(({ name, description, scope }) => ({ name, description, scope }))));

  // ── 定时任务 ──
  const jobBody = (d: any) => {
    const out: any = { ...d };
    // 向导可以直接传 kind+value（同 cron_add 工具），也可以传完整 schedule
    if (!d.schedule && d.schedule_kind) out.schedule = scheduleFrom(d.schedule_kind, String(d.schedule_value ?? ""), d.tz);
    delete out.schedule_kind; delete out.schedule_value;
    return out;
  };
  get("/api/admin/jobs", (req) => json(sched().list(req.query.get("agent") ?? undefined)));
  post("/api/admin/jobs", (req) => json(sched().add({ source: "admin", ...jobBody(req.json() ?? {}) }), 201));
  patch("/api/admin/jobs/<id>", (req) => {
    // 主人在管理界面里改过 = 审过了：不再按「陌生人建的任务」限制
    const j = sched().update(req.params.id, { ...jobBody(req.json() ?? {}), untrusted: false });
    return j ? json(j) : json({ error: "没有这个任务" }, 404);
  });
  del("/api/admin/jobs/<id>", (req) => (sched().remove(req.params.id) ? json({ status: "ok" }) : json({ error: "没有这个任务" }, 404)));
  post("/api/admin/jobs/<id>/run", async (req) => json(await sched().runNow(req.params.id)));
  get("/api/admin/jobs/<id>/runs", (req) => json(sched().runs(req.params.id, Number(req.query.get("limit") ?? 50))));
  // ── 待办（夜间静默时段执行） ──
  const tq = () => { if (!sys.tasks) throw Object.assign(new Error("待办只在内置 agent 模式下可用"), { status: 400 }); return sys.tasks; };
  const runAt = (v: unknown): number | null => (v === null || v === "" || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : parseWhen(String(v)));
  get("/api/admin/tasks", () => {
    const q = tq(), st = q.settings();
    return json({ settings: st, next_window: nextWindowStart(st.window), in_window: inActiveHours(st.window, Date.now()), busy: q.busy(), tasks: q.list().slice(0, 1000) });
  });
  post("/api/admin/tasks", (req) => {
    const d = req.json() ?? {};
    return json(tq().add({ agent: String(d.agent ?? registry.default().id), title: d.title, detail: d.detail, run_at: runAt(d.run_at), origin: String(d.origin ?? (d.worker ? "webchat" : "")), trusted: true, source: "admin", worker: d.worker ? String(d.worker) : undefined }), 201);
  });
  patch("/api/admin/tasks/<id>", (req) => {
    const d = req.json() ?? {};
    return json(tq().update(req.params.id, { title: d.title, detail: d.detail, ...("run_at" in d ? { run_at: runAt(d.run_at) } : {}) }));
  });
  post("/api/admin/tasks/<id>/run", (req) => json(tq().runNow(req.params.id)));
  post("/api/admin/tasks/<id>/cancel", (req) => json(tq().cancel(req.params.id)));
  post("/api/admin/tasks/<id>/revise", (req) => json(tq().revise(req.params.id, String(req.json()?.text ?? ""))));
  post("/api/admin/tasks/<id>/requeue", (req) => { const d = req.json() ?? {}; return json(tq().requeue(req.params.id, { resume: typeof d.resume === "boolean" ? d.resume : undefined })); });
  del("/api/admin/tasks/<id>", (req) => { tq().remove(req.params.id); return json({ status: "ok" }); });
  put("/api/admin/tasks-settings", (req) => json(tq().setSettings(req.json() ?? {})));

  // 运行记录（所有任务）。别用 /api/admin/runs：那是「正在运行」（先注册的生效，rc.18 起这里一直被它盖住）
  get("/api/admin/job-runs", (req) => json(sched().runs(undefined, Number(req.query.get("limit") ?? 50))));

  // ── 从 OpenClaw 导入（人设、记忆、定时任务；任务默认暂停）──
  post("/api/admin/import/openclaw", (req) => {
    const d = req.json() ?? {};
    const dir = String(d.dir || findOpenClawDirs(ctx.cfg.openclaw.dir, os.homedir())[0] || "");
    if (!dir) return json({ error: "没找到 OpenClaw 目录（本机 ~/.openclaw 和 WSL 里都找过了），请填写路径，例如 \\\\wsl.localhost\\Ubuntu\\home\\你\\.openclaw" }, 404);
    const rep = importOpenClaw(dir, registry, sched(), { overwrite: !!d.overwrite, skillsDir: skills.root(GLOBAL_OWNER, registry) });
    for (const a of registry.list()) memories.forget(a.id);
    changed();      // 新建了 agent 的话：角色表、heartbeat 跟着变
    return json({ ...rep, lines: describeImport(rep) });
  });

  // ── Agent 通信 ──
  get("/api/admin/a2a/conversations", (req) => json(a2a.conversations(Math.min(1000, Number(req.query.get("limit") ?? 200) || 200))));
  get("/api/admin/a2a/conversations/<trace>", (req) => json({ calls: a2a.conversation(req.params.trace), agents: registry.list().map((a) => ({ id: a.id, name: a.name })) }));
  get("/api/admin/a2a", (req) => json({
    settings: a2a.cfg,
    matrix: registry.list().map((a) => ({ from: a.id, allow: a.a2a.allow })),
    log: a2a.log(Math.min(2000, Number(req.query.get("limit") ?? 100) || 100)),
  }));
  /** 开关矩阵里的一格：from 能不能找 to */
  put("/api/admin/a2a/allow", (req) => {
    const d = req.json() ?? {};
    const from = agentOr404(String(d.from)), to = agentOr404(String(d.to));
    if (from.id === to.id) return json({ error: "不能设置自己" }, 400);
    const set = new Set(from.a2a.allow.filter((x) => x !== "*"));
    if (d.allow) set.add(to.id); else set.delete(to.id);
    registry.update(from.id, { a2a: { allow: [...set] } });
    return json({ from: from.id, allow: [...set] });
  });
  put("/api/admin/a2a/settings", (req) => {
    const d = req.json() ?? {};
    if ("enabled" in d) a2a.cfg.enabled = !!d.enabled;
    if ("max_hops" in d) a2a.cfg.maxHops = Math.max(1, Number(d.max_hops));
    if ("per_pair_per_min" in d) a2a.cfg.perPairPerMin = Math.max(1, Number(d.per_pair_per_min));
    return json(a2a.cfg);
  });

  // ── 设备绑定（= 角色切换，改设备当前 agent）──
  /** 管理界面刚调过的音量（下一次心跳来之前先显示它） */
  const volSet = new Map<string, number>();
  /** 设备表：CoreS3（心跳）+ 配对过的手机（在线 = 页面开着、推送连接连着，受信靠配对令牌）。总览和设备页共用 */
  const deviceList = () => {
    const t = Date.now() / 1000;
    const held = (id: string) => (ctx.outbox?.heldFor(id) ?? []).map((h) => ({ agent: h.agentId, text: h.text, at: h.at }));
    const boards = [...ctx.hb.devices.entries()].map(([id, rec]) => ({
      id, kind: "board", name: "", agent: ctx.roles.get(id).agent, role: ctx.roles.get(id).id, online: t - rec.ts < 200, secs_ago: Math.trunc(t - rec.ts) as number | null,
      charge: rec.data.charge?.v === 1 ? { ...rec.data.charge, charging: rec.data.chg,
        desired: readCharge(ctx.cfg.dataDir, id), history: chargeSamples(id) } : null,
      bat: rec.data.bat ?? null, rssi: rec.data.rssi ?? null, heap: rec.data.heap ?? null, wdt: rec.data.wdt ?? null,
      // 音量：心跳里的 vol（0.1~1.0）；刚在这里调过、下一次心跳还没来的，先显示调成的值
      vol: volSet.get(id) ?? (typeof rec.data.vol === "number" ? Math.round(rec.data.vol * 100) : null),
      trusted: ctx.cfg.deviceTrust === "all" || !!ctx.trust[id]?.trusted, ip: ctx.trust[id]?.ip ?? "", trust_mode: ctx.cfg.deviceTrust,
      held: held(id),
    }));
    const phones = (ctx.clients?.list() ?? []).map((c) => ({
      id: c.id, kind: "phone", name: c.name, agent: ctx.roles.get(c.id).agent, role: ctx.roles.get(c.id).id,
      online: ctx.clients!.online(c.id), secs_ago: c.last_seen ? Math.trunc(t - c.last_seen / 1000) : null,
      bat: null, rssi: null, heap: null, wdt: null, vol: null, trusted: true, ip: "", trust_mode: ctx.cfg.deviceTrust, held: held(c.id),
    }));
    return [...boards, ...phones];
  };
  get("/api/admin/world", () => ctx.world ? json(ctx.world.snapshot()) : json({error:"状态库不可用"},503));
  post("/api/admin/world", req => {
    if(!ctx.world) return json({error:"状态库不可用"},503);
    const rules=req.json();
    if(rules?.mode==="speak") rules.mode="active"; // pre-registry UI
    ctx.world.attention.configure(rules);
    return json(ctx.world.attention.rules);
  });
  get("/api/admin/devices", () => json(deviceList()));
  post("/api/admin/devices/<id>/charge", (req) => {
    const id = req.params.id;
    const rec = ctx.hb.devices.get(id);
    const c = rec?.data.charge;
    if (!rec || c?.v !== 1 || c.supported !== true) return json({ error: "请先更新设备代码并确认 UIFlow 支持充电控制" }, 409);
    const body = req.json();
    const once = body?.once === true;
    if (once && (Date.now()/1000 - rec.ts > 120 || !(c.usb >= 3900) || !(rec.data.bat < 100)))
      return json({ error: "临时充满需要设备在线、接通 USB 且电量低于 100%" }, 409);
    const saved = saveCharge(ctx.cfg.dataDir, id, body, once);
    if(saved) ctx.world?.record("charge.requested",id,saved.mode);
    return saved ? json(saved) : json({ error: "阈值需为 20–100 的整数，至少相差 5 个百分点" }, 400);
  });
  /** CoreS3 音量：level 10~100（%）。MQTT 下发设备就地生效并存进 flash；test = 调完用当前角色的声音说一句试听 */
  post("/api/admin/devices/<id>/volume", async (req) => {
    const d = req.json() ?? {};
    const level = Math.round(Number(d.level));
    if (!(level >= 10 && level <= 100)) return json({ error: "音量要在 10~100 之间" }, 400);
    if (!ctx.mqtt.ok) return json({ error: "MQTT 没连上，设备收不到" }, 503);
    ctx.mqtt.publish(`kagura/cmd/${req.params.id}`, { action: "volume", level: level / 100 });
    volSet.set(req.params.id, level);
    setTimeout(() => volSet.delete(req.params.id), 90_000).unref?.();      // 之后以心跳为准
    console.log(`[${req.params.id}] 🔊  [admin] 音量 → ${level}%`);
    if (d.test) await ctx.sendPush(`现在的音量是百分之${level}。`, req.params.id, null, { fixed: true }).catch(() => false);
    return json({ status: "ok", level });
  });
  /** 清空留给这台设备的话（等切到对应角色才播的） */
  del("/api/admin/devices/<id>/held", (req) => { ctx.outbox?.clear(req.params.id); return json({ status: "ok" }); });
  post("/api/admin/devices/<id>/trust", (req) => {
    ctx.setDeviceTrusted(req.params.id, !!(req.json() ?? {}).trusted);
    return json({ status: "ok" });
  });
  /** 切换设备角色：传 role（角色 id）或 agent。设备换图，并用新角色的声音问一声好（同监控页） */
  put("/api/admin/devices/<id>", async (req) => {
    const d = req.json() ?? {};
    const roleId = d.role !== undefined ? String(d.role) : agentOr404(String(d.agent)).device_role;
    const role = ctx.roles.set(req.params.id, roleId);
    if (!role) return json({ error: "没有这个角色" }, 400);
    follow.pause(req.params.id);
    if (ctx.mqtt.ok) {
      ctx.mqtt.publish(`kagura/cmd/${req.params.id}`, { action: "role", role: role.id });
      if (d.greet ?? true) await ctx.sendPush(ctx.roles.greeting(role), req.params.id, null, { fixed: true }).catch(() => false);
    }
    console.log(`[${req.params.id}] 🎭  [role/admin] → ${role.name} (${role.agent})`);
    return json({ id: req.params.id, agent: role.agent, role: role.id });
  });
  get("/api/admin/roles", () => json(ctx.roles.all().map((r) => ({ id: r.id, name: r.name, agent: r.agent }))));

  // ── 设置（config.json）──
  const cfgFile = path.join(ctx.cfg.dataDir, "config.json");
  const SECRET = /(secret|token|key|password)$/i;
  const readCfg = (): any => readConfigFile(cfgFile);
  /** 递归打码：键名像密钥的字符串值换成 *** */
  const mask = (v: any, k = ""): any => Array.isArray(v) ? v.map((x) => mask(x)) : v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).map(([kk, vv]) => [kk, mask(vv, kk)])) : typeof v === "string" && v && SECRET.test(k) ? "***" : v;
  /** 递归合并：新值是 *** 就保留旧值（数组按下标对齐，服务商列表按 id 对齐） */
  const unmask = (nv: any, ov: any, k = ""): any => {
    if (nv === "***" && SECRET.test(k)) return ov;
    if (Array.isArray(nv)) return nv.map((x, i) => unmask(x, Array.isArray(ov) ? (ov.find((o: any) => o?.id && o.id === x?.id) ?? ov[i]) : undefined));
    if (nv && typeof nv === "object") return Object.fromEntries(Object.entries(nv).map(([kk, vv]) => [kk, unmask(vv, ov?.[kk], kk)]));
    return nv;
  };
  get("/api/admin/config", () => json({ config: mask(readCfg()), data_dir: ctx.cfg.dataDir, brain: ctx.cfg.brain, fake: ctx.cfg.fakeProviders }));
  put("/api/admin/config", (req) => {
    const patch = req.json();
    if (!patch || typeof patch !== "object") return json({ error: "需要 JSON 对象" }, 400);
    const old = readCfg();
    const next = { ...old, ...unmask(patch, old) };
    const tmp = cfgFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, cfgFile);
    // 能热更新的当场生效：模型、嵌入、agent 通信；端口、百度、token、大脑类型要重启
    const hot: string[] = [];
    if (!ctx.cfg.fakeProviders && next.models) {
      const m = { providers: next.models.providers ?? [], default: String(next.models.default ?? ""), cheap: String(next.models.cheap ?? ""), voice: String(next.models.voice ?? "") };
      ctx.cfg.models = m;
      sys.models = new ModelRegistry(m);
      runtime.models = sys.models;
      hot.push("models");
    }
    if (!ctx.cfg.fakeProviders && "embedding" in patch) {
      const e = next.embedding;
      memories.setEmbedder(e?.base_url && e?.model ? new OpenAIEmbedder({ baseUrl: e.base_url, apiKey: e.api_key ?? "", model: e.model }) : null);
      hot.push("embedding");
    }
    if ("speech" in patch && !ctx.cfg.fakeProviders) {
      ctx.cfg.speech = parseSpeechConfig(next.speech);
      if (ctx.voice instanceof SpeechHub) ctx.voice.configure(ctx.cfg.speech);
      hot.push("speech");
    }
    if ("voice_push" in patch) { ctx.cfg.voicePush = parseVoicePush(next.voice_push); hot.push("voice_push"); }
    if ("role_push" in patch) { ctx.cfg.rolePush = next.role_push === "switch" ? "switch" : "hold"; hot.push("role_push"); }
    if (patch.runtime) {
      runtime.setLimits({
        thinkingGuard: next.runtime.thinking_guard !== false,
        timeoutSecs: Number(next.runtime.timeout_secs) || undefined, maxSecs: Number(next.runtime.max_secs) || undefined,
        maxToolCalls: Number(next.runtime.max_tool_calls) || undefined, maxTurnTokens: next.runtime.max_turn_tokens === undefined || next.runtime.max_turn_tokens === "" ? undefined : Number(next.runtime.max_turn_tokens),
      });
      hot.push("runtime");
    }
    if (next.a2a) {
      if ("enabled" in next.a2a) a2a.cfg.enabled = !!next.a2a.enabled;
      if (next.a2a.max_hops) a2a.cfg.maxHops = Number(next.a2a.max_hops);
      if (next.a2a.per_pair_per_min) a2a.cfg.perPairPerMin = Number(next.a2a.per_pair_per_min);
      hot.push("a2a");
    }
    if ("tools" in patch) {
      // 就地改：工具每次调用都读这个对象，不用重启
      const t = parseToolsConfig(next.tools);
      Object.assign(ctx.cfg.tools.exec, t.exec);
      Object.assign(ctx.cfg.tools.web, t.web);
      applyProxy(t.web);
      hot.push("tools");
    }
    if ("prompt_budgets" in patch) { applyBudgets(next.prompt_budgets); hot.push("prompt_budgets"); }
    if ("prompt_files" in patch) { applyLoadout(next.prompt_files); hot.push("prompt_files"); }
    if ("tool_policy" in patch) { applyToolPolicy(next.tool_policy); hot.push("tool_policy"); }
    // 运行时里只有并发数要重启；超时就地生效
    const restart = ["port", "mqtt_port", "stream_port", "disc_port", "baidu", "api_token", "stream_token", "brain", "openclaw"].filter((k) => k in patch);
    if (patch.runtime && Number(patch.runtime.max_concurrency) !== Number(old.runtime?.max_concurrency ?? 4)) restart.push("最大并发");
    return json({ status: "ok", applied: hot, restart_needed: restart });
  });
  /** 重启服务端（设置页按钮；IM 里是 /restart） */
  post("/api/admin/restart", () => {
    setTimeout(() => restartSelf(ctx.cfg.dataDir, { account: "", chatId: "", from: "" }), 200);
    return json({ status: "restarting" });
  });
  /** 退出服务端（托盘菜单「退出」用；只允许本机） */
  post("/api/admin/quit", () => {
    console.log("[admin] 收到退出请求，服务端即将结束");
    setTimeout(() => void gracefulExit(0, "管理界面 / 托盘 / 安装包要求退出"), 200);       // 先关 IM 长连接再退（安装包更新前也调这个）
    return json({ status: "quitting" });
  });
  /** 试一下联网搜索（按当前设置） */
  // 网络代理现在怎么走（util/proxy.ts）：代理挂没挂、哪些主机试过直连 / 走了代理
  get("/api/admin/proxy", () => {
    const s = proxyStatus();
    return json(s ? { ...s, proxy: s.proxy.replace(/\/\/[^@/]*@/, "//***@"), now: Date.now() } : { proxy: "", now: Date.now() });
  });
  /** 忘掉试过的结果：下次用到时重新试直连（换了网络 / 代理规则之后） */
  post("/api/admin/proxy/forget", () => { forgetRoutes(); return json({ status: "ok" }); });
  post("/api/admin/tools/test-search", async (req) => {
    const q = String((req.json() ?? {}).query || "今天的新闻");
    const t0 = Date.now();
    const r = await search(q, 5, ctx.cfg.tools.web);
    return json({ ok: r.hits.length > 0, provider: r.provider, hits: r.hits, errors: r.errors, ms: Date.now() - t0, proxy: activeProxy() });
  });
  /** 试一下执行命令（按当前设置的 shell；默认在数据目录里跑） */
  post("/api/admin/tools/test-exec", async (req) => {
    const cmd = String((req.json() ?? {}).command || "echo hello from Kagura");
    const r = await runShell(shellFor(cmd, ctx.cfg.tools.exec.shell, { wslDistro: ctx.cfg.tools.exec.wslDistro, cwd: ctx.cfg.dataDir }),
      { cwd: ctx.cfg.dataDir, timeoutSecs: 20 });
    return json({ ok: r.code === 0 && !r.timedOut, code: r.code, output: clipOutput(r.output, 4000), error: r.error ?? "", timed_out: r.timedOut, ms: r.ms });
  });
  /** 试一下模型通不通：发一句「你好」 */
  post("/api/admin/models/test", async (req) => {
    const ref = String((req.json() ?? {}).ref ?? "");
    const t0 = Date.now();
    try {
      // 带了 models（管理界面里还没保存的配置）就拿它临时建一份来测，没带就测已保存的
      const draft = (req.json() ?? {}).models;
      const reg = draft && typeof draft === "object" && !ctx.cfg.fakeProviders
        ? new ModelRegistry({ providers: unmask(draft, readCfg().models ?? {}).providers ?? [], default: "", cheap: "" })
        : sys.models;
      const m = reg.resolve(ref);
      const r = await reg.models.completeSimple(m, { systemPrompt: "用一句话回答。", messages: [{ role: "user", content: "你好，报一下你是什么模型", timestamp: Date.now() }] });
      if (r.stopReason === "error" || r.stopReason === "aborted") return json({ ok: false, error: r.errorMessage, ms: Date.now() - t0 });
      return json({ ok: true, reply: r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join(""), ms: Date.now() - t0, usage: r.usage });
    } catch (e: any) { return json({ ok: false, error: e.message, ms: Date.now() - t0 }); }
  });
  /**
   * 音色试听。provider / voice 指定服务商和音色（不传 = 默认服务商）；
   * speech 传页面上还没保存的服务商设置，用它临时试（与模型「测试」同理：不用先保存）
   */
  post("/api/admin/tts", async (req) => {
    const d = req.json() ?? {};
    const text = String(d.text || "你好，我是你的桌面小助手。");
    const ref = { per: Number(d.per ?? 111), ...(d.provider ? { provider: String(d.provider) } : {}), ...(d.voice ? { voice: String(d.voice) } : {}) };
    try {
      let voice = ctx.voice;
      if (d.speech && ctx.voice instanceof SpeechHub) {
        const draft = parseSpeechConfig({ ...d.speech, providers: (d.speech.providers ?? []).map((p: any) => {
          const old = ctx.cfg.speech.providers.find((o) => o.id === p.id);
          return p.api_key === "***" && old ? { ...p, api_key: old.api_key } : p;
        }) });
        voice = new SpeechHub(ctx.cfg.baidu, ctx.dirs.ttsCache, { ...draft, tts: ref.provider ?? draft.tts });
      }
      const wav = await voice.synthesize(text, ref);
      if (!wav) return json({ error: "语音合成失败" }, 500);
      return { status: 200, headers: { "Content-Type": "audio/wav" }, body: fs.readFileSync(wav) };
    } catch (e: any) { return json({ error: `语音合成失败：${e.message}` }, 500); }
  });

  // ── MiniMax 复刻音色 ──
  const cloned = new ClonedVoices(path.join(ctx.cfg.dataDir, "minimax_voices.json"));
  /** 页面传来的服务商设置（可能还没保存）：Key 显示为 *** 的用已保存的 */
  const draftProvider = (d: any) => {
    const drafts: any[] = Array.isArray(d.speech?.providers) ? d.speech.providers : ctx.cfg.speech.providers;
    const raw = drafts.find((p: any) => p.id === d.provider);
    if (!raw) throw new Error("找不到这个服务商");
    const old: any = ctx.cfg.speech.providers.find((o) => o.id === raw.id) ?? {};
    const keep = (k: string) => (raw[k] === "***" ? old[k] : raw[k]);
    return { ...raw, api_key: keep("api_key"), billing_api_key: keep("billing_api_key") };
  };
  const err400 = (e: any) => json({ error: String(e?.message ?? e) }, 400);
  /**
   * 音色快速复刻。录音以 base64 随 JSON 传（最多 20MB，base64 后超出普通请求上限，所以只对本机放宽）。
   * 复刻用按量计费 Key；activate=true 时紧接着正式合成一句付掉音色费（之后订阅 Key 也能用）。成功就记进 minimax_voices.json
   */
  r.bigBodyPaths.add("/api/admin/voice-clone");
  post("/api/admin/voice-clone", async (req) => {
    const d = req.json() ?? {};
    const audio = (a: any) => a?.b64 ? { data: Buffer.from(String(a.b64), "base64"), filename: String(a.name || "audio.wav").replace(/[^\w.\-]/g, "_") } : undefined;
    try {
      const p = draftProvider(d);
      const out = await minimaxClone(p, {
        voice_id: String(d.voice_id ?? "").trim(),
        audio: audio(d.audio)!,
        prompt: d.prompt?.b64 ? { audio: audio(d.prompt)!, text: String(d.prompt.text ?? "") } : undefined,
        preview_text: d.preview_text ? String(d.preview_text) : undefined,
        model: d.model ? String(d.model) : undefined,
        noise_reduction: d.noise_reduction !== false,
        volume_normalization: d.volume_normalization !== false,
      });
      cloned.add({ voice_id: out.voice_id, provider: p.id, name: String(d.name ?? "").trim() || undefined, created_at: Date.now(), demo_audio: out.demo_audio || undefined });
      console.log(`[tts] 🧬 MiniMax 复刻音色 ${out.voice_id}`);
      let activated = false, activate_error = "";
      if (d.activate) {
        try { await minimaxActivate(p, out.voice_id); cloned.update(out.voice_id, { activated_at: Date.now() }); activated = true; }
        catch (e: any) { activate_error = String(e.message ?? e); }
      }
      return json({ ...out, activated, activate_error });
    } catch (e: any) { return err400(e); }
  });
  /** 复刻过的音色：本地记录 + MiniMax 远端已激活的，合并成一张表 */
  post("/api/admin/minimax-voices", async (req) => {
    const d = req.json() ?? {};
    try {
      const p = draftProvider(d);
      let remote: { voice_id: string; created_time: string }[] | null = null, remote_error = "";
      try { remote = await minimaxListCloned(p); } catch (e: any) { remote_error = String(e.message ?? e); }
      return json({ voices: cloned.merge(p.id, remote), remote_error });
    } catch (e: any) { return err400(e); }
  });
  post("/api/admin/minimax-voices/activate", async (req) => {
    const d = req.json() ?? {};
    try {
      const p = draftProvider(d), id = String(d.voice_id ?? "");
      await minimaxActivate(p, id);
      if (!cloned.update(id, { activated_at: Date.now() })) cloned.add({ voice_id: id, provider: p.id, created_at: Date.now(), activated_at: Date.now() });
      console.log(`[tts] 🧬 激活 MiniMax 复刻音色 ${id}`);
      return json({ ok: true });
    } catch (e: any) { return err400(e); }
  });
  post("/api/admin/minimax-voices/update", (req) => {
    const d = req.json() ?? {};
    const id = String(d.voice_id ?? ""), name = String(d.name ?? "").trim() || undefined;
    if (!id) return json({ error: "缺 voice_id" }, 400);
    // 远端有、本地没记的：改名时顺手记下来
    if (!cloned.update(id, { name })) cloned.add({ voice_id: id, provider: String(d.provider ?? ""), name, created_at: Date.now(), activated_at: Date.now() });
    return json({ ok: true });
  });
  post("/api/admin/minimax-voices/remove", (req) => {
    cloned.remove(String(req.json()?.voice_id ?? ""));
    return json({ ok: true });
  });

  // ── 用量（全部 agent）──
  get("/api/admin/usage", (req) => {
    const days = Number(req.query.get("days") ?? 30);
    return json(registry.list().map((a) => ({ agent: a.id, name: a.name, days: runtime.store(a.id).usageByDay(days), scenes: runtime.store(a.id).usageByScene(days) })));
  });

  // ── 设备日志 / 崩溃报告 / 录音 ──
  get("/api/admin/devices/<id>/logs", (req) => {
    const f = ctx.hb.logFile(req.params.id.replace(/[^A-Za-z0-9_-]/g, ""));
    const lines = fs.existsSync(f) ? fs.readFileSync(f, "utf8").split(/\r?\n/).filter(Boolean) : [];
    const hb = ctx.hb.devices.get(req.params.id);
    return json({ lines: lines.slice(-Number(req.query.get("n") ?? 200)), heartbeat: hb ? { ...hb.data, secs_ago: Math.trunc(Date.now() / 1000 - hb.ts) } : null });
  });
  get("/api/admin/crash-reports", () => json(fs.readdirSync(ctx.dirs.crashReports).filter((f) => f.endsWith(".log")).sort().reverse().slice(0, 50)
    .map((f) => ({ name: f, size: fs.statSync(path.join(ctx.dirs.crashReports, f)).size }))));
  get("/api/admin/crash-reports/<name>", (req) => {
    if (!/^[A-Za-z0-9_-]+\.log$/.test(req.params.name)) return json({ error: "bad name" }, 400);
    const f = path.join(ctx.dirs.crashReports, req.params.name);
    return fs.existsSync(f) ? json({ content: fs.readFileSync(f, "utf8") }) : json({ error: "not found" }, 404);
  });
  get("/api/admin/devices/<id>/audio", (req) => {
    const f = path.join(ctx.dirs.debugAudio, `${req.params.id.replace(/[^A-Za-z0-9_-]/g, "")}_last.wav`);
    return fs.existsSync(f) ? { status: 200, headers: { "Content-Type": "audio/wav", "Cache-Control": "no-cache" }, body: fs.readFileSync(f) } : json({ error: "还没有录音" }, 404);
  });

  // ── IM 渠道 ──
  const ch = sys.channels;
  get("/api/admin/channels", () => {
    const st = new Map(ch.status().map((x) => [x.id, x]));
    return json({
      accounts: ch.store.accounts().map((a) => ({ ...ch.store.masked(a), status: st.get(a.id) })),
      bindings: ch.store.bindings(), allowed: ch.store.allowed(), pairings: ch.store.pairings(),
    });
  });
  post("/api/admin/channels", async (req) => {
    const d = req.json() ?? {};
    if (d.agent && !registry.get(String(d.agent))) return json({ error: `没有 agent ${d.agent}` }, 400);      // 先查再存，不然报了错、账号却已经加上了
    const a = ch.store.upsertAccount(d);
    await ch.start(a.id);
    return json(ch.store.masked(a), 201);
  });
  del("/api/admin/channels/<id>", async (req) => {
    await ch.stop(req.params.id);
    return ch.store.removeAccount(req.params.id) ? json({ status: "ok" }) : json({ error: "没有这个账号" }, 404);
  });
  post("/api/admin/channels/<id>/test", async (req) => json(await ch.test(req.params.id)));
  post("/api/admin/channels/<id>/approve", async (req) => {
    const d = req.json() ?? {};
    const p = ch.store.approve(req.params.id, String(d.code ?? d.user ?? ""));
    if (!p) return json({ error: "没有这个配对申请（可能已过期）" }, 404);
    if (d.owner) ch.store.allow(req.params.id, p.user, p.name, true);
    await ch.adapters.get(req.params.id)?.send(p.chatId, "主人已经批准啦，现在可以和我聊天了。").catch(() => {});
    return json({ status: "ok", user: p.user });
  });
  post("/api/admin/channels/<id>/reject", (req) => { ch.store.rejectPairing(req.params.id, String((req.json() ?? {}).user ?? "")); return json({ status: "ok" }); });
  put("/api/admin/channels/<id>/allowed", (req) => {
    const d = req.json() ?? {};
    if (!d.user) return json({ error: "user 必填" }, 400);
    ch.store.allow(req.params.id, String(d.user), d.name, !!d.owner);
    return json({ status: "ok" });
  });
  del("/api/admin/channels/<id>/allowed/<user>", (req) => { ch.store.disallow(req.params.id, req.params.user); return json({ status: "ok" }); });
  put("/api/admin/channels/bindings", (req) => {
    const d = req.json() ?? {};
    if (d.agent) agentOr404(String(d.agent));
    ch.store.bind({ account: String(d.account ?? ""), chatId: String(d.chatId ?? ""), agent: String(d.agent ?? ""), label: d.label });
    return json({ status: "ok", bindings: ch.store.bindings() });
  });

  // ── 网页聊天（webchat 渠道）──
  // 聊天（新建 / 接着聊 / 流式 / 图片文件）与删除会话在 admin-chat.ts
  registerAdminChat(r, sys);
  registerAdminPlugins(r, sys);
  registerAdminExternal(r, sys, ctx.cfg.dataDir, changed);
}
