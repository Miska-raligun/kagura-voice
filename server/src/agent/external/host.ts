// 外部 agent（Claude Code、Codex、Gemini CLI、OpenCode……凡是支持 ACP 的）：起它们的进程、管会话、跑一轮。
//
// 在 Kagura 里它就是 agents/ 下的一个 agent（agent.json 多一节 external），会话页、实时过程、IM 绑定、agent 间派活都走原来那套，
// 只有「跑一轮」换成这里：Runtime.execute 看到 agent.external 就交给 turn()。它自己管上下文、工具和登录，Kagura 不给它人设、记忆、工具。
//
// 一个 agent 一个进程，里面可以同时开几个会话；闲 IDLE_KILL_MS 就关掉。Kagura 会话 ↔ ACP 会话记在 sessions.ext，进程重启后用
// session/resume、session/load 接回来，接不上就开新的并在会话里说一声。
// 权限：每次接上会话都先切到「要问」的模式（主人在设置里选了别的才用别的），切不过去就不跑。cwd 不是沙箱——拦得住什么看它自己。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpConnection, AcpError, AUTH_REQUIRED, PROTOCOL_VERSION } from "./acp.ts";
import type { Approvals } from "./approvals.ts";
import type { Catalog, Launch } from "./catalog.ts";
import { TurnSink, approvalDetail, KIND, type SinkEvents } from "./messages.ts";
import { health } from "../health.ts";

export interface ExternalConfig {
  /** 注册表里的 id；自己填命令的为空 */
  registry_id: string;
  version: string;
  launch: Launch;
  /** 自己填的命令（填了就不看 launch） */
  command: string;
  args: string[];
  env: Record<string, string>;
  /** 项目目录（绝对路径） */
  cwd: string;
  /** 权限模式；空 = 自动选「每次都问」的那个 */
  mode: string;
  /** 它自己的设置项（模型等）：设置项 id → 值 */
  options: Record<string, string>;
}
interface Agent { id: string; name: string; external?: ExternalConfig | null }
/** 会话映射存哪（AgentStore） */
export interface ExtStore { getExt(key: string): string; setExt(key: string, v: string): void }

export interface TurnInput {
  agent: Agent; store: ExtStore; sessionKey: string; text: string; images: { data: string; mimeType: string }[];
  signal: AbortSignal; origin: string; stage(s: string): void; events: Omit<SinkEvents, "plan">;
}
export interface TurnOutput { text: string; tools: string[]; stopReason: string }

export interface Choice { value: string; name: string; description: string }
export interface Setting { id: string; name: string; category: string; current: string; choices: Choice[] }
export interface AuthMethod { id: string; name: string; description: string; type: string }
export interface ExternalInfo {
  state: "stopped" | "starting" | "running" | "error"; error: string; title: string; version: string;
  auth: AuthMethod[]; needLogin: boolean;
  modes: Choice[]; mode: string;
  /** 默认用的「每次都问」模式；空 = 它没有这样的模式，问不问由它自己定 */
  askMode: string; settings: Setting[]; sessions: number;
}

export const LIMITS = {
  /** 没在用工具、也没有任何动静 */
  idleMs: 10 * 60_000,
  /** 一个工具（跑测试、编译）最多多久没动静 */
  toolMs: 30 * 60_000,
  /** 一轮总时长；等主人批准的时间不算 */
  maxMs: 2 * 3600_000,
  initMs: 5 * 60_000, loginMs: 5 * 60_000, cancelMs: 5000, tickMs: 1000,
};
const IDLE_KILL_MS = 30 * 60_000;
/** 「每次都问」的模式在各家叫什么（按先后挑第一个有的）。Codex 的 read-only = 改文件、联网都要问 */
const ASK_MODES = ["default", "ask", "manual", "always-ask", "read-only"];

interface Session { id: string; sink: TurnSink | null; ask: ((p: any) => Promise<any>) | null; touch: () => void }
interface Proc { conn: AcpConnection; init: any; sessions: Map<string, Session>; turns: number; used: number }

export function validateCwd(cwd: string, dataRoot = ""): string {
  const c = String(cwd ?? "").trim();
  if (!c) throw new Error("要选一个项目目录");
  const p = path.resolve(c === "~" || /^~[\\/]/.test(c) ? path.join(os.homedir(), c.slice(1)) : c);
  if (!path.isAbsolute(c) && !c.startsWith("~")) throw new Error("项目目录要写完整路径，例如 D:\\code\\myapp");
  let ok = false;
  try { ok = fs.statSync(p).isDirectory(); } catch { /* 没有 */ }
  if (!ok) throw new Error(`没有这个目录：${p}`);
  const inside = (a: string, b: string) => { const r = path.relative(a, b); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
  if (dataRoot && (inside(p, dataRoot) || inside(dataRoot, p))) throw new Error("项目目录不能包含 Kagura 的数据目录，也不能在它里面（里面有密钥和记忆）：选具体的项目文件夹");
  return p;
}

const flat = (options: any): Choice[] => (Array.isArray(options) ? options : []).flatMap((o: any) => Array.isArray(o?.options) ? flat(o.options) : [{ value: String(o.value ?? o.id), name: String(o.name ?? o.value ?? o.id), description: String(o.description ?? "") }]);

/** session/new 的返回 → 权限模式（新旧两种给法都认）和其它设置项 */
export function readSettings(res: any): { modes: Choice[]; mode: string; modeOption: string; settings: Setting[] } {
  const settings: Setting[] = (Array.isArray(res?.configOptions) ? res.configOptions : []).map((o: any) => ({
    id: String(o.id), name: String(o.name ?? o.id), category: String(o.category ?? ""), current: String(o.currentValue ?? ""), choices: flat(o.options),
  })).filter((s: Setting) => s.choices.length);
  const viaOption = settings.find((s) => s.category === "mode");
  const native: Choice[] = (res?.modes?.availableModes ?? []).map((m: any) => ({ value: String(m.id), name: String(m.name ?? m.id), description: String(m.description ?? "") }));
  const rest = settings.filter((s) => s !== viaOption);
  if (native.length) return { modes: native, mode: String(res.modes.currentModeId ?? ""), modeOption: "", settings: rest };
  return viaOption ? { modes: viaOption.choices, mode: viaOption.current, modeOption: viaOption.id, settings: rest } : { modes: [], mode: "", modeOption: "", settings: rest };
}
export const askModeOf = (modes: Choice[]) => ASK_MODES.find((m) => modes.some((x) => x.value === m)) ?? "";

export class ExternalAgents {
  private procs = new Map<string, Promise<Proc>>();
  private live = new Map<string, Proc>();
  private infos = new Map<string, ExternalInfo>();
  private reaper: ReturnType<typeof setInterval>;

  constructor(readonly catalog: Catalog, readonly approvals: Approvals, private opts: { version: string; proxy?: () => string } ) {
    this.reaper = setInterval(() => {
      for (const [id, p] of this.live) if (!p.turns && Date.now() - p.used > IDLE_KILL_MS) { console.log(`[external] 💤 ${id} 闲了半小时，先关掉`); this.stop(id); }
    }, 60_000);
    this.reaper.unref?.();
  }

  info(id: string): ExternalInfo {
    const i = this.infos.get(id) ?? { state: "stopped", error: "", title: "", version: "", auth: [], needLogin: false, modes: [], mode: "", askMode: "", settings: [], sessions: 0 };
    return { ...i, sessions: this.live.get(id)?.sessions.size ?? 0 };
  }
  private set(id: string, p: Partial<ExternalInfo>) { this.infos.set(id, { ...this.info(id), ...p }); }

  stop(id: string) { this.live.get(id)?.conn.kill(); this.live.delete(id); this.procs.delete(id); }
  stopAll() { clearInterval(this.reaper); for (const id of [...this.live.keys()]) this.stop(id); }

  private envOf(extra: Record<string, string>, own: Record<string, string>): Record<string, string> {
    const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as any;
    // Kagura 里配的代理也给它用：它们多半要连国外的服务。自己环境里配了的不动
    const px = this.opts.proxy?.() ?? "";
    if (px && !env.HTTPS_PROXY && !env.https_proxy) Object.assign(env, { HTTPS_PROXY: px, HTTP_PROXY: px, NO_PROXY: env.NO_PROXY || "localhost,127.0.0.1,::1", NODE_USE_ENV_PROXY: "1" });
    return { ...env, ...extra, ...own };
  }

  /** 启动不跟某一轮的取消挂钩：可能几个会话一起在等它；叫停的那一轮自己不等就行 */
  private connect(a: Agent, stage: (s: string) => void): Promise<Proc> {
    const cur = this.procs.get(a.id);
    if (cur) return cur;
    const p = this.start(a, stage).catch((e) => {
      if (this.procs.get(a.id) === p) this.procs.delete(a.id);
      this.set(a.id, { state: "error", error: e.message });
      throw e;
    });
    this.procs.set(a.id, p);
    return p;
  }

  private async start(a: Agent, stage: (s: string) => void): Promise<Proc> {
    const x = a.external!;
    const cwd = validateCwd(x.cwd);
    this.set(a.id, { state: "starting", error: "" });
    stage("正在启动");
    const spec = x.command ? { command: x.command, args: x.args, env: {} } : await this.catalog.resolve(x.launch, stage);
    stage("正在启动");
    const t0 = Date.now();
    const sessions = new Map<string, Session>();
    const conn: AcpConnection = new AcpConnection({ command: spec.command, args: spec.args, env: this.envOf(spec.env, x.env), cwd }, {
      notify: (method, p) => {
        if (method !== "session/update") return;
        const s = sessions.get(String(p.sessionId));
        if (!s) return;
        s.touch();
        s.sink?.update(p.update);
      },
      request: async (method, p) => {
        if (method === "session/request_permission") {
          const s = sessions.get(String(p.sessionId));
          return s?.ask ? s.ask(p) : { outcome: { outcome: "cancelled" } };
        }
        throw new AcpError(`不支持 ${method}`, -32601);
      },
      closed: (why) => {
        if (this.live.get(a.id)?.conn !== conn) return;
        this.live.delete(a.id); this.procs.delete(a.id);
        const quiet = why === "已停止";
        this.set(a.id, { state: quiet ? "stopped" : "error", error: quiet ? "" : why });
        if (!quiet) { console.log(`[external] ⚠️  ${a.id} ${why}${conn.stderr ? `：${conn.stderr.trim().slice(-300)}` : ""}`); health.record({ kind: "external_exit", ok: false, agent: a.id, detail: { why } }); }
      },
    });
    try {
      const init = await conn.request("initialize", {
        protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "kagura", title: "Kagura", version: this.opts.version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, LIMITS.initMs);
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`它用的 ACP 协议版本是 ${init.protocolVersion}，这里只支持 ${PROTOCOL_VERSION}`);
      const proc: Proc = { conn, init, sessions, turns: 0, used: Date.now() };
      this.live.set(a.id, proc);
      this.set(a.id, { state: "running", error: "", title: String(init.agentInfo?.title ?? init.agentInfo?.name ?? ""), version: String(init.agentInfo?.version ?? ""),
        auth: (init.authMethods ?? []).map((m: any) => ({ id: String(m.id), name: String(m.name ?? m.id), description: String(m.description ?? ""), type: String(m.type ?? "agent") })) });
      console.log(`[external] ▶️  ${a.id} 起来了（${init.agentInfo?.name ?? spec.command} ${init.agentInfo?.version ?? ""}，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      return proc;
    } catch (e: any) {
      const tail = conn.stderr.trim().split("\n").slice(-6).join("\n").slice(-500);
      conn.kill();
      throw new Error(`${a.name} 没启动起来：${e.message}${tail ? `\n${tail}` : ""}`);
    }
  }

  private loginError(a: Agent, detail: string) {
    this.set(a.id, { needLogin: true });
    return new Error(`${a.name} 还没登录：在管理界面「Agents → ${a.name} → 连接」里登录，或者先在这台电脑的终端里打开它登录一次（${detail}）`);
  }

  /** 开一个 / 接回一个 ACP 会话，并把权限模式和设置项调好 */
  private async open(a: Agent, p: Proc, resumeId: string): Promise<{ s: Session; resumed: boolean }> {
    const cwd = validateCwd(a.external!.cwd);
    const caps = p.init.agentCapabilities ?? {};
    const how = caps.sessionCapabilities?.resume ? "session/resume" : caps.loadSession ? "session/load" : "";
    let id = "", res: any = null;
    try {
      if (resumeId && how) {
        try { res = await p.conn.request(how, { sessionId: resumeId, cwd, mcpServers: [] }, LIMITS.initMs); id = resumeId; }
        catch (e: any) { if (e.code === AUTH_REQUIRED || p.conn.dead) throw e; console.log(`[external] ↩️  ${a.id} 之前的会话接不上（${e.message}），开新的`); }
      }
      if (!id) { res = await p.conn.request("session/new", { cwd, mcpServers: [] }, LIMITS.initMs); id = String(res.sessionId); }
    } catch (e: any) { throw e.code === AUTH_REQUIRED ? this.loginError(a, e.message) : new Error(`${a.name} 开不了会话：${e.message}`); }
    const s: Session = { id, sink: null, ask: null, touch: () => {} };
    const r = readSettings(res);
    const askMode = askModeOf(r.modes);
    this.set(a.id, { needLogin: false, modes: r.modes, askMode, settings: r.settings });
    const setOption = (configId: string, value: string) => p.conn.request("session/set_config_option", { sessionId: id, configId, value });
    const want = a.external!.mode || askMode;
    if (want && want !== r.mode) {
      // 切不过去就不跑：宁可用不了，也不能在「不问」的模式下替主人干活
      try { await (r.modeOption ? setOption(r.modeOption, want) : p.conn.request("session/set_mode", { sessionId: id, modeId: want })); }
      catch (e: any) { throw new Error(`${a.name} 切不到权限模式「${r.modes.find((m) => m.value === want)?.name ?? want}」（${e.message}），这次没有执行`); }
    }
    this.set(a.id, { mode: want || r.mode });
    for (const [k, v] of Object.entries(a.external!.options)) {
      const o = r.settings.find((x) => x.id === k);
      if (!o || !v || o.current === v) continue;
      await setOption(k, v).catch((e) => console.log(`[external] ⚠️  ${a.id} 的「${o.name}」没设成 ${v}: ${e.message}`));
    }
    p.sessions.set(id, s);
    return { s, resumed: id === resumeId };
  }

  /** 管理界面「测试连接」：启动、开个会话看看登录没有、有哪些模式和设置 */
  async test(a: Agent): Promise<ExternalInfo> {
    const p = await this.connect(a, () => {});
    const { s } = await this.open(a, p, "");
    p.sessions.delete(s.id);
    if (p.init.agentCapabilities?.sessionCapabilities?.close) await p.conn.request("session/close", { sessionId: s.id }, 10_000).catch(() => {});
    p.used = Date.now();
    return this.info(a.id);
  }

  /** 用它自己的登录方式登录（多半会在这台电脑上打开浏览器） */
  async login(a: Agent, methodId: string): Promise<ExternalInfo> {
    const p = await this.connect(a, () => {});
    if (!this.info(a.id).auth.some((m) => m.id === methodId)) throw new Error("没有这种登录方式");
    await p.conn.request("authenticate", { methodId }, LIMITS.loginMs);
    return this.test(a);
  }

  async turn(t: TurnInput): Promise<TurnOutput> {
    const a = t.agent, x = a.external!;
    if (t.signal.aborted) throw new Error("已取消");
    // 别的会话正在启动它时一起等，但主人叫停这一轮就不等了
    const cancelled = new Promise<never>((_, no) => t.signal.addEventListener("abort", () => no(new Error("已取消")), { once: true }));
    cancelled.catch(() => {});
    const p = await Promise.race([this.connect(a, t.stage), cancelled]);
    p.turns++;
    p.used = Date.now();
    let s: Session | undefined;
    try {
      t.stage("接上会话");
      const cwd = validateCwd(x.cwd);
      let saved: { id: string; cwd: string } | null = null;
      try { saved = JSON.parse(t.store.getExt(t.sessionKey) || "null"); } catch { /* 当没有 */ }
      if (saved && saved.cwd !== cwd) saved = null;
      s = saved ? p.sessions.get(saved.id) : undefined;
      if (!s) {
        const o = await Promise.race([this.open(a, p, saved?.id ?? ""), cancelled]);
        s = o.s;
        t.store.setExt(t.sessionKey, JSON.stringify({ id: s.id, cwd }));
        if (saved && !o.resumed) t.events.message({ role: "assistant", content: [{ type: "text", text: `（${a.name} 那边接不上之前的会话，从这里起是新的上下文：前面说过的它不记得了。）` }], api: "acp", provider: "external", model: "note", usage: undefined, stopReason: "stop", timestamp: Date.now() });
      }
      return await this.prompt(t, p, s);
    } finally {
      if (s) { s.sink = null; s.ask = null; s.touch = () => {}; }
      p.turns--;
      p.used = Date.now();
    }
  }

  private async prompt(t: TurnInput, p: Proc, s: Session): Promise<TurnOutput> {
    const a = t.agent;
    const busy = "正在干活";
    let plan = "";
    t.stage(busy);
    const sink = new TurnSink({ ...t.events, plan: (done, total, now) => { plan = `计划 ${done}/${total}${now ? `：${now.slice(0, 40)}` : ""}`; t.stage(plan); } }, x(a));
    let last = Date.now(), start = last, tick = last, waiting = 0, why = "";
    const stopAc = new AbortController();        // 停这一轮：主人叫停、超时都走它，等着的批准请求一起撤掉
    s.sink = sink;
    s.touch = () => { last = Date.now(); };
    s.ask = async (q) => {
      const tool = sink.tool(q.toolCall ?? {});
      const options = (Array.isArray(q.options) ? q.options : []).map((o: any) => ({ id: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? "") }));
      waiting++;
      t.stage("等主人批准");
      try {
        const id = await this.approvals.ask({ agent: a.id, agentName: a.name, session: t.sessionKey, action: tool.kind === "other" ? "用一个工具" : KIND[tool.kind] ?? "用一个工具", detail: approvalDetail(tool), cwd: a.external!.cwd, options, origin: t.origin }, stopAc.signal);
        return { outcome: id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" } };
      } finally { waiting--; last = Date.now(); if (!waiting) t.stage(plan || busy); }
    };
    let give: (e: Error) => void = () => {};
    const gaveUp = new Promise<never>((_, no) => { give = no; });
    gaveUp.catch(() => {});
    const stop = (reason: string) => {
      if (why) return;
      why = reason;
      stopAc.abort();
      p.conn.notify("session/cancel", { sessionId: s.id });
      // 不理会取消的：这个会话不要了；没有别的会话在用就连进程一起关
      setTimeout(() => {
        if (s.sink !== sink) return;
        console.log(`[external] 🛑 ${a.id} 叫停了没反应，${p.turns > 1 ? "丢掉这个会话" : "关掉它的进程"}`);
        p.sessions.delete(s.id);
        give(new Error(why));
        if (p.turns <= 1) this.stop(a.id);
      }, LIMITS.cancelMs);
    };
    const onAbort = () => stop("已取消");
    t.signal.addEventListener("abort", onAbort, { once: true });
    if (t.signal.aborted) onAbort();
    const timer = setInterval(() => {
      const now = Date.now(), dt = now - tick;
      tick = now;
      if (waiting) { start += dt; last = now; return; }          // 等主人批准不算它的时间
      const lim = sink.running ? LIMITS.toolMs : LIMITS.idleMs;
      if (now - last > lim) stop(`${a.name} 超时（${Math.round(lim / 60000)} 分钟没有任何进展）`);
      else if (now - start > LIMITS.maxMs) stop(`${a.name} 超时（这一轮超过 ${Math.round(LIMITS.maxMs / 60000)} 分钟）`);
    }, LIMITS.tickMs);
    try {
      const canSee = !!p.init.agentCapabilities?.promptCapabilities?.image;
      const prompt = [{ type: "text", text: t.text + (t.images.length && !canSee ? "\n（主人还发了图片，但你看不了图片）" : "") },
        ...(canSee ? t.images.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })) : [])];
      const r = await Promise.race([p.conn.request("session/prompt", { sessionId: s.id, prompt }, 0), gaveUp]);
      if (why) throw new Error(why);
      sink.end();
      const stopReason = String(r.stopReason ?? "end_turn");
      const note = stopReason === "refusal" ? "（它拒绝了这个请求）" : stopReason === "max_tokens" ? "（写到输出上限被截断了）" : stopReason === "max_turn_requests" ? "（到了它自己的单轮上限，说「继续」可以接着做）" : "";
      return { text: [sink.finalText, note].filter(Boolean).join("\n") || "（做完了，它没有留下说明）", tools: sink.toolNames, stopReason };
    } catch (e: any) {
      sink.end(why ? "（没做完就停了）" : "");
      if (why) throw new Error(why);
      if (e.code === AUTH_REQUIRED) throw this.loginError(a, e.message);
      throw new Error(p.conn.dead ? `${a.name} 的${p.conn.dead}${p.conn.stderr.trim() ? `：${p.conn.stderr.trim().slice(-300)}` : ""}` : `${a.name} 出错了：${e.message}`);
    } finally {
      clearInterval(timer);
      t.signal.removeEventListener("abort", onAbort);
      stopAc.abort();
      s.sink = null;
    }
  }
}
const x = (a: Agent) => a.external?.registry_id || path.basename(a.external?.command ?? "") || "external";
