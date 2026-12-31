// 待办（延迟执行）：白天遇到改代码、整理资料这类又大又不急的活，先记成待办，夜间静默时段再一件件做，
// 做完的结果第二天早上统一汇报。订阅制的额度按时段算（比如 5 小时一窗），白天留给对话，夜里空着的额度拿来干活。
//
//   排队   agent 用 task_add 记（只在可信会话里有），管理界面也能新建；run_at 空 = 等下一个静默时段，有值 = 到点就做
//   执行   一次只做一件（不跟白天的对话抢额度），全新上下文（执行时看不到当时的聊天，所以 detail 要写清楚），
//          单件最长 max_minutes；管理界面可以立即执行、撤销、改开始时间、改内容
//   验收   最后必须单独写一行「状态：完成 / 没做完：… / 需要主人：…」（LRN 2026-10-30，症状「报了已完成实际没做完」：
//          模型说一句「接下来我改 X」就结束了本轮、输出被截断、工具报错了却说搞定了，以前一律记成完成）。
//          没写状态行或被截断就在同一个会话里催她接着做（最多 MAX_ROUNDS 轮，总时长不超过 max_minutes）；
//          只有「完成」才算 done，其余记 partial（没做完），可以「继续做」（接着原会话）或「重新开始」
//   汇报   做完不马上说（半夜别出声）：不在静默时段且过了 report_at（默认早上 8 点）才按来源汇报，同一来源的合成一条
//
// 存 system.sqlite 的 tasks 表（导出时跟着「定时任务」那一项走），设置存同库的 task_settings。
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { inActiveHours } from "./cron.ts";
import type { RunRequest, RunResult } from "./runtime.ts";
import { GUARD_STOP } from "./runtime.ts";
import { WATCHDOG_TAG } from "./watchdog.ts";
import { health } from "./health.ts";
import type { AgentRegistry } from "./registry.ts";

export type TaskStatus = "queued" | "running" | "done" | "partial" | "failed" | "cancelled";

export interface Task {
  id: string; agent: string; title: string; detail: string;
  status: TaskStatus;
  /** 秒；null = 等下一个静默时段 */
  run_at: number | null;
  /** 结果汇报到哪：device:<id> / feishu:<账号>:<聊天> / webchat / ""（只在管理界面看） */
  origin: string;
  trusted: boolean;
  source: "agent" | "admin";
  created: number; updated: number; started: number | null; finished: number | null;
  result: string; error: string;
  tokens_in: number; tokens_out: number; cost: number;
  attempts: number;
  /** 结果汇报过了没有；汇报到哪 */
  reported: boolean; delivered: string;
  /** 下次执行接着原会话做（没做完时「继续做」），不从头开始 */
  resume?: boolean;
  /** 交给哪个外部 agent 做（agent 是谁的待办、谁来汇报）；work = 它在哪个外部任务（单独副本）里做 */
  worker?: string; work?: number;
  /** 主人看过结果后的意见，这次就是来改这些的；做完清掉 */
  feedback?: string;
}

/** 每次执行最多催几轮「接着做」（不算第一轮） */
export const MAX_ROUNDS = 4;
/**
 * 一轮的额度（单轮上限：工具次数 / token）用完被叫停，还没做完：换一轮新的额度接着做，最多再接这么多轮（LRN 2026-11-01，
 * 症状「待办做到一半 token 触顶就停了，标成没做完，要人第二天手动点继续」）。和 MAX_ROUNDS、单件总时长一起封顶，不会无限续
 */
export const MAX_GUARD_CONTINUES = 2;
/**
 * 她自己说「时间 / 额度不够了、下一轮再做」就收工，可额度和时间其实还剩很多：顶回去、让她接着动手，最多这么多次
 * （2026-11-28，主人「头雕待办做了一周都没完成，每次都是只分析没有任何产出」：一轮只调了 3 次模型，她写「本轮预算用完了」+「状态：没做完」，
 * 系统见到状态行就收了——每晚分析一遍、写个方案、说下一轮动手，一周没产出一个文件）
 */
export const MAX_PUSHBACKS = 2;
/** 至少还剩这么多时间（秒，且不少于单件时长的四分之一）才顶回去 */
const PUSH_MIN_LEFT = 600;
/** 她把「没做完」推给时间 / 额度、或者推到下一轮 */
export const DEFER_RE = /预算|额度|时间(不够|用完|到了|有限|不多)|没时间|时长|来不及|token|调用次数|(本|这一?)轮.{0,8}(用完|不够|到头|结束|的时间)|下一?轮|下次|明晚|改天/;
/** 「需要主人」其实只是问要不要接着做 */
const ASK_GO_RE = /(要不要|是否|可以).{0,20}(下一?轮|下次|继续|接着|动手|开始)/;
const STATUS_LINE = /(?:^|\n)\s*[*_`#>\-\s]*状态\s*[:：]\s*(完成|没做完|需要主人)\s*[:：，,]?\s*([^\n]*)\s*$/;
export type Verdict = { v: "done" | "partial" | "blocked" | "none"; why: string; body: string };

/** 从最后的汇报里取状态行（必须在末尾）。body = 去掉状态行的汇报 */
export function verdictOf(text: string): Verdict {
  const t = text.trim();
  const m = STATUS_LINE.exec(t);
  if (!m) return { v: "none", why: "", body: t };
  const body = t.slice(0, m.index).trim();
  const why = m[2].replace(/[*_`]+$/g, "").trim();
  return { v: m[1] === "完成" ? "done" : m[1] === "没做完" ? "partial" : "blocked", why, body: body || t };
}

const FINISH_RULE = "最后单独一行写状态（必须写，系统靠它判断做没做完）：\n"
  + "- 「状态：完成」——确实做完并检查过（改了代码就跑过测试 / 看过结果，写了文件就确认文件在）；\n"
  + "- 「状态：没做完：原因」——真卡住了：报错修不好、缺文件 / 权限 / 信息。时间和额度由系统管（快到了会提醒、到了会叫停或续上），别因为觉得「时间不够」「额度不够」就停；\n"
  + "- 「状态：需要主人：要主人决定什么」。\n"
  + "别把计划当成完成：说了「接下来我会…」就接着去做，做完再写状态。";
const GUARD_CONTINUE_PROMPT = "[继续待办] 上一轮的额度（工具调用次数 / token）用完了，系统给你换了一轮新的额度。"
  + "先简单回顾一下已经做完了什么、还差什么，然后接着把剩下的做完——别从头再来，也别重复已经做过的步骤。\n";
const CONTINUE_PROMPT = "[继续待办] 你还没写最后的「状态：…」那一行，说明这件事还没做完。接着做下去；"
  + "已经做完的话先检查一遍结果，再汇报并写状态行。\n" + FINISH_RULE;

export interface TaskSettings {
  /** 静默时段：没定时间的待办在这段时间里自动做 */
  window: string;
  /** 夜里做完的结果几点汇报；空 = 做完就报（不在静默时段时） */
  report_at: string;
  /** 单件最长分钟数（总时长上限，防死循环） */
  max_minutes: number;
  /** false = 静默时段不自动做，只能手动执行 / 到点执行 */
  auto: boolean;
}

export const DEFAULT_TASK_SETTINGS: TaskSettings = { window: "01:00-06:00", report_at: "08:00", max_minutes: 60, auto: true };
const HM = /^(\d{1,2}):(\d{2})$/;
const WINDOW = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/;

export interface TaskHost {
  run(req: RunRequest): Promise<RunResult>;
  /** 待办一轮的上限（工具调用次数 / token），写进提示里、顶回去时说给她听 */
  limits?(): { toolCalls: number; tokens: number };
  /** 清空某个会话的历史（「重新开始」时用） */
  reset?(agentId: string, sessionKey: string): void;
  /** 交给外部 agent 的：开始前准备好干活的地方（git 项目开单独副本），返回外部任务编号；不是 git 项目返回 undefined */
  prepare?(t: Task): Promise<number | undefined>;
  /** 交给外部 agent 的：接在汇报后面的话（改了多少、怎么合并） */
  summary?(t: Task): Promise<string>;
  /** 把汇报送到来源；返回实际送到哪（空 = 没送出去，只在管理界面看得到） */
  /** refs：这次汇报的是哪几件（task:<id>），记进接收方会话时带上，她之后能 read_ref 查来龙去脉 */
  report(agentId: string, origin: string, text: string, refs?: string[]): Promise<string>;
}

const nowS = () => Date.now() / 1000;
export const sessionKeyOf = (t: { agent: string; id: string; worker?: string; work?: number }) => t.work ? `${t.worker}:work:${t.work}` : `${t.worker ?? t.agent}:task:${t.id}`;
const minutesOf = (ms: number) => { const d = new Date(ms); return d.getHours() * 60 + d.getMinutes(); };

/** 下一个静默时段开始的时刻（秒）；现在就在时段里 = 现在 */
export function nextWindowStart(window: string, t = nowS()): number {
  const m = window.match(WINDOW);
  if (!m) return t;
  if (inActiveHours(window, t * 1000)) return t;
  const d = new Date(t * 1000);
  d.setHours(+m[1], +m[2], 0, 0);
  if (d.getTime() / 1000 <= t) d.setDate(d.getDate() + 1);
  return d.getTime() / 1000;
}

export function checkSettings(s: Partial<TaskSettings>): TaskSettings {
  const out = { ...DEFAULT_TASK_SETTINGS, ...s };
  out.window = String(out.window ?? "").trim();
  if (!WINDOW.test(out.window)) throw new Error("静默时段格式：01:00-06:00");
  out.report_at = String(out.report_at ?? "").trim();
  if (out.report_at && !HM.test(out.report_at)) throw new Error("汇报时间格式：08:00（留空 = 做完就报）");
  out.max_minutes = Math.max(5, Math.min(600, Math.trunc(Number(out.max_minutes) || 60)));
  out.auto = out.auto !== false;
  return out;
}

// External queued work shares one rolling window across owners and entry points.
// Keep actual starts separately: deleting or retrying a task cannot refund a start.
const WINDOW_SECS = 5 * 3600;
const MAX_EXTERNAL = 3;
export class TaskQueue {
  db: DatabaseSync;
  private timer: NodeJS.Timeout | null = null;
  private ctl = new Map<string, AbortController>();
  private running: Promise<void> | null = null;

  constructor(file: string, private agents: AgentRegistry, private host: TaskHost) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS worker_starts (worker TEXT NOT NULL, started REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_settings (id INTEGER PRIMARY KEY CHECK (id = 1), data TEXT NOT NULL);
    `);
    // 上次退出时还在做的：服务端重启打断了，重新排队（做过两次还没做完就算失败，别每晚都卡在同一件上）
    for (const t of this.list()) {
      if (t.status !== "running") continue;
      if (t.attempts >= 2) this.save({ ...t, status: "failed", finished: nowS(), error: "执行中被打断了两次（服务端重启），不再自动重试" });
      else this.save({ ...t, status: "queued", started: null, error: "上次执行时服务端重启了，重新排队" });
    }
  }

  // ── 设置 ──

  settings(): TaskSettings {
    const r = this.db.prepare("SELECT data FROM task_settings WHERE id = 1").get() as any;
    try { return r ? checkSettings(JSON.parse(r.data)) : { ...DEFAULT_TASK_SETTINGS }; } catch { return { ...DEFAULT_TASK_SETTINGS }; }
  }
  setSettings(patch: Partial<TaskSettings>): TaskSettings {
    const s = checkSettings({ ...this.settings(), ...patch });
    this.db.prepare("INSERT OR REPLACE INTO task_settings(id, data) VALUES (1, ?)").run(JSON.stringify(s));
    return s;
  }

  // ── 存取 ──

  list(agent?: string): Task[] {
    const all = (this.db.prepare("SELECT data FROM tasks").all() as any[]).map((r) => JSON.parse(r.data) as Task);
    const rank: Record<TaskStatus, number> = { running: 0, queued: 1, partial: 2, failed: 2, done: 3, cancelled: 4 };
    return all.filter((t) => !agent || t.agent === agent).sort((a, b) =>
      rank[a.status] - rank[b.status]
      || (a.status === "queued" ? (a.run_at ?? Infinity) - (b.run_at ?? Infinity) || a.created - b.created : (b.finished ?? b.updated) - (a.finished ?? a.updated)));
  }
  get(id: string): Task | undefined {
    const r = this.db.prepare("SELECT data FROM tasks WHERE id = ?").get(id) as any;
    return r ? JSON.parse(r.data) : undefined;
  }
  private save(t: Task) { this.db.prepare("INSERT OR REPLACE INTO tasks(id, data) VALUES (?, ?)").run(t.id, JSON.stringify(t)); }

  private starts(worker: string, since: number): number[] {
    return (this.db.prepare("SELECT started FROM worker_starts WHERE worker=? AND started>?").all(worker, since) as { started: number }[]).map(r => r.started);
  }

  private reserve(t: Task) {
    if (!t.worker) return;
    const now = nowS(), window = this.settings().window;
    const slot = (x: Task) => x.run_at === null ? nextWindowStart(window, now) : Math.max(now, x.run_at);
    const at = slot(t);
    if (!Number.isFinite(at) || !Number.isFinite(new Date(at * 1000).getTime())) throw Error("派发时间无效");
    const times = this.list().filter(x => x.id !== t.id && x.worker === t.worker && x.status === "queued").map(slot);
    times.push(...this.starts(t.worker, at - WINDOW_SECS), at);
    // Check windows containing the proposed time, including later reservations.
    const close = times.filter(v => Math.abs(v - at) < WINDOW_SECS).sort((a,b) => a-b);
    if (close.some((v,i) => close[i + MAX_EXTERNAL] - v < WINDOW_SECS))
      throw Error(t.worker + " 每 5 小时最多派发 3 条外部待办，请改时间或撤销排队中的任务");
  }

  add(input: { agent: string; title: string; detail: string; run_at?: number | null; origin?: string; trusted?: boolean; source?: Task["source"]; worker?: string }): Task {
    const own = this.agents.get(input.agent);
    if (!own) throw new Error(`没有 agent ${input.agent}`);
    if (own.external) throw new Error("待办要记在自己的 agent 名下，由它汇报；交给外部 agent 做的填在 worker 里");
    if (input.worker) {
      const x = this.agents.get(input.worker)?.external;
      if (!x) throw new Error(`没有外部 agent ${input.worker}`);
      if (x.terminal) throw new Error(`${input.worker} 是用终端方式接的，不能自动派活`);
    }
    const title = String(input.title ?? "").trim().slice(0, 80);
    const detail = String(input.detail ?? "").trim();
    if (!title) throw new Error("标题不能为空");
    if (!detail) throw new Error("要写清楚具体做什么（detail）");
    const t = nowS();
    const task: Task = {
      id: crypto.randomUUID().slice(0, 8), agent: input.agent, title, detail: detail.slice(0, 20000),
      status: "queued", run_at: input.run_at ?? null, origin: String(input.origin ?? ""), trusted: input.trusted !== false,
      source: input.source ?? (input.worker ? "admin" : "agent"),
      created: t, updated: t, started: null, finished: null, result: "", error: "",
      tokens_in: 0, tokens_out: 0, cost: 0, attempts: 0, reported: false, delivered: "", ...(input.worker ? { worker: input.worker } : {}),
    };
    this.reserve(task);
    this.save(task);
    return task;
  }

  /** 改内容 / 开始时间：只能改还没开始的 */
  update(id: string, patch: { title?: string; detail?: string; run_at?: number | null }): Task {
    const t = this.need(id);
    if (t.status !== "queued") throw new Error("只能改还在排队的待办");
    const next = { ...t, updated: nowS() };
    if (patch.title !== undefined) { next.title = String(patch.title).trim().slice(0, 80); if (!next.title) throw new Error("标题不能为空"); }
    if (patch.detail !== undefined) { next.detail = String(patch.detail).trim().slice(0, 20000); if (!next.detail) throw new Error("内容不能为空"); }
    if (patch.run_at !== undefined) next.run_at = patch.run_at === null ? null : Number(patch.run_at);
    if (patch.run_at !== undefined) this.reserve(next);
    this.save(next);
    return next;
  }

  /** 撤销：排队的直接撤；正在做的中止 */
  cancel(id: string): Task {
    const t = this.need(id);
    if (t.status === "queued") { const n = { ...t, status: "cancelled" as const, updated: nowS(), reported: true }; this.save(n); return n; }
    if (t.status === "running") { this.ctl.get(id)?.abort(); const n = { ...t, status: "cancelled" as const, updated: nowS(), finished: nowS(), reported: true }; this.save(n); return n; }
    throw new Error("这件已经结束了");
  }

  /**
   * 重新排队（等下一个静默时段）。resume = 接着原会话继续做（没做完的默认这样）；否则清空会话从头开始
   */
  requeue(id: string, opts: { resume?: boolean } = {}): Task {
    const t = this.need(id);
    if (t.status === "queued" || t.status === "running") throw new Error("还在排队或正在做");
    if (this.ctl.has(id)) throw new Error("刚撤销，那一轮还没停下来，过几秒再试");
    const resume = opts.resume ?? t.status === "partial";
    // 重新开始：外部任务开一个新的副本（旧的留着，主人自己决定丢不丢）

    const n: Task = { ...t, status: "queued", run_at: null, started: null, finished: null, result: resume ? t.result : "", error: "", attempts: 0, reported: false, delivered: "", resume, work: resume ? t.work : undefined, feedback: resume ? t.feedback : undefined, updated: nowS() };
    this.reserve(n);
    if (!resume && !t.work) this.host.reset?.(t.worker ?? t.agent, sessionKeyOf(t));
    this.save(n);
    return n;
  }

  /** 主人看过结果有意见：接着原来的会话改，马上做（不等静默时段） */
  revise(id: string, text: string): Task {
    const t = this.need(id), feedback = String(text ?? "").trim();
    if (!feedback) throw new Error("要写清楚哪里要改");
    if (feedback.length > 100_000) throw new Error("意见太长了，分几次发");
    if (t.work) throw new Error("它在外部任务的副本里做的，去「看改动」里写意见");
    if (!t.started) throw new Error("还没做过，直接改待办的内容就行");
    this.save({ ...this.requeue(id, { resume: true }), feedback });
    return this.runNow(id);
  }

  remove(id: string) {
    const t = this.need(id);
    if (t.status === "running") throw new Error("正在做，先撤销");
    this.db.prepare("DELETE FROM tasks WHERE id = ?").run(id);
  }

  private need(id: string): Task {
    const t = this.get(id);
    if (!t) throw Object.assign(new Error("没有这个待办"), { status: 404 });
    return t;
  }

  // ── 执行 ──

  start(tickSecs = 30) {
    this.timer = setInterval(() => { this.tick().catch((e) => console.log(`[tasks] ⚠️  ${e.message}`)); }, tickSecs * 1000);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; for (const c of this.ctl.values()) c.abort(); }

  /** 正在做的那件（一次只做一件） */
  busy() { return this.running !== null; }

  /** 到点的开始做（不等它做完）、该汇报的汇报。返回开始做的那件 */
  async tick(t = nowS()): Promise<string | null> {
    await this.report(t);
    if (this.running) return null;
    const s = this.settings();
    const inWindow = inActiveHours(s.window, t * 1000);
    const due = this.list().filter((x) => x.status === "queued" && (x.run_at !== null ? x.run_at <= t : s.auto && inWindow));
    if (!due.length) return null;
    // 明确定了时间的先做，然后按排队先后
    due.sort((a, b) => (a.run_at ?? Infinity) - (b.run_at ?? Infinity) || a.created - b.created);
    const ready = due.find(x => !x.worker || this.starts(x.worker, t - WINDOW_SECS).length < MAX_EXTERNAL);
    if (!ready) return null;
    this.launch(ready.id);
    return ready.id;
  }

  /** 管理界面「立即执行」：不管时段，排在正在做的那件后面（一次只做一件） */
  runNow(id: string): Task {
    const t = this.need(id);
    if (t.status !== "queued") throw new Error("只能执行还在排队的待办");
    const n = { ...t, run_at: nowS() - 1, updated: nowS() };
    this.reserve(n);
    this.save(n);
    if (!this.running) this.launch(id);
    return this.get(id)!;
  }

  /** 等正在做的做完（测试用） */
  async idle() { while (this.running) await this.running; }

  private launch(id: string) {
    const p = this.execute(id).catch((e) => console.log(`[tasks] ⚠️  ${e.message}`)).finally(() => {
      if (this.running === p) this.running = null;
      // 一件做完马上看下一件，不用等下一个 tick
      setImmediate(() => { this.tick().catch(() => {}); });
    });
    this.running = p;
  }

  private async execute(id: string) {
    const t0 = this.get(id);
    if (!t0 || t0.status !== "queued") return;
    const who = t0.worker ?? t0.agent;
    if (!this.agents.get(who)) { this.save({ ...t0, status: "failed", error: `agent ${who} 不存在`, finished: nowS(), updated: nowS() }); return; }
    if (t0.worker) {
      const external = this.agents.get(who)?.external;
      if (!external || external.terminal || !t0.trusted || (t0.source === "agent" && !this.agents.canContact(t0.agent, who))) {
        this.save({ ...t0, status: "failed", error: "外部执行者不可用或派发权限已撤销", finished: nowS(), updated: nowS() });
        return;
      }
      this.db.prepare("DELETE FROM worker_starts WHERE started<=?").run(nowS() - WINDOW_SECS);
      this.db.prepare("INSERT INTO worker_starts VALUES (?,?)").run(who, nowS());
    }
    const s = this.settings();
    let t: Task = { ...t0, status: "running", started: nowS(), attempts: t0.attempts + 1, error: "", updated: nowS() };
    this.save(t);
    const ac = new AbortController();
    this.ctl.set(id, ac);
    console.log(`[tasks] 🌙 ${t.resume ? "接着做" : "开始做"}「${t.title}」（${who}）`);
    const deadline = Date.now() + s.max_minutes * 60_000;
    const usage = { input: 0, output: 0, cost: 0 };
    const lim = (() => { try { return t.worker ? undefined : this.host.limits?.(); } catch { return undefined; } })();
    // 真实的额度说给她听：不说的话她会自己猜「预算快用完了」，分析完就收工
    const budget = `（额度：这件待办最多做 ${s.max_minutes} 分钟${lim ? `；每一轮最多 ${lim.toolCalls} 次工具调用，用完了系统会自动给你续上（最多再续 ${MAX_GUARD_CONTINUES} 轮）` : ""}。`
      + "额度够用，不用省着，也别做到一半停下来汇报计划——想清楚了就直接动手：改文件、跑命令、出产物。快到上限系统会提醒你。）";
    try {
      if (t.worker && !t.work) { const work = await this.host.prepare?.(t); if (this.get(id)?.status === "cancelled") return; if (work) { t = { ...t, work }; this.save(t); } }
      const first = t.resume && t.feedback
        ? `[待办「${t.title}」做完后主人看过了] ${t.feedback}\n\n（之前的过程都在上面，在原来的结果上改，别从头重做。原来的要求：${t.detail}）\n${budget}\n\n${FINISH_RULE}`
        : t.resume
        ? `[继续待办「${t.title}」] 上次没做完，接着往下做（之前的过程都在上面）。${t.detail ? `\n原来的要求：${t.detail}` : ""}\n${budget}\n\n${FINISH_RULE}`
        : `[待办「${t.title}」] ${t.detail}\n\n`
          + "（这是主人之前交代、安排在现在执行的待办。主人多半不在旁边：能自己判断的就直接做完，别停下来等确认；"
          + "删除、付钱、对外发消息这类不可撤回的事不要做，需要主人拍板的写进汇报。"
          + "最后用几句话汇报做了什么、结果在哪、还有什么要主人处理——这段汇报会原样转给主人。）\n" + budget + "\n" + FINISH_RULE;
      let r: RunResult | null = null, verdict: Verdict = { v: "none", why: "", body: "" }, rounds = 0;
      let noThink = false;
      let guardContinues = 0, pushbacks = 0, nextPrompt = first;
      const t0ms = Date.now();
      for (; rounds <= MAX_ROUNDS + MAX_GUARD_CONTINUES + MAX_PUSHBACKS; rounds++) {
        const left = Math.floor((deadline - Date.now()) / 1000);
        if (rounds > 0 && left < 30) { console.log(`[tasks] ⏱️  「${t.title}」单件时长（${s.max_minutes} 分钟）用完了`); break; }
        let guarded = "";
        try {
          r = await this.host.run({
            agentId: who, sessionKey: sessionKeyOf(t), kind: "isolated", channel: "system", purpose: "task",
            trusted: t.trusted, origin: t.origin || undefined, signal: ac.signal, maxSecs: Math.max(30, left),
            toolAllow: (n) => !n.startsWith("task_"),
            text: nextPrompt, noThink,
          });
          usage.input += r.usage.input; usage.output += r.usage.output; usage.cost += r.usage.cost;
          guarded = r.guard ?? "";
          noThink ||= !!r.reasoningLimited; // 只影响这件待办的自动续轮，手动重开恢复模型配置
        } catch (e: any) {
          // 叫停了还不停、被强制中止：也是额度用完，不是真出错
          if (!String(e?.message ?? "").startsWith(GUARD_STOP)) throw e;
          guarded = String(e.message).slice(GUARD_STOP.length);
          r = { text: "", meta: {}, toolCalls: [], usage: { input: 0, output: 0, cost: 0 }, guard: guarded };
        }
        if (this.get(id)?.status === "cancelled") return;
        verdict = verdictOf(r.text);
        // 这一轮的额度用完了还没做完：换一轮新的额度接着做（有上限）
        // 监工判定在兜圈子叫停的（WATCHDOG_TAG）不续额度：换一轮新额度只会接着兜
        if (guarded && !guarded.startsWith(WATCHDOG_TAG) && verdict.v !== "done" && verdict.v !== "blocked" && guardContinues < MAX_GUARD_CONTINUES) {
          guardContinues++;
          console.log(`[tasks] 🔋 「${t.title}」第 ${rounds + 1} 轮额度用完（${guarded}），换一轮新的额度接着做（${guardContinues}/${MAX_GUARD_CONTINUES}）`);
          nextPrompt = GUARD_CONTINUE_PROMPT + FINISH_RULE;
          continue;
        }
        // 她自己收工、理由是「时间 / 额度不够」「下一轮再动手」，可额度和时间都还剩很多：顶回去，把真实的数字告诉她，让她接着动手
        const leftNow = Math.floor((deadline - Date.now()) / 1000);
        const deferred = !guarded && r.stopReason !== "length" && pushbacks < MAX_PUSHBACKS && leftNow >= Math.max(PUSH_MIN_LEFT, s.max_minutes * 15)
          && ((verdict.v === "partial" && DEFER_RE.test(r.text)) || (verdict.v === "blocked" && ASK_GO_RE.test(verdict.why)));
        if (deferred) {
          pushbacks++;
          const used = Math.round((Date.now() - t0ms) / 60_000);
          console.log(`[tasks] 👉 「${t.title}」第 ${rounds + 1} 轮她说「${verdict.why.slice(0, 40)}」就收工了，额度和时间都还多（这轮 ${r.toolCalls.length} 次工具调用，还剩 ${Math.round(leftNow / 60)} 分钟），顶回去接着做（${pushbacks}/${MAX_PUSHBACKS}）`);
          health.record({ kind: "task_push", ok: true, agent: t.agent, session: sessionKeyOf(t), detail: { why: verdict.why.slice(0, 80), calls: r.toolCalls.length, leftMin: Math.round(leftNow / 60) } });
          nextPrompt = `[继续待办] 你写了「${verdict.v === "partial" ? "没做完" : "需要主人"}：${verdict.why.slice(0, 60)}」，但额度和时间都还很多：`
            + `这一轮只调了 ${r.toolCalls.length} 次工具${lim ? `（每轮上限 ${lim.toolCalls} 次，用完还会自动续）` : ""}，这件待办已经做了 ${used} 分钟、还剩 ${Math.round(leftNow / 60)} 分钟——不是额度用完了，也不用等下一轮、不用问主人要不要接着做。\n`
            + "方案上面已经有了，别再分析、别再写计划：现在就动手做下一步（改文件、跑命令、产出文件），一步步做到出结果；真卡住了（报错修不好、缺东西）再写清楚卡在哪个错误上。\n" + FINISH_RULE;
          continue;
        }
        // 写了状态行、又不是被截断的，就是她的结论；否则催她接着做（这种催最多 MAX_ROUNDS 次）
        if (verdict.v !== "none" && r.stopReason !== "length") break;
        if (rounds - guardContinues - pushbacks >= MAX_ROUNDS) break;
        console.log(`[tasks] ↻ 「${t.title}」第 ${rounds + 1} 轮没给结论${r.stopReason === "length" ? "（输出被截断）" : ""}，催她接着做`);
        nextPrompt = CONTINUE_PROMPT;
      }
      const tail = t.worker ? await this.tail(t) : "";
      const body = [verdict.body || r?.text.trim() || "（没有输出）", tail].filter(Boolean).join("\n\n");
      const done = verdict.v === "done";
      const why = verdict.v === "partial" ? `没做完：${verdict.why || "没说原因"}`
        : verdict.v === "blocked" ? `需要你决定：${verdict.why || "见汇报"}`
        : verdict.v === "none" ? `催了 ${rounds} 轮也没给出「完成」的结论，可能没做完` : "";
      if (!done && guardContinues >= MAX_GUARD_CONTINUES) console.log(`[tasks] 🔋 「${t.title}」续了 ${guardContinues} 轮额度还没做完，先停下（这件事可能太大，拆小一点或明晚接着做）`);
      this.save({ ...this.get(id)!, status: done ? "done" : "partial", result: body, error: why, resume: false, feedback: undefined, finished: nowS(), updated: nowS(),
        tokens_in: usage.input, tokens_out: usage.output, cost: usage.cost });
      console.log(done ? `[tasks] ✅ 「${t.title}」做完了` : `[tasks] ⏸️  「${t.title}」${why}`);
    } catch (e: any) {
      if (this.get(id)?.status === "cancelled") return;
      const msg = String(e?.message || e);
      // 外部 agent 到点被叫停：已经做的都在它的副本 / 会话里，算没做完，可以接着做
      const half = (!!t.worker && /超时/.test(msg)) || msg.startsWith("纯思考超限");
      this.save({ ...this.get(id)!, status: half ? "partial" : "failed", ...(half && t.worker ? { result: await this.tail(t) } : {}), error: msg, finished: nowS(), updated: nowS() });
      console.log(`[tasks] ⚠️  「${t.title}」失败: ${msg}`);
    } finally {
      this.ctl.delete(id);
    }
  }

  private async tail(t: Task): Promise<string> {
    try { return (await this.host.summary?.(t)) ?? ""; } catch (e: any) { return `（改动没统计出来：${e.message}）`; }
  }

  // ── 汇报 ──

  /** 现在能不能汇报：不在静默时段，且过了汇报时间（没设汇报时间 = 随时） */
  canReport(t = nowS()): boolean {
    const s = this.settings();
    if (inActiveHours(s.window, t * 1000)) return false;
    const m = s.report_at.match(HM);
    return !m || minutesOf(t * 1000) >= +m[1] * 60 + +m[2];
  }

  private reporting = false;
  async report(t = nowS()): Promise<number> {
    if (this.reporting || !this.canReport(t)) return 0;
    const pending = this.list().filter((x) => (x.status === "done" || x.status === "partial" || x.status === "failed") && !x.reported)
      .sort((a, b) => (a.finished ?? 0) - (b.finished ?? 0) || a.created - b.created);     // 按做完的先后讲
    if (!pending.length) return 0;
    this.reporting = true;
    try {
      const groups = new Map<string, Task[]>();
      for (const x of pending) {
        const k = `${x.agent}\n${x.origin}`;
        groups.set(k, [...(groups.get(k) ?? []), x]);
      }
      for (const [k, list] of groups) {
        const [agentId, origin] = k.split("\n");
        const line = (x: Task) => x.status === "done" ? `「${x.title}」做完了：${x.result}`
          : x.status === "partial" ? `「${x.title}」${x.error}。目前的进展：${x.result}` : `「${x.title}」没做成：${x.error}`;
        const text = list.length === 1 ? line(list[0]) : `之前记下的 ${list.length} 件待办：\n${list.map((x, i) => `${i + 1}. ${line(x)}`).join("\n")}`;
        let delivered = "";
        try { delivered = await this.host.report(agentId, origin, text, list.map((x) => `task:${x.id}`)); }
        catch (e: any) { console.log(`[tasks] ⚠️  汇报失败: ${e.message}`); }
        // 送没送出去都算报过了：送不出去的在管理界面看，别每分钟重试刷屏
        for (const x of list) { const cur = this.get(x.id); if (cur) this.save({ ...cur, reported: true, delivered }); }
      }
      return pending.length;
    } finally { this.reporting = false; }
  }
}
