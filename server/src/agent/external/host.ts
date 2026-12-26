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
import spawn from "cross-spawn";
import { killTree } from "../tools/exec.ts";
import { insideWsl, toWsl, wslCommand, wslHome } from "./wsl.ts";
import { type SpawnSpec, AcpConnection, AcpError, AUTH_REQUIRED, PROTOCOL_VERSION } from "./acp.ts";
import type { Approvals } from "./approvals.ts";
import type { Catalog, Launch, Resolved } from "./catalog.ts";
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
  /** 在哪个 WSL 发行版里跑（只有 Windows 版有用）；空 = 就在这台电脑上跑 */
  wsl: string;
  /** 项目目录（绝对路径；WSL 里的写成 \\\\wsl.localhost\\<发行版>\\…） */
  cwd: string;
  /** 权限模式；空 = 自动选「每次都问」的那个 */
  mode: string;
  /** 它自己的设置项（模型等）：设置项 id → 值 */
  options: Record<string, string>;
  /** 在外部任务的单独副本里干活时：ask = 都问；edits = 改副本里的文件不问，其它照问；all = 都不问 */
  auto: "ask" | "edits" | "all";
  /** 单独登录的账号名（ACCOUNT_ENV 里的才支持）；空 = 这台电脑上已经登录的那个 */
  account: string;
  /** 没有 ACP、用终端方式接的：只能在管理界面的终端里用 */
  terminal: boolean;
}
/** 这个会话在哪干活、哪些操作不用问 */
export interface Place { cwd: string; auto: ExternalConfig["auto"]; /** 主人不在（夜里的待办）：要批准的直接当没批准，不半夜去吵人 */ quiet?: boolean }
/** 换个配置目录就能登录另一个账号的 */
export const ACCOUNT_ENV: Record<string, string> = { "claude-acp": "CLAUDE_CONFIG_DIR", "codex-acp": "CODEX_HOME" };
interface Agent { id: string; name: string; external?: ExternalConfig | null }
/** 会话映射存哪（AgentStore） */
export interface ExtStore { getExt(key: string): string; setExt(key: string, v: string): void }
export interface TurnUsage { input: number; output: number; cacheRead: number; cacheWrite: number; /** 它自己报的费用（美元，按 API 价折算；用订阅的不是真花的钱） */ usd: number }

export interface TurnInput {
  agent: Agent; store: ExtStore; sessionKey: string; text: string; images: { data: string; mimeType: string }[];
  signal: AbortSignal; origin: string; /** 这一轮最多多久（不给就用 LIMITS.maxMs） */ maxMs?: number; stage(s: string): void; events: Omit<SinkEvents, "plan">;
}
export interface TurnOutput { text: string; tools: string[]; stopReason: string; usage: TurnUsage | null }

export interface Choice { value: string; name: string; description: string }
export interface Setting { id: string; name: string; category: string; current: string; choices: Choice[] }
export interface AuthMethod { id: string; name: string; description: string; type: string; args?: string[]; env?: Record<string, string> }
export interface QuotaPool { poolId: string; label?: string; url?: string; state?: string; meters: { meterId: string; label?: string; usedPercent?: number; used?: number; limit?: number; remaining?: number; unit?: string; resetsAt?: string; status?: string }[] }
export interface ExternalInfo {
  state: "stopped" | "starting" | "running" | "error"; error: string; /** 启动到哪一步了 */ stage: string; title: string; version: string;
  auth: AuthMethod[]; needLogin: boolean;
  modes: Choice[]; mode: string;
  /** 默认用的「每次都问」模式；空 = 它没有这样的模式，问不问由它自己定 */
  askMode: string; settings: Setting[]; sessions: number;
  /** 账号限额；null = 它不报 */
  quota: { at: number; pools: QuotaPool[] } | null;
}

export const LIMITS = {
  /** 没在用工具、也没有任何动静 */
  idleMs: 10 * 60_000,
  /** 一个工具（跑测试、编译）最多多久没动静 */
  toolMs: 30 * 60_000,
  /** 一轮总时长；等主人批准的时间不算 */
  maxMs: 2 * 3600_000,
  /** 第一次用时下载它的程序（Claude Code 解开有 300 多 MB） */
  downloadMs: 30 * 60_000,
  initMs: 5 * 60_000, loginMs: 5 * 60_000, cancelMs: 5000, tickMs: 1000,
};
const IDLE_KILL_MS = 30 * 60_000;
/** 「每次都问」的模式在各家叫什么（按先后挑第一个有的）。Codex 的 read-only = 改文件、联网都要问 */
const ASK_MODES = ["default", "ask", "manual", "always-ask", "read-only"];

interface Session { id: string; sink: TurnSink | null; ask: ((p: any) => Promise<any>) | null; touch: () => void; /** 它报的累计费用 */ cost: number }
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

/** 这个操作只改文件的话，改哪些；还带别的（执行命令）或者没说清楚返回空 */
export function editPaths(tool: { kind: string; rawInput: any; content: any[]; locations: any[] }): string[] {
  if (!["edit", "delete", "move"].includes(tool.kind) || tool.rawInput?.command || tool.rawInput?.cmd) return [];
  return [...tool.locations.map((l) => l?.path), ...tool.content.filter((c) => c?.type === "diff").map((c) => c.path)].filter((p) => typeof p === "string" && p);
}
/** 改的文件是不是都在 root 里面（跟着符号链接看真实位置；.git 不算，改钩子能执行命令） */
export function editsInside(tool: { kind: string; rawInput: any; content: any[]; locations: any[] }, root: string): boolean {
  const paths = editPaths(tool);
  if (!paths.length) return false;
  let home: string;
  try { home = fs.realpathSync(root); } catch { return false; }
  return paths.every((p) => {
    let cur = path.resolve(root, p);
    const rest: string[] = [];
    for (;;) {
      try { fs.lstatSync(cur); break; } catch { /* 还没有这一级 */ }
      const up = path.dirname(cur);
      if (up === cur) return false;
      rest.unshift(path.basename(cur)); cur = up;
    }
    let real: string;
    try { real = path.join(fs.realpathSync(cur), ...rest); } catch { return false; }        // 断了的符号链接：不替主人猜
    const rel = path.relative(home, real);
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel) && !rel.split(/[\\/]/).some((x) => x.toLowerCase() === ".git");
  });
}

export class ExternalAgents {
  private procs = new Map<string, Promise<Proc>>();
  private live = new Map<string, Proc>();
  /** 正在下载 / 启动的：停止、改设置时要能停下来 */
  private starting = new Map<string, AbortController>();
  private infos = new Map<string, ExternalInfo>();
  private reaper: ReturnType<typeof setInterval>;
  /** 会话 → 工作目录和权限（外部任务、待办各有各的），不给就是项目目录、都问 */
  place: (a: any, sessionKey: string) => Place | null = () => null;

  constructor(readonly catalog: Catalog, readonly approvals: Approvals, private opts: { version: string; proxy?: () => string; accountsDir?: string } ) {
    this.reaper = setInterval(() => {
      for (const [id, p] of this.live) if (!p.turns && Date.now() - p.used > IDLE_KILL_MS) { console.log(`[external] 💤 ${id} 闲了半小时，先关掉`); this.stop(id); }
    }, 60_000);
    this.reaper.unref?.();
  }

  info(id: string): ExternalInfo {
    const i = this.infos.get(id) ?? { state: "stopped", error: "", stage: "", title: "", version: "", auth: [], needLogin: false, modes: [], mode: "", askMode: "", settings: [], sessions: 0, quota: null };
    return { ...i, sessions: this.live.get(id)?.sessions.size ?? 0 };
  }
  private set(id: string, p: Partial<ExternalInfo>) { this.infos.set(id, { ...this.info(id), ...p }); }

  stop(id: string) {
    const s = this.starting.get(id);
    if (s) { this.starting.delete(id); this.procs.delete(id); this.set(id, { state: "stopped", error: "", stage: "" }); s.abort(); }
    this.live.get(id)?.conn.kill(); this.live.delete(id); this.procs.delete(id);
  }
  stopAll() { clearInterval(this.reaper); for (const id of [...this.live.keys(), ...this.starting.keys()]) this.stop(id); }

  /** 它的环境变量：系统的 + 代理 + 账号目录 + 自己填的 */
  private accountEnv(a: Agent): Record<string, string> {
    const x = a.external!, k = ACCOUNT_ENV[x.registry_id];
    if (!x.account || !k || !this.opts.accountsDir) return {};
    const dir = path.join(this.opts.accountsDir, x.registry_id, x.account);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return { [k]: dir };
  }
  /** 在终端里跑它：登录（方法自带的参数接在启动命令后面），或者用终端方式接的 agent 本身 */
  async terminalSpec(a: Agent, method?: string): Promise<{ command: string; args: string[]; env: Record<string, string>; cwd: string }> {
    const x = a.external!, m = method ? this.info(a.id).auth.find((y) => y.id === method && y.type === "terminal") : undefined;
    if (method && !m) throw new Error("没有这种登录方式");
    if (x.wsl) await wslHome(x.wsl);
    const cwd = validateCwd(x.cwd);
    const spec: Resolved = x.command ? { command: x.command, args: x.args, env: {} } : await this.catalog.resolve(x.launch, () => {}, x.wsl);
    return this.spawnSpec(a, { ...spec, args: [...spec.args, ...(m?.args ?? [])] }, cwd, m?.env);
  }

  /** 真正要起的进程（在 WSL 里跑的包一层） */
  private spawnSpec(a: Agent, r: Resolved, cwd: string, more: Record<string, string> = {}): SpawnSpec {
    const x = a.external!, extra = { ...r.env, ...this.accountEnv(a) }, own = { ...x.env, ...more };
    if (!x.wsl) return { command: r.command, args: r.args, env: this.envOf(extra, own), cwd };
    // 代理不带过去：WSL 里的 127.0.0.1 多半不是 Windows 的，主人在那边的 shell 里自己配过
    for (const k of Object.values(ACCOUNT_ENV)) if (extra[k]) extra[k] = toWsl(extra[k]);
    return wslCommand(x.wsl, cwd, r.command, r.args, { ...extra, ...own }, Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as any);
  }

  /** 第一次用：先把程序下载好再启动。npx 边下边启动时一点动静都没有，和卡死分不出来，还会撞上启动的时限、下次从头再来 */
  private async download(spec: SpawnSpec, stage: (s: string) => void, signal: AbortSignal): Promise<void> {
    const t0 = Date.now(), at = () => { const s = Math.round((Date.now() - t0) / 1000); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
    const show = () => stage(`第一次用，正在下载它的程序（${at()}，可能有几百 MB）`);
    show();
    const tick = setInterval(show, 1000);
    try {
      await new Promise<void>((ok, no) => {
        const c = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
        let err = "";
        const end = (e?: Error) => { clearTimeout(timer); signal.removeEventListener("abort", stop); if (e) no(e); else ok(); };
        const stop = () => { killTree(c.pid); end(new Error("已停止")); };
        const timer = setTimeout(() => { killTree(c.pid); end(new Error(`${Math.round(LIMITS.downloadMs / 60000)} 分钟还没下载完，看看网络和代理`)); }, LIMITS.downloadMs);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) return stop();
        c.stderr!.on("data", (d) => { err = (err + d).slice(-4000); });
        c.on("error", (e: any) => end(new Error(e.code === "ENOENT" ? `找不到命令 ${spec.command}` : e.message)));
        c.on("close", (code) => end(code ? new Error(`下载没成功（${code}）：${err.trim().slice(-500)}`) : undefined));
      });
      console.log(`[external] ⬇️  程序下载好了（${at()}）`);
    } finally { clearInterval(tick); }
  }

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
    const ac = new AbortController();
    this.starting.set(a.id, ac);
    const p = this.start(a, (s) => { if (!ac.signal.aborted) this.set(a.id, { stage: s }); stage(s); }, ac.signal).catch((e) => {
      // 被停掉的不算出错；这时可能已经按新设置重新在启动了，别动它的状态
      if (this.procs.get(a.id) === p) { this.procs.delete(a.id); this.set(a.id, { state: "error", error: e.message, stage: "" }); }
      throw e;
    }).finally(() => { if (this.starting.get(a.id) === ac) this.starting.delete(a.id); });
    this.procs.set(a.id, p);
    return p;
  }

  private async start(a: Agent, stage: (s: string) => void, signal: AbortSignal): Promise<Proc> {
    const x = a.external!;
    this.set(a.id, { state: "starting", error: "" });
    stage(x.wsl ? `正在启动 WSL（${x.wsl}）` : "正在启动");
    if (x.wsl) await wslHome(x.wsl);
    const cwd = validateCwd(x.cwd);
    const spec: Resolved = x.command ? { command: x.command, args: x.args, env: {} } : await this.catalog.resolve(x.launch, stage, x.wsl);
    const key = `${x.wsl}|${spec.pkg}`, fresh = !!spec.pkg && !this.catalog.isReady(key);
    if (fresh && spec.prepare) {
      try { await this.download(this.spawnSpec(a, { ...spec, args: spec.prepare }, cwd), stage, signal); }
      catch (e: any) { throw new Error(`${a.name} 没启动起来：${e.message}`); }
    }
    if (signal.aborted) throw new Error("已停止");
    stage(fresh && !spec.prepare ? "第一次用，正在下载并启动" : "正在启动");
    const t0 = Date.now();
    const sessions = new Map<string, Session>();
    const conn: AcpConnection = new AcpConnection(this.spawnSpec(a, spec, cwd), {
      notify: (method, p) => {
        if (method === "quota/status_update") { this.setQuota(a.id, p); return; }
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
    const abort = () => conn.kill();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const init = await conn.request("initialize", {
        protocolVersion: PROTOCOL_VERSION, clientInfo: { name: "kagura", title: "Kagura", version: this.opts.version },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } },
      }, fresh && !spec.prepare ? LIMITS.downloadMs : LIMITS.initMs);
      if (signal.aborted) throw new Error("已停止");
      if (spec.pkg) this.catalog.setReady(key, true);
      if (init.protocolVersion !== PROTOCOL_VERSION) throw new Error(`它用的 ACP 协议版本是 ${init.protocolVersion}，这里只支持 ${PROTOCOL_VERSION}`);
      const proc: Proc = { conn, init, sessions, turns: 0, used: Date.now() };
      this.live.set(a.id, proc);
      this.set(a.id, { state: "running", error: "", stage: "", title: String(init.agentInfo?.title ?? init.agentInfo?.name ?? ""), version: String(init.agentInfo?.version ?? ""),
        auth: (init.authMethods ?? []).map((m: any) => ({ id: String(m.id), name: String(m.name ?? m.id), description: String(m.description ?? ""), type: String(m.type ?? "agent"), ...(m.type === "terminal" ? { args: (Array.isArray(m.args) ? m.args : []).map(String), env: m.env && typeof m.env === "object" && !Array.isArray(m.env) ? m.env : {} } : {}) })) });
      console.log(`[external] ▶️  ${a.id} 起来了（${init.agentInfo?.name ?? spec.command} ${init.agentInfo?.version ?? ""}，${((Date.now() - t0) / 1000).toFixed(1)}s）`);
      return proc;
    } catch (e: any) {
      const tail = conn.stderr.trim().split("\n").slice(-6).join("\n").slice(-500);
      conn.kill();
      if (spec.pkg && !signal.aborted) this.catalog.setReady(key, false);       // 也许是 npm 缓存清过了：下次先下载
      throw new Error(`${a.name} 没启动起来：${e.message}${tail ? `\n${tail}` : ""}`);
    }
  }

  private loginError(a: Agent, detail: string) {
    this.set(a.id, { needLogin: true });
    return new Error(`${a.name} 还没登录：在管理界面「Agents → ${a.name} → 连接」里登录，或者先在这台电脑的终端里打开它登录一次（${detail}）`);
  }

  /** 开一个 / 接回一个 ACP 会话，并把权限模式和设置项调好 */
  private async open(a: Agent, p: Proc, resumeId: string, dir = a.external!.cwd): Promise<{ s: Session; resumed: boolean }> {
    const cwd = a.external!.wsl ? toWsl(validateCwd(dir)) : validateCwd(dir);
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
    const s: Session = { id, sink: null, ask: null, touch: () => {}, cost: 0 };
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

  private setQuota(id: string, q: any) { if (Array.isArray(q?.pools)) this.set(id, { quota: { at: Date.now(), pools: q.pools.map((x: any) => ({ ...x, meters: Array.isArray(x.meters) ? x.meters : [] })) } }); }
  /** 问它账号限额还剩多少（它自己去查，Kagura 不碰登录凭据）。不支持的、没在运行的就用上次的 */
  async quota(id: string): Promise<ExternalInfo["quota"]> {
    const p = this.live.get(id);
    if (p?.init.agentCapabilities?.quota) {
      try { this.setQuota(id, await p.conn.request("quota/status", {}, 20_000)); }
      catch (e: any) { console.log(`[external] ⚠️  ${id} 的限额没查到: ${e.message}`); }
    }
    return this.info(id).quota;
  }

  /** 管理界面「测试连接」：启动、开个会话看看登录没有、有哪些模式和设置 */
  async test(a: Agent): Promise<ExternalInfo> {
    if (a.external!.terminal) throw new Error(`${a.name} 是用终端方式接的，直接打开终端用`);
    if (this.info(a.id).needLogin && !this.live.get(a.id)?.turns) this.stop(a.id);       // 可能刚在终端里登录过：重新起才认得
    const p = await this.connect(a, () => {});
    const { s } = await this.open(a, p, "");
    await this.quota(a.id);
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
    if (x.terminal) throw new Error(`${a.name} 是用终端方式接的，只能在管理界面「Agents → ${a.name}」的终端里用`);
    const place = this.place(a, t.sessionKey) ?? { cwd: x.cwd, auto: "ask" as const };
    // 别的会话正在启动它时一起等，但主人叫停这一轮就不等了
    const cancelled = new Promise<never>((_, no) => t.signal.addEventListener("abort", () => no(new Error("已取消")), { once: true }));
    cancelled.catch(() => {});
    const p = await Promise.race([this.connect(a, t.stage), cancelled]);
    p.turns++;
    p.used = Date.now();
    let s: Session | undefined;
    try {
      t.stage("接上会话");
      const cwd = validateCwd(place.cwd);
      let saved: { id: string; cwd: string; cost?: number } | null = null;
      try { saved = JSON.parse(t.store.getExt(t.sessionKey) || "null"); } catch { /* 当没有 */ }
      if (saved && saved.cwd !== cwd) saved = null;
      s = saved ? p.sessions.get(saved.id) : undefined;
      if (!s) {
        const o = await Promise.race([this.open(a, p, saved?.id ?? "", cwd), cancelled]);
        s = o.s;
        if (o.resumed) s.cost = saved?.cost ?? 0;
        t.store.setExt(t.sessionKey, JSON.stringify({ id: s.id, cwd, cost: s.cost }));
        if (saved && !o.resumed) t.events.message({ role: "assistant", content: [{ type: "text", text: `（${a.name} 那边接不上之前的会话，从这里起是新的上下文：前面说过的它不记得了。）` }], api: "acp", provider: "external", model: "note", usage: undefined, stopReason: "stop", timestamp: Date.now() });
      }
      const before = s.cost;
      const r = await this.prompt(t, p, s, { ...place, cwd });
      // 这一轮跑的时候主人可能清空了会话：记着的已经不是这个了，别再写回去
      const still = () => { try { return JSON.parse(t.store.getExt(t.sessionKey) || "null")?.id === s!.id; } catch { return false; } };
      if (s.cost !== before && still()) t.store.setExt(t.sessionKey, JSON.stringify({ id: s.id, cwd, cost: s.cost }));
      return r;
    } finally {
      if (s) { s.sink = null; s.ask = null; s.touch = () => {}; }
      p.turns--;
      p.used = Date.now();
    }
  }

  private async prompt(t: TurnInput, p: Proc, s: Session, place: Place): Promise<TurnOutput> {
    const a = t.agent;
    const busy = "正在干活";
    let plan = "";
    t.stage(busy);
    const sink = new TurnSink({ ...t.events, plan: (done, total, now) => { plan = `计划 ${done}/${total}${now ? `：${now.slice(0, 40)}` : ""}`; t.stage(plan); } }, x(a));
    let last = Date.now(), start = last, tick = last, waiting = 0, why = "";
    const stopAc = new AbortController();        // 停这一轮：主人叫停、超时都走它，等着的批准请求一起撤掉
    // 费用是这个会话累计的，这一轮花的 = 差值（它重新计数时从头算）
    const cost0 = s.cost;
    const denied: string[] = [];
    s.sink = sink;
    s.touch = () => { last = Date.now(); };
    s.ask = async (q) => {
      const tool = sink.tool(q.toolCall ?? {});
      const options = (Array.isArray(q.options) ? q.options : []).map((o: any) => ({ id: String(o.optionId), name: String(o.name ?? o.optionId), kind: String(o.kind ?? "") }));
      const once = options.find((o: any) => o.kind === "allow_once");
      if (once && (place.auto === "all" || (place.auto === "edits" && (a.external!.wsl ? !!editPaths(tool).length && await insideWsl(a.external!.wsl, place.cwd, editPaths(tool)) : editsInside(tool, place.cwd))))) return { outcome: { outcome: "selected", optionId: once.id } };
      if (place.quiet) {
        const what = approvalDetail(tool).replace(/\s+/g, " ").slice(0, 100);
        denied.push(what);
        console.log(`[external] 🌙 ${a.id} 想${KIND[tool.kind] ?? "用一个工具"}，主人不在，没批准：${what}`);
        const no = options.find((o: any) => o.kind === "reject_once") ?? options.find((o: any) => String(o.kind).startsWith("reject"));
        return { outcome: no ? { outcome: "selected", optionId: no.id } : { outcome: "cancelled" } };
      }
      waiting++;
      t.stage("等主人批准");
      try {
        const id = await this.approvals.ask({ agent: a.id, agentName: a.name, session: t.sessionKey, action: tool.kind === "other" ? "用一个工具" : KIND[tool.kind] ?? "用一个工具", detail: approvalDetail(tool), cwd: place.cwd, options, origin: t.origin }, stopAc.signal);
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
    const maxMs = Math.min(LIMITS.maxMs, t.maxMs ?? Infinity);
    const onAbort = () => stop("已取消");
    t.signal.addEventListener("abort", onAbort, { once: true });
    if (t.signal.aborted) onAbort();
    const timer = setInterval(() => {
      const now = Date.now(), dt = now - tick;
      tick = now;
      if (waiting) { start += dt; last = now; return; }          // 等主人批准不算它的时间
      const lim = sink.running ? LIMITS.toolMs : LIMITS.idleMs;
      if (now - last > lim) stop(`${a.name} 超时（${Math.round(lim / 60000)} 分钟没有任何进展）`);
      else if (now - start > maxMs) stop(`${a.name} 超时（这一轮超过 ${Math.round(maxMs / 60000)} 分钟）`);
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
      // 放在前面：待办靠最后一行判断做没做完
      const skipped = denied.length ? `（有 ${denied.length} 个操作因为你不在、没人批准，没有执行：${denied.slice(0, 5).join("；")}${denied.length > 5 ? "……" : ""}）` : "";
      const n = (v: any) => (Number.isFinite(v) && v > 0 ? Number(v) : 0), u = r.usage;
      const usage = u || sink.cost !== null ? { input: n(u?.inputTokens), output: n(u?.outputTokens) , cacheRead: n(u?.cachedReadTokens), cacheWrite: n(u?.cachedWriteTokens), usd: 0 } : null;
      if (usage && sink.cost !== null) { usage.usd = sink.cost >= cost0 ? sink.cost - cost0 : sink.cost; s.cost = sink.cost; }
      return { usage, text: [skipped, sink.finalText, note].filter(Boolean).join("\n") || "（做完了，它没有留下说明）", tools: sink.toolNames, stopReason };
    } catch (e: any) {
      sink.end(why ? "（没做完就停了）" : "");
      if (why) throw new Error(why);
      if (e.code === AUTH_REQUIRED) throw this.loginError(a, e.message);
      if (e.code === -32003) throw new Error(`${a.name} 的额度用完了${e.data?.resetsAt ? `，${new Date(e.data.resetsAt).toLocaleString("zh-CN", { hour12: false })} 恢复` : ""}（${e.message}）`);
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
