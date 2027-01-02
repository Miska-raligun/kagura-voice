import { Continuity } from "./continuity.ts";
// 每个 agent 一个 agent.sqlite：会话、消息、用量（记忆索引表在 memory.ts 里建，同一个库）。
// 按 agent 分库就是隔离本身：这里没有任何跨 agent 的查询（§6.1）。
import { DatabaseSync } from "node:sqlite";
import type { Message } from "@earendil-works/pi-ai";

export interface SessionRow {
  key: string; kind: string; channel: string; created: number; updated: number;
  summary: string; messages: number;
}
export interface UsageRow { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; usd?: number }

export class AgentStore {
  db: DatabaseSync;
  readonly continuity:Continuity;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.continuity=new Continuity(this.db);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (
        key TEXT PRIMARY KEY, kind TEXT NOT NULL, channel TEXT NOT NULL,
        created REAL NOT NULL, updated REAL NOT NULL, summary TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, ts REAL NOT NULL,
        role TEXT NOT NULL, data TEXT NOT NULL, compacted INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session, compacted, id);
      CREATE TABLE IF NOT EXISTS usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, session TEXT NOT NULL, purpose TEXT NOT NULL,
        model TEXT NOT NULL, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL);
      CREATE INDEX IF NOT EXISTS usage_ts ON usage(ts);
      CREATE INDEX IF NOT EXISTS messages_ts ON messages(ts);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, ts REAL NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_session ON events(session, id);
    `);
    // owner：主人本人参与的会话（可信的那几种：设备、网页、主人私聊）。「近况」只从这些会话里摘，陌生人 / 群聊不混进来
    try { this.db.exec("ALTER TABLE sessions ADD COLUMN owner INTEGER NOT NULL DEFAULT 0"); } catch { /* 已有 */ }
    // ext：外部 agent 那边对应的会话（external/host.ts 存的 JSON）；清空上下文时一起清，下一句就是新会话
    // usd：外部 agent 自己报的费用，跟按单价算的 cost（人民币）不是一回事，不加在一起
    try { this.db.exec("ALTER TABLE usage ADD COLUMN usd REAL NOT NULL DEFAULT 0"); } catch { /* 已有 */ }
    try { this.db.exec("ALTER TABLE sessions ADD COLUMN ext TEXT NOT NULL DEFAULT ''"); } catch { /* 已有 */ }
  }

  /** 外部 agent 最近 n 天的用量；usd 是它自己报的（按 API 价折算） */
  externalUsage(days: number) {
    return this.db.prepare("SELECT COUNT(*) AS turns, COALESCE(SUM(input + cache_read + cache_write), 0) AS input, COALESCE(SUM(output), 0) AS output, COALESCE(SUM(usd), 0) AS usd FROM usage WHERE ts >= ?").get(Date.now() / 1000 - days * 86400) as { turns: number; input: number; output: number; usd: number };
  }

  getExt(key: string): string { return (this.db.prepare("SELECT ext FROM sessions WHERE key = ?").get(key) as any)?.ext ?? ""; }
  setExt(key: string, v: string) { this.db.prepare("UPDATE sessions SET ext = ? WHERE key = ?").run(v, key); }

  close() { try { this.db.close(); } catch { /* 已关 */ } }

  touchSession(key: string, kind: string, channel: string) {
    const t = Date.now() / 1000;
    this.db.prepare(`INSERT INTO sessions(key, kind, channel, created, updated) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET updated = excluded.updated`).run(key, kind, channel, t, t);
  }

  /** 这个会话里有主人本人参与（可信的一轮跑过） */
  markOwner(key: string) { this.db.prepare("UPDATE sessions SET owner = 1 WHERE key = ? AND owner = 0").run(key); }

  /** 是不是主人的会话（口径同 recentOwnerMessages：升级前的老会话没标过 owner，按渠道和主会话认） */
  isOwner(key: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sessions s WHERE s.key = ? AND (s.owner = 1 OR s.channel IN ('device', 'webchat') OR s.key LIKE '%:main')").get(key);
  }

  /**
   * 近况用：since 之后、主人参与的会话里（除了 exclude 这个会话）的用户 / 助手消息，新的在前。
   * 主会话、设备、网页聊天不管标没标 owner 都算（升级前的老会话没标过）；子任务会话不算。
   */
  recentOwnerMessages(since: number, exclude: string, limit = 300): { ts: number; role: string; data: string; channel: string; key: string }[] {
    return this.db.prepare(`SELECT m.ts, m.role, m.data, s.channel, s.key FROM messages m JOIN sessions s ON s.key = m.session
      WHERE m.ts > ? AND m.session != ? AND m.role IN ('user', 'assistant') AND s.key NOT LIKE '%:sub:%'
        AND (s.owner = 1 OR s.channel IN ('device', 'webchat') OR s.key LIKE '%:main')
      ORDER BY m.id DESC LIMIT ?`).all(since, exclude, limit) as any[];
  }

  getSession(key: string): SessionRow | undefined {
    const r = this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session = s.key) AS messages
      FROM sessions s WHERE key = ?`).get(key) as any;
    return r ?? undefined;
  }

  listSessions(limit = 100): SessionRow[] {
    return this.db.prepare(`SELECT s.*, (SELECT COUNT(*) FROM messages m WHERE m.session = s.key) AS messages
      FROM sessions s ORDER BY updated DESC LIMIT ?`).all(limit) as any[];
  }

  /** 当前上下文：未压缩的消息，按时间顺序 */
  history(key: string): { id: number; msg: Message }[] {
    return (this.db.prepare("SELECT id, data FROM messages WHERE session = ? AND compacted = 0 ORDER BY id").all(key) as any[])
      .map((r) => ({ id: r.id, msg: JSON.parse(r.data) }));
  }

  /** 完整记录（含已压缩的），给管理 UI 看 */
  transcript(key: string, limit = 200): { id: number; ts: number; role: string; compacted: number; msg: Message }[] {
    return (this.db.prepare("SELECT * FROM (SELECT * FROM messages WHERE session = ? ORDER BY id DESC LIMIT ?) ORDER BY id").all(key, limit) as any[])
      .map((r) => ({ id: r.id, ts: r.ts, role: r.role, compacted: r.compacted, msg: JSON.parse(r.data) }));
  }

  // ── 按编号读原文（read_ref 用，LRN 2026-11：链式召回）。压缩只是打标记，原文一直在库里 ──
  /** 一条消息（含已压缩的） */
  message(id: number): { id: number; session: string; ts: number; role: string; compacted: number; msg: Message } | undefined {
    const r = this.db.prepare("SELECT * FROM messages WHERE id = ?").get(id) as any;
    return r ? { id: r.id, session: r.session, ts: r.ts, role: r.role, compacted: r.compacted, msg: JSON.parse(r.data) } : undefined;
  }
  /** 同一会话里 id 在 [from, to] 之间的消息（含已压缩的），最多 limit 条 */
  range(session: string, from: number, to: number, limit = 40): { id: number; ts: number; role: string; msg: Message }[] {
    return (this.db.prepare("SELECT * FROM messages WHERE session = ? AND id BETWEEN ? AND ? ORDER BY id LIMIT ?").all(session, from, to, limit) as any[])
      .map((r) => ({ id: r.id, ts: r.ts, role: r.role, msg: JSON.parse(r.data) }));
  }
  /** 某条消息前后各 n 条（同一会话） */
  around(session: string, id: number, n: number) {
    const before = (this.db.prepare("SELECT id FROM messages WHERE session = ? AND id < ? ORDER BY id DESC LIMIT ?").all(session, id, n) as any[]).at(-1)?.id ?? id;
    const after = (this.db.prepare("SELECT id FROM messages WHERE session = ? AND id > ? ORDER BY id LIMIT ?").all(session, id, n) as any[]).at(-1)?.id ?? id;
    return this.range(session, before, after, 2 * n + 1);
  }
  /** 这个会话最后一条消息的编号（还没有消息是 0） */
  lastId(session: string): number {
    return (this.db.prepare("SELECT MAX(id) AS id FROM messages WHERE session = ?").get(session) as any)?.id ?? 0;
  }
  /**
   * 跨会话按关键词找（read_ref 的 all_sessions）：只在主人参与的会话里找（同近况：主会话、设备、网页、主人私聊），
   * 陌生人、群聊的对话不给翻。新的在前
   */
  searchOwner(words: string[], limit = 10): { id: number; session: string; ts: number; role: string; compacted: number; msg: Message }[] {
    if (!words.length) return [];
    const where = words.map(() => "instr(m.data, ?) > 0").join(" AND ");
    return (this.db.prepare(`SELECT m.* FROM messages m JOIN sessions s ON s.key = m.session
      WHERE (s.owner = 1 OR s.key LIKE '%:main' OR s.channel IN ('device', 'webchat')) AND m.role IN ('user', 'assistant') AND ${where}
      ORDER BY m.id DESC LIMIT ?`).all(...words, limit) as any[])
      .map((r) => ({ id: r.id, session: r.session, ts: r.ts, role: r.role, compacted: r.compacted, msg: JSON.parse(r.data) }));
  }
  /** 按工具调用编号找那条工具结果（原文，没截短的） */
  toolResult(session: string, callId: string): { id: number; msg: Message } | undefined {
    const rows = this.db.prepare("SELECT id, data FROM messages WHERE session = ? AND role = 'toolResult' AND instr(data, ?) > 0 ORDER BY id DESC LIMIT 5")
      .all(session, JSON.stringify(callId)) as any[];
    for (const r of rows) { const m = JSON.parse(r.data); if (m.toolCallId === callId) return { id: r.id, msg: m }; }
    return undefined;
  }
  /** 会话全部记录（含已压缩的）里按关键词找，新的在前 */
  search(session: string, words: string[], limit = 8): { id: number; ts: number; role: string; compacted: number; msg: Message }[] {
    if (!words.length) return [];
    const where = words.map(() => "instr(data, ?) > 0").join(" AND ");
    return (this.db.prepare(`SELECT * FROM messages WHERE session = ? AND role IN ('user', 'assistant', 'toolResult') AND ${where} ORDER BY id DESC LIMIT ?`)
      .all(session, ...words, limit) as any[]).map((r) => ({ id: r.id, ts: r.ts, role: r.role, compacted: r.compacted, msg: JSON.parse(r.data) }));
  }

  append(key: string, msgs: Message[]) {
    const ins = this.db.prepare("INSERT INTO messages(session, ts, role, data) VALUES (?, ?, ?, ?)");
    const t = Date.now() / 1000;
    this.db.exec("BEGIN");
    try {
      for (const m of msgs) ins.run(key, t, m.role, JSON.stringify(m));
      this.db.exec("COMMIT");
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
    this.db.prepare("UPDATE sessions SET updated = ? WHERE key = ?").run(t, key);
  }

  /** 压缩：id ≤ upto 的消息标记为已压缩，摘要替换 */
  compact(key: string, uptoId: number, summary: string) {
    this.db.prepare("UPDATE messages SET compacted = 1 WHERE session = ? AND id <= ?").run(key, uptoId);
    this.db.prepare("UPDATE sessions SET summary = ? WHERE key = ?").run(summary, key);
  }

  /** 重置会话：消息全部标记压缩、摘要清空（记录保留在库里可查） */
  /** 彻底删除一个会话（消息和摘要都删；用量记录保留，统计不受影响） */
  remove(key: string): boolean {
    this.continuity.clear(key);
    this.db.prepare("DELETE FROM messages WHERE session = ?").run(key);
    this.db.prepare("DELETE FROM events WHERE session = ?").run(key);
    return this.db.prepare("DELETE FROM sessions WHERE key = ?").run(key).changes > 0;
  }

  /** 会话标题：第一条用户消息的正文（去掉每轮自动附的 [时间…] 行），截 40 字 */
  title(key: string): string {
    const r = this.db.prepare("SELECT data FROM messages WHERE session = ? AND role = 'user' ORDER BY id LIMIT 1").get(key) as any;
    if (!r) return "";
    try {
      const m = JSON.parse(r.data);
      const parts = typeof m.content === "string" ? [m.content] : (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text);
      const t = parts.filter((x: string) => !/^\[时间 [^\]]*\]$/.test(x)).join(" ").replace(/\s+/g, " ").trim();
      return Array.from(t).slice(0, 40).join("");
    } catch { return ""; }
  }

  /** 只留最近 n 条（更早的标记为已压缩，记录还在库里）。heartbeat 会话用：记得刚说过什么就够了 */
  // 只在一轮的开头（用户消息）切（LRN 2026-10-30，症状「heartbeat 报 400」）：以前按条数硬切，常常切在「发出工具调用」和「工具结果」之间——
  // 调用被压掉、结果留下，下一轮服务商找不到这条结果对应的调用就拒绝整个请求。最近一轮本身就超过 n 条时整轮留着
  keepLast(key: string, n: number) {
    const rows = this.db.prepare("SELECT id, role FROM messages WHERE session = ? AND compacted = 0 ORDER BY id DESC").all(key) as any[];
    if (rows.length <= n) return;
    let i = n - 1;
    while (i >= 0 && rows[i].role !== "user") i--;                 // 往新的方向找：保留区从一条用户消息开始
    if (i < 0) { i = n - 1; while (i < rows.length && rows[i].role !== "user") i++; }   // 最近一轮就超过 n 条：整轮留着
    if (i >= rows.length - 1) return;                                // 前面没有可压的了
    this.db.prepare("UPDATE messages SET compacted = 1 WHERE session = ? AND compacted = 0 AND id < ?").run(key, rows[i].id);
  }

  reset(key: string) {
    this.continuity.clear(key);
    this.db.prepare("UPDATE messages SET compacted = 1 WHERE session = ?").run(key);
    this.db.prepare("UPDATE sessions SET summary = '', ext = '' WHERE key = ?").run(key);
  }

  /** 会话里的系统事件（压缩等，管理界面会话页按时间穿插显示）。只留每个会话最近 200 条 */
  addEvent(session: string, kind: string, data: unknown) {
    this.db.prepare("INSERT INTO events(session, ts, kind, data) VALUES (?, ?, ?, ?)").run(session, Date.now() / 1000, kind, JSON.stringify(data));
    this.db.prepare("DELETE FROM events WHERE session = ? AND id <= (SELECT id FROM events WHERE session = ? ORDER BY id DESC LIMIT 1 OFFSET 200)").run(session, session);
  }

  events(session: string, since = 0): { id: number; ts: number; kind: string; data: any }[] {
    return (this.db.prepare("SELECT * FROM events WHERE session = ? AND ts >= ? ORDER BY id").all(session, since) as any[])
      .map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, data: JSON.parse(r.data) }));
  }

  recordUsage(session: string, purpose: string, u: UsageRow) {
    this.db.prepare(`INSERT INTO usage(ts, session, purpose, model, input, output, cache_read, cache_write, cost, usd)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(Date.now() / 1000, session, purpose, u.model, u.input, u.output, u.cacheRead, u.cacheWrite, u.cost, u.usd ?? 0);
  }

  /** 按天汇总用量（本地时区） */
  usageByDay(days = 30) {
    const since = Date.now() / 1000 - days * 86400;
    return this.db.prepare(`SELECT date(ts, 'unixepoch', 'localtime') AS day, COUNT(*) AS calls,
        SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(cost) AS cost
      FROM usage WHERE ts >= ? GROUP BY day ORDER BY day`).all(since);
  }

  /**
   * 按场景汇总用量（主会话 / 设备 / IM / heartbeat / 定时任务 / 待办 / 压缩…）：看哪个场景的前缀缓存没命中。
   * input 是没命中缓存的输入，命中率 = cache_read /（input + cache_read + cache_write）
   */
  usageByScene(days = 30): SceneUsage[] {
    const since = Date.now() / 1000 - days * 86400;
    const rows = this.db.prepare(`SELECT purpose, session, COUNT(*) AS calls, SUM(input) AS input, SUM(output) AS output,
        SUM(cache_read) AS cache_read, SUM(cache_write) AS cache_write, SUM(cost) AS cost
      FROM usage WHERE ts >= ? GROUP BY purpose, session`).all(since) as any[];
    const by = new Map<string, SceneUsage>();
    for (const r of rows) {
      const scene = usageScene(String(r.purpose ?? ""), String(r.session ?? ""));
      const s = by.get(scene) ?? { scene, calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, cost: 0 };
      s.calls += r.calls; s.input += r.input ?? 0; s.output += r.output ?? 0; s.cache_read += r.cache_read ?? 0; s.cache_write += r.cache_write ?? 0; s.cost += r.cost ?? 0;
      by.set(scene, s);
    }
    return [...by.values()].sort((a, b) => (b.input + b.cache_read + b.cache_write) - (a.input + a.cache_read + a.cache_write));
  }
}

export interface SceneUsage { scene: string; calls: number; input: number; output: number; cache_read: number; cache_write: number; cost: number }

/** 一次模型调用算哪个场景：内部小任务按用途，其余按会话 key 认来源（同会话页的 sourceOf） */
export function usageScene(purpose: string, session: string): string {
  if (purpose === "compact") return "压缩摘要";
  if (purpose === "voice") return "朗读兜底";
  if (purpose === "flush") return "记忆冲刷";
  if (session.endsWith(":heartbeat") || purpose === "heartbeat") return "heartbeat";
  if (session.includes(":mcp:")) return "MCP 叫醒";
  if (session.includes(":cron:") || purpose === "cron") return "定时任务";
  if (session.includes(":work:")) return "外部任务";
  if (session.includes(":task:") || purpose === "task") return "待办";
  if (session.includes(":sub:") || purpose === "spawn") return "子任务";
  if (session.includes(":a2a:") || purpose === "a2a") return "agent 间";
  if (session.endsWith(":main")) return "主会话";
  const ch = session.split(":")[1] ?? "";
  if (ch === "device") return "设备";
  if (ch === "webchat") return "网页";
  if (ch === "feishu" || ch === "qq" || ch === "onebot") return "IM";
  return purpose || "其它";
}
