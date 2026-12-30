// 多 agent 通信（§6.6）：sessions_list / sessions_history / sessions_send / sessions_spawn。
//
// 权限：agent.json 的 a2a.allow（可以找谁）+ 全局 a2a.enabled。
// 防失控：
//   - 跳数：每跨一次 agent +1，超过 max_hops 拒绝
//   - 同一对 agent 每分钟调用数上限
//   - 死锁：对方的 main 会话已经在调用链上（A 等 B、B 又要等 A）→ 拒绝并提示直接回复
//   - 子 agent 不能再 spawn，也不能 send（同 OpenClaw 的 team 预设）
// 所有调用记进 system.sqlite 的 a2a_log，管理界面可追踪。
import { externalWhen } from "./tools/tasks.ts";
import type { TaskQueue } from "./tasks.ts";
import type { Works } from "./external/works.ts";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Type } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Runtime } from "./runtime.ts";
import { messageText } from "./runtime.ts";
import type { AgentRegistry, AgentInfo } from "./registry.ts";
import { outsideScope, type RunScope } from "./scope.ts";
import { SILENT_RE } from "./scheduler.ts";
import { ok, fail } from "./tools/device.ts";
import { health } from "./health.ts";

export interface A2AConfig { enabled: boolean; maxHops: number; perPairPerMin: number }

/** 子任务结果回到发起方之后，发起方的回复怎么送到主人那里（设备会话 → 推送语音） */
export type Announce = (scope: RunScope, text: string) => Promise<void>;

const SEND_TIMEOUT = 90;
const SPAWN_TIMEOUT = 300;
/** 一个子任务最多跑多久（总时长；思考一直在出字也算进来） */
const SPAWN_MAX_SECS = 600;
/** 同一个 agent 同时在后台跑的子任务上限：再多就让她等前面的做完（2026-10-31：一口气派了好几个，一起撞上服务商限流 429） */
export const MAX_RUNNING_SUBS = 3;
/**
 * agent 间传话的会话（LRN 2026-10-30）：一次交互一个会话 `<接收方>:a2a:<发起方>:<trace>`，不进接收方的 main。
 * 「一次交互」= 同一串调用（`scope.trace`：主人一句话 / 一次 heartbeat 引出的所有传话），这期间来回几次都在同一个会话里接着说；
 * 下一次发起是新的 trace，就开新会话，旧的不会越积越乱。
 * 进 main 的毛病：主人和她的聊天里混进别的 agent 的话；每次都背着整段主对话（贵）；占着 main 的会话锁，主人这时候找她要排队、两边容易互等。
 * 主人那边说过什么靠近况带上。
 */
export const a2aKey = (to: string, from: string, trace?: string) => `${to}:a2a:${from}:${trace || crypto.randomUUID().slice(0, 8)}`;

export class A2A {
  db: DatabaseSync;
  private calls = new Map<string, number[]>();
  announce: Announce = async () => {};

  constructor(file: string, private rt: Runtime, private agents: AgentRegistry, public cfg: A2AConfig) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS a2a_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, kind TEXT NOT NULL,
        from_agent TEXT NOT NULL, from_session TEXT NOT NULL, to_agent TEXT NOT NULL, to_session TEXT NOT NULL,
        message TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, hop INTEGER NOT NULL, ms INTEGER NOT NULL DEFAULT 0);
    `);
    // trace：同一串调用（一轮对话引出的）；parent：引起发起方这一轮的那次调用。老记录没有，各自算一串
    for (const col of ["trace TEXT", "parent INTEGER"]) { try { this.db.exec(`ALTER TABLE a2a_log ADD COLUMN ${col}`); } catch { /* 已有 */ } }
    this.db.exec("CREATE INDEX IF NOT EXISTS a2a_log_trace ON a2a_log(trace)");
  }

  log(limit = 100) { return this.db.prepare("SELECT * FROM a2a_log ORDER BY id DESC LIMIT ?").all(limit); }

  /** 按会话（一串调用）汇总，新的在前 */
  conversations(limit = 200) {
    return (this.db.prepare(`SELECT COALESCE(trace, 'id' || id) AS trace, MIN(ts) AS ts, MAX(ts + ms / 1000.0) AS last, COUNT(*) AS calls,
        SUM(status = 'running') AS running, SUM(status IN ('error', 'rejected')) AS failed, MAX(hop) AS hops,
        GROUP_CONCAT(DISTINCT from_agent) AS froms, GROUP_CONCAT(DISTINCT to_agent) AS tos, MIN(id) AS first
      FROM a2a_log GROUP BY COALESCE(trace, 'id' || id) ORDER BY MAX(id) DESC LIMIT ?`).all(limit) as any[]).map((r) => {
      const first = this.db.prepare("SELECT from_agent, from_session, message, kind FROM a2a_log WHERE id = ?").get(r.first) as any;
      return { ...r, root: first, agents: [...new Set([first.from_agent, ...String(r.froms).split(","), ...String(r.tos).split(",")])] };
    });
  }

  /** 一串调用的全部记录，按发生顺序 */
  conversation(trace: string) {
    return trace.startsWith("id") && /^id\d+$/.test(trace)
      ? this.db.prepare("SELECT * FROM a2a_log WHERE id = ?").all(Number(trace.slice(2)))
      : this.db.prepare("SELECT * FROM a2a_log WHERE trace = ? ORDER BY id").all(trace);
  }

  private record(e: { kind: string; from: RunScope; to: string; toSession: string; message: string; status: string; reply?: string; ms?: number }) {
    const r = this.db.prepare(`INSERT INTO a2a_log(ts, kind, from_agent, from_session, to_agent, to_session, message, reply, status, hop, ms, trace, parent)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(Date.now() / 1000, e.kind, e.from.agentId, e.from.sessionKey, e.to, e.toSession,
      e.message.slice(0, 4000), (e.reply ?? "").slice(0, 4000), e.status, e.from.hop + (e.to !== e.from.agentId ? 1 : 0), e.ms ?? 0,
      e.from.trace ?? null, e.from.a2aCall ?? null);
    return Number(r.lastInsertRowid);
  }
  private finish(id: number, status: string, reply: string, ms: number) {
    this.db.prepare("UPDATE a2a_log SET status = ?, reply = ?, ms = ? WHERE id = ?").run(status, reply.slice(0, 4000), ms, id);
  }

  /** 发起前的统一检查。返回错误文本，null = 放行 */
  check(scope: RunScope, to: string, opts: { allowSelf?: boolean } = {}): string | null {
    if (!this.cfg.enabled) return "agent 间通信已关闭";
    if (!this.agents.get(to)) return `没有 agent ${to}`;
    if (to === scope.agentId) { if (!opts.allowSelf) return "不能给自己发消息"; }
    else if (!this.agents.canContact(scope.agentId, to)) return `你没有联系 ${to} 的权限（主人可在管理界面打开）`;
    const hop = scope.hop + (to !== scope.agentId ? 1 : 0);
    if (hop > this.cfg.maxHops) return `转了太多手（${hop} 跳 > ${this.cfg.maxHops}），停下来直接回答`;
    if (to !== scope.agentId) {
      const pair = `${scope.agentId}>${to}`;
      const t = Date.now();
      const recent = (this.calls.get(pair) ?? []).filter((x) => t - x < 60_000);
      if (recent.length >= this.cfg.perPairPerMin) return `找 ${to} 太频繁了（每分钟最多 ${this.cfg.perPairPerMin} 次），稍后再试`;
      recent.push(t);
      this.calls.set(pair, recent);
    }
    return null;
  }

  /** 每个 agent 正在跑的子任务数 */
  private subsRunning = new Map<string, number>();
  /** 正在跑的后台子任务：子任务会话 → 谁派的、做什么（插话、每轮备注用） */
  subs = new Map<string, { owner: string; ownerSession: string; to: string; task: string; started: number }>();

  /** 每轮系统备注：这个 agent 派出去、还在跑的子任务（她插话时要用会话名） */
  note(agentId: string): string {
    const t = Date.now();
    return [...this.subs.entries()].filter(([, s]) => s.owner === agentId)
      .map(([k, s]) => `- 子任务 ${k}（${s.to === agentId ? "你的分身" : s.to}，已跑 ${Math.round((t - s.started) / 60000)} 分钟）：${s.task.slice(0, 80)}`).join("\n");
  }

  tools() {
    return (scope: RunScope, agent: AgentInfo): AgentTool<any>[] => {
      if (!this.cfg.enabled) return [];
      const peers = () => this.agents.list().filter((p) => this.agents.canContact(agent.id, p.id));
      const visible = (id: string) => id === agent.id || this.agents.canContact(agent.id, id);
      const tools: AgentTool<any>[] = [
        {
          name: "sessions_list", label: "会话列表",
          description: "列出你可以联系的其他 agent，以及你和它们最近的会话。",
          parameters: Type.Object({}),
          execute: async () => {
            const out = [agent, ...peers()].map((a) => ({
              agent: a.id, name: a.name, self: a.id === agent.id,
              sessions: this.rt.store(a.id).listSessions(10).map((s) => ({ key: s.key, kind: s.kind, channel: s.channel, messages: s.messages, updated: new Date(s.updated * 1000).toLocaleString("zh-CN", { hour12: false }) })),
            }));
            return ok(JSON.stringify(out));
          },
        },
        {
          name: "sessions_history", label: "会话记录",
          description: "读取你自己或你有权限联系的 agent 的某个会话最近 n 条消息（默认对方的 main 会话）。",
          parameters: Type.Object({ agent: Type.String(), session: Type.Optional(Type.String()), n: Type.Optional(Type.Number({ minimum: 1, maximum: 50 })) }),
          execute: async (_id, p: any) => {
            if (!visible(p.agent)) return fail(`没有权限查看 ${p.agent} 的会话`);
            const key = p.session || `${p.agent}:main`;
            if (!key.startsWith(`${p.agent}:`)) return fail("会话不属于这个 agent");
            const rows = this.rt.store(p.agent).transcript(key, p.n ?? 10);
            return ok(rows.map((r) => `${r.role}: ${messageText(r.msg).slice(0, 500)}`).join("\n") || "（空）");
          },
        },
      ];
      if (scope.kind === "sub") return tools;     // 子 agent 只能看，不能再派活、不能传话
      tools.push({
        name: "sessions_steer", label: "给子任务补充",
        description: "给你派出去、还在后台跑的子任务补充要求或纠正方向（主人追加了要求、你发现交代错了）。它下一步就能看到，不用等它做完再重派。session 是 sessions_spawn 返回的子任务会话名。",
        parameters: Type.Object({ session: Type.String(), message: Type.String() }),
        execute: async (_id, p: any) => {
          const sub = this.subs.get(String(p.session));
          if (!sub || sub.owner !== agent.id) return fail(`没有正在跑的子任务 ${p.session}（可能已经做完了，结果会交回给你）`);
          if (this.agents.get(sub.to)?.external) return fail("外部 agent 干到一半插不进话。等它这次的结果交回来，再用 external_task 带上 session 补充");
          const okd = this.rt.steer(sub.to, String(p.session), `[来自发起方 ${agent.name} 的补充] ${p.message}`);
          if (!okd) return fail(`子任务 ${p.session} 正在收尾，插不进去了。等它的结果交回来再说`);
          console.log(`[a2a] 🧵 ${agent.id} 给子任务 ${p.session} 补充：${String(p.message).slice(0, 60)}`);
          return ok(`已转给子任务 ${p.session}，它下一步就会看到`);
        },
      });
      tools.push(
        {
          name: "sessions_send", label: "给其他 agent 发消息",
          description: "给另一个 agent 发消息（它在专门的对话里收，不打扰它和主人的对话；这一次交互里来回几次它都记得，下次再找它就是新对话，需要以前的前情就写进 message）。wait=true（默认）时等它回复并把回复交给你。",
          parameters: Type.Object({ agent: Type.String(), message: Type.String(), wait: Type.Optional(Type.Boolean()) }),
          execute: async (_id, p: any) => {
            const err = this.check(scope, p.agent);
            if (err) { this.record({ kind: "send", from: scope, to: p.agent, toSession: "", message: p.message, status: "rejected", reply: err }); return fail(err); }
            if (this.agents.get(p.agent)?.external) return fail(`${p.agent} 是外部编程 agent，用 external_task 派给它`);
            const toKey = a2aKey(p.agent, agent.id, scope.trace);
            if (scope.chain.some((c) => c.startsWith(`${p.agent}|`))) return fail(`${p.agent} 正在等你的回复（是它在问你），直接在回复里回答它即可`);
            const logId = this.record({ kind: "send", from: scope, to: p.agent, toSession: toKey, message: p.message, status: "running" });
            const text = `[来自 ${agent.name}（agent ${agent.id}）的消息] ${p.message}`;
            const t0 = Date.now();
            const link = { trace: scope.trace, a2aCall: logId };
            const go = () => this.rt.run({ agentId: p.agent, sessionKey: toKey, kind: "isolated", channel: "a2a", text, purpose: "a2a", timeoutSecs: SEND_TIMEOUT, signal: scope.cancel, ...link });
            if (p.wait === false) {
              const lineage = { hop: scope.hop + 1, chain: scope.chain, trusted: scope.trusted };
              outsideScope(() => {
                this.rt.run({ agentId: p.agent, sessionKey: toKey, kind: "isolated", channel: "a2a", text, purpose: "a2a", lineage, signal: scope.cancel, ...link })
                  .then((r) => this.finish(logId, "ok", r.text, Date.now() - t0))
                  .catch((e) => this.finish(logId, "error", String(e.message), Date.now() - t0));
              });
              return ok(`已发给 ${p.agent}，不等回复`);
            }
            try {
              const r = await go();
              this.finish(logId, "ok", r.text, Date.now() - t0);
              return ok(`${p.agent} 回复：${r.text}`);
            } catch (e: any) {
              this.finish(logId, "error", String(e.message), Date.now() - t0);
              return fail(`${p.agent} 没能回复：${e.message}`);
            }
          },
        },
        {
          name: "sessions_spawn", label: "派出子任务",
          description: "起一个子 agent 在后台独立完成一项任务（全新上下文，不带你的记忆）。agent 省略 = 派给你自己的分身。"
            + "wait=false（默认）时立即返回，完成后结果会自动交回给你；wait=true 时等它做完。",
          parameters: Type.Object({ task: Type.String(), agent: Type.Optional(Type.String()), wait: Type.Optional(Type.Boolean()) }),
          execute: async (_id, p: any) => {
            if (p.agent && this.agents.get(p.agent)?.external) return fail(`${p.agent} 是外部编程 agent，用 external_task 派给它`);
            return this.spawnSub(scope, agent, p);
          },
        },
      );
      // 外部编程 agent（Claude Code、Codex……）：主人给了权限的才有这个工具，陌生人的会话里没有
      const ext = scope.trusted ? peers().filter((p) => p.external && !p.external.terminal) : [];
      if (ext.length) tools.push({
        name: "external_task", label: "交给外部编程 agent",
        description: "把一件编程 / 项目里的活交给外部 agent 在后台做（它在自己的项目目录里读写文件、执行命令；需要批准的操作系统会直接问主人）。立即返回，做完结果自动交回给你。"
          + "指定时间请填 when（+20m、22:30、日期时间或今晚）。只排一名执行者，到点按待办规则派发，Git 项目使用独立副本，静默结束后按汇报设置送回。每个执行者任意 5 小时最多 3 条待办。"
          + "task 要写完整：它看不到你和主人的对话。接着上次的活往下做就把上次返回的会话名填进 session，它还记得前面的。"
          + (this.works ? "要改的东西多、主人想先看改动再决定、或者主目录正在用：isolate 填 true，它在项目的单独副本（git worktree）里做，做完由主人决定合并还是丢弃。想让几个各做一份来比：agent 填几个 id，用逗号隔开。" : "")
          + "\n可以交给："
          + ext.map((p) => `${p.id}（${p.name}，项目 ${p.external!.cwd}）`).join("；"),
        parameters: Type.Object({ agent: Type.String(), task: Type.String(), when: Type.Optional(Type.String({description:"省略立即派发；+20m、22:30、2026-10-24 08:00 或今晚"})), session: Type.Optional(Type.String({ description: "上次返回的会话名（接着做时填）" })),
          ...(this.works ? { isolate: Type.Optional(Type.Boolean({ description: "在单独的副本里做" })) } : {}) }),
        execute: async (_id, p: any) => {
          const ids = [...new Set(String(p.agent).split(/[,，、\s]+/).filter(Boolean))];
          const no = ids.find((id) => !ext.some((e) => e.id === id));
          if (no !== undefined || !ids.length) return fail(`没有外部 agent ${no ?? ""}，可以用的：${ext.map((e) => e.id).join("、")}`);
          if (p.run_at !== undefined) return fail("定时派发请用 when，例如 +20m 或 22:30");
          if (p.when !== undefined) {
            if (!this.tasks || scope.purpose === "task") return fail("当前上下文不能安排外部待办");
            if (ids.length !== 1 || p.session || p.isolate === false) return fail("定时派发仅支持单个执行者的新任务，不能指定 session 或关闭副本");
            try {
              const run_at = externalWhen(p.when);
              const err = this.check(scope, ids[0]);
              if (err) return fail(err);
              const origin = scope.channel === "webchat" ? "webchat:" + scope.sessionKey : scope.origin || (scope.deviceId ? "device:" + scope.deviceId : "webchat");
              const t = this.tasks.add({agent: agent.id, worker: ids[0], title: p.task, detail: p.task, run_at, origin, source: "agent", trusted: true});
              const s = this.tasks.settings();
              return ok(JSON.stringify({id:t.id,worker:t.worker,status:t.status,run_at,when:run_at === null ? (s.auto ? s.window : "静默自动执行已关闭，需手动启动") : new Date(run_at*1000).toLocaleString("zh-CN"),report_at:s.report_at}));
            } catch(e:any) {return fail(e.message)}
          }
          if (this.works && !p.session && (ids.length > 1 || p.isolate)) return this.spawnWork(scope, agent, ids, String(p.task));
          if (ids.length > 1) return fail("接着做一次只能找一个");
          p.agent = ids[0];
          const work = this.works && /^[^:]+:work:(\d+)$/.exec(String(p.session ?? ""));
          if (work) return this.spawnWork(scope, agent, ids, String(p.task), Number(work[1]));
          if (p.session) {
            if (!String(p.session).startsWith(`${p.agent}:sub:`) || !this.rt.store(p.agent).getSession(p.session)) return fail(`没有会话 ${p.session}，不填 session 就是新开一个`);
            if (this.rt.busy(p.agent, p.session)) return fail(`会话 ${p.session} 还在做上一件，等结果交回来再说`);
          }
          return this.spawnSub(scope, agent, { agent: p.agent, task: String(p.task), session: p.session || undefined });
        },
      });
      return tools;
    };
  }

  /** 外部任务：在单独的副本里做（可以几个各做一份）。work = 接着这一件做 */
  private async spawnWork(scope: RunScope, agent: AgentInfo, ids: string[], task: string, work?: number) {
    const works = this.works!;
    for (const id of ids) { const err = this.check(scope, id); if (err) return fail(err); }
    const running = this.subsRunning.get(agent.id) ?? 0;
    if (running >= MAX_RUNNING_SUBS) return fail(`你已经有 ${running} 个子任务在后台跑了（上限 ${MAX_RUNNING_SUBS} 个），等它们做完再派`);
    let w;
    try { w = work ? works.resume(work, ids[0], task) : await works.create({ task, agents: ids, origin: scope.origin, source: "agent" }); }
    catch (e: any) { return fail(e.message); }
    const t0 = Date.now(), id = w.id, key = `${ids[0]}:work:${id}`, title = w.title;
    const logs = ids.map((x) => this.record({ kind: "spawn", from: scope, to: x, toSession: `${x}:work:${id}`, message: task, status: "running" }));
    this.subsRunning.set(agent.id, running + 1);
    const stop = () => { for (const x of ids) works.stop(id, x); };
    if (scope.cancel?.aborted) stop(); else scope.cancel?.addEventListener("abort", stop, { once: true });
    const caller = { ...scope, meta: {} };
    outsideScope(() => {
      (async () => {
        let done;
        try { done = await works.wait(id); }
        finally { scope.cancel?.removeEventListener("abort", stop); this.subsRunning.set(agent.id, Math.max(0, (this.subsRunning.get(agent.id) ?? 1) - 1)); }
        ids.forEach((x, i) => { const r = done.runs.find((y) => y.agent === x)!; this.finish(logs[i], r.status === "done" ? "ok" : "error", r.status === "done" ? r.result : r.error, Date.now() - t0); });
        if (scope.cancel?.aborted) return;
        await this.deliverResult(caller, title, ids.map((x) => this.agents.get(x)?.name ?? x).join("、"), `${works.report(done)}\n合并还是丢弃由主人定，你不能替主人合并；几份的话说说各自的优缺点。`, logs[0], key);
      })().catch((e) => console.log(`[a2a] ⚠️  外部任务 #${id} 的结果没交回去: ${e.message}`));
    });
    return ok(`已经交出去了：外部任务 #${id}，${ids.map((x) => `${this.agents.get(x)!.name}（会话 ${x}:work:${id}）`).join("、")}，各在单独的副本里做，做完结果会交回给你。`
      + `${!work && w.dirty ? `注意：主目录里有 ${w.dirty} 个没提交的改动，副本里没有，告诉主人一声。` : ""}现在先告诉主人你安排了。`);
  }

  /** 派一个子任务出去（sessions_spawn / external_task 共用） */
  /** 外部任务（单独副本、合并）；没有就只能直接在项目目录里做 */
  works: Works | null = null;
  tasks: TaskQueue | null = null;

  private async spawnSub(scope: RunScope, agent: AgentInfo, p: { task: string; agent?: string; wait?: boolean; session?: string }) {
    const to = p.agent || agent.id;
    const ext = this.agents.get(to)?.external;
    const err = this.check(scope, to, { allowSelf: true });
    if (err) { this.record({ kind: "spawn", from: scope, to, toSession: "", message: p.task, status: "rejected", reply: err }); return fail(err); }
    const busy = this.subsRunning.get(agent.id) ?? 0;
    if (busy >= MAX_RUNNING_SUBS) {
      this.record({ kind: "spawn", from: scope, to, toSession: "", message: p.task, status: "rejected", reply: "子任务太多" });
      return fail(`你已经有 ${busy} 个子任务在后台跑了（上限 ${MAX_RUNNING_SUBS} 个）。等它们做完、结果交回来再派，或者这件自己做。`);
    }
    const subKey = p.session || `${to}:sub:${crypto.randomUUID().slice(0, 8)}`;
    const logId = this.record({ kind: "spawn", from: scope, to, toSession: subKey, message: p.task, status: "running" });
    const req = {
      agentId: to, sessionKey: subKey, kind: "sub" as const, channel: "a2a", purpose: "spawn", timeoutSecs: SPAWN_TIMEOUT, maxSecs: SPAWN_MAX_SECS,
      origin: scope.origin,         // 外部 agent 要批准时，问回主人说话的那个地方
      // 发起这一轮的被主人叫停了，子任务一起停（不管等不等它）
      signal: scope.cancel,
      text: ext ? p.task : `[子任务，来自 ${agent.name}] ${p.task}\n\n完成后直接给出结果（会原样交回给发起方），不要寒暄。`,
      toolAllow: (n: string) => n !== "sessions_spawn" && n !== "sessions_send",
      trace: scope.trace, a2aCall: logId,
    };
    const t0 = Date.now();
    this.subsRunning.set(agent.id, busy + 1);
    this.subs.set(subKey, { owner: agent.id, ownerSession: scope.sessionKey, to, task: String(p.task), started: t0 });
    const done = () => { this.subs.delete(subKey); this.subsRunning.set(agent.id, Math.max(0, (this.subsRunning.get(agent.id) ?? 1) - 1)); };
    console.log(`[a2a] 🧵 ${agent.id} 派出子任务 ${subKey}（${p.wait ? "等它做完" : "后台"}，现在共 ${busy + 1} 个在跑）：${String(p.task).slice(0, 60)}`);
    if (p.wait && !ext) {       // 外部 agent 一干就是几十分钟，不能占着发起方的会话干等
      try {
        const r = await this.rt.run(req);
        this.finish(logId, "ok", r.text, Date.now() - t0);
        return ok(`子任务完成：${r.text}`);
      } catch (e: any) { this.finish(logId, "error", String(e.message), Date.now() - t0); return fail(`子任务失败：${e.message}`); }
      finally { done(); }
    }
    const caller = { ...scope, meta: {} };
    const lineage = { hop: scope.hop + (to !== agent.id ? 1 : 0), chain: scope.chain, trusted: scope.trusted };
    outsideScope(() => {
      (async () => {
        let result: string;
        try { result = (await this.rt.run({ ...req, lineage })).text; this.finish(logId, "ok", result, Date.now() - t0); }
        catch (e: any) { result = `（失败：${e.message}）`; this.finish(logId, "error", String(e.message), Date.now() - t0); }
        finally { done(); }
        // 主人叫停了：别再拿「子任务失败」去惊动发起方（那又是一轮模型调用）
        if (scope.cancel?.aborted) {
          console.log(`[a2a] 🛑 ${subKey} 随发起方一起停了，不再交回结果`);
          health.record({ kind: "sub_cancelled", ok: true, agent: to, session: subKey, ms: Date.now() - t0 });
          return;
        }
        console.log(`[a2a] 🧵 ${subKey} 做完了（${((Date.now() - t0) / 1000).toFixed(0)}s），结果交回 ${caller.agentId}`);
        await this.deliverResult(caller, p.task, to, result, logId, subKey);
      })().catch((e) => console.log(`[a2a] ⚠️  子任务结果交回失败: ${e.message}`));
    });
    if (ext) return ok(`已经交给 ${this.agents.get(to)!.name}（会话 ${subKey}），做完结果会交回给你。它要执行命令、改文件时系统会直接去问主人批不批，你不用管。现在先告诉主人你安排了。`);
    return ok(`已派出子任务（${subKey}），完成后结果会交回给你。现在可以先告诉主人你已经安排了。`);
  }

  /** 后台子任务完成：把结果作为系统事件投回发起方会话，让它决定怎么告诉主人 */
  private async deliverResult(caller: RunScope, task: string, who: string, result: string, call: number, sub: string) {
    await this.wake(caller,
      `[系统事件] 你之前派出的子任务「${task.slice(0, 100)}」已由 ${who} 完成（a2a:${call}；它的过程见 session:${sub}）。结果：\n${result}\n\n需要告诉主人就直接说要说的话（会转达给主人）；不需要就只回 NO_REPLY。`,
      { purpose: "a2a", call });
  }

  /**
   * 后台的事做完了（子任务、后台命令）：把结果当一条新消息投回发起的那个会话跑一轮，她决定要不要告诉主人；
   * 要说的按消息来源转达（announce）。可信度、调用链照发起时的带上
   */
  async wake(caller: RunScope, text: string, o: { purpose?: string; call?: number } = {}) {
    // 从发起那一轮的上下文里跳出来：不然算嵌套调用，会话正忙时等锁有上限、等不到就丢，还会跟着早已结束的那一轮一起被取消
    const r = await outsideScope(() => this.rt.run({
      agentId: caller.agentId, sessionKey: caller.sessionKey, kind: caller.kind as any, channel: caller.channel,
      deviceId: caller.deviceId, spokenTo: caller.channel === "device" ? caller.deviceId : undefined, purpose: o.purpose ?? "event", origin: caller.origin,
      lineage: { hop: caller.hop, chain: [], trusted: caller.trusted },
      trace: caller.trace, a2aCall: o.call,       // 发起方收到结果这一轮还算这串调用里的一步
      text,
      keepIf: (t) => !SILENT_RE.test(t),
    }));
    if (r.text && !SILENT_RE.test(r.text)) await this.announce(caller, r.text);
  }
}
