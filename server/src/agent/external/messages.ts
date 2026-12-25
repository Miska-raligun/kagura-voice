// ACP 的进度更新 → 会话里存的消息（和自己的 agent 同一种格式），会话页、实时页、导出都不用另写一套。
// 这些消息只给人看：外部 agent 自己管上下文，历史不会发给哪个模型，所以不用守「调用和结果必须配对」那套规矩。

export const KIND: Record<string, string> = {
  read: "读取文件", edit: "修改文件", delete: "删除文件", move: "移动文件", search: "搜索", execute: "执行命令", think: "思考", fetch: "访问网络", switch_mode: "切换模式", other: "用工具",
};
const RESULT_MAX = 20_000;
export const DETAIL_MAX = 6000;
const DIFF_LINES = 200;
const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export interface ToolState { id: string; title: string; kind: string; status: string; rawInput: any; rawOutput: any; content: any[]; locations: any[]; done: boolean; label: string }

export const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n…（太长，后面还有 ${s.length - max} 字没显示）` : s);

/** 改动：去掉前后相同的行，只列变了的 */
export function diffText(d: { path?: string; oldText?: string | null; newText?: string }, max = DIFF_LINES): string {
  const a = d.oldText ? String(d.oldText).split("\n") : [], b = String(d.newText ?? "").split("\n");
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const lines = [...a.slice(s, a.length - e).map((l) => `- ${l}`), ...b.slice(s, b.length - e).map((l) => `+ ${l}`)];
  const more = lines.length - max;
  return `${d.path ?? ""}${d.oldText ? "" : "（新文件）"}\n${lines.slice(0, max).join("\n")}${more > 0 ? `\n…（还有 ${more} 行改动没显示）` : ""}`;
}

const blockText = (c: any): string => c?.type === "text" ? String(c.text ?? "") : c?.type === "resource_link" ? `[${c.name ?? c.uri}]` : c?.type === "resource" ? String(c.resource?.text ?? `[${c.resource?.uri ?? "资源"}]`) : c?.type ? `[${c.type}]` : "";
const contentText = (content: any[], diffMax?: number): string => content.map((c) => c?.type === "diff" ? diffText(c, diffMax) : c?.type === "content" ? blockText(c.content) : "").filter(Boolean).join("\n");
const json = (v: any): string => { try { return typeof v === "string" ? v : JSON.stringify(v, null, 1); } catch { return String(v); } };
const commandOf = (raw: any): string => { const c = raw?.command ?? raw?.cmd; return Array.isArray(c) ? c.join(" ") : typeof c === "string" ? c : ""; };

/** 批准请求里给主人看的内容：完整命令、要改的文件和改动，不只是对方起的标题（标题可能概括得不全） */
export function approvalDetail(t: ToolState): string {
  const out: string[] = [];
  const cmd = commandOf(t.rawInput);
  if (t.title && t.title !== cmd) out.push(t.title);
  if (cmd) out.push(`$ ${cmd}`);
  const body = contentText(t.content, 60);
  if (body && body !== t.title) out.push(body);
  const paths = t.locations.map((l) => l?.path).filter(Boolean);
  if (paths.length && !t.content.some((c) => c?.type === "diff")) out.push(`文件：${paths.join("、")}`);
  if (!cmd && !body && t.rawInput && Object.keys(t.rawInput).length) out.push(json(t.rawInput));
  return clipText(out.join("\n") || "（对方没说具体要做什么）", DETAIL_MAX);
}

export interface SinkEvents {
  text(delta: string): void;
  thinking(delta: string): void;
  message(m: any): void;
  tool(label: string, running: boolean): void;
  plan(done: number, total: number, now: string): void;
}

/** 一轮的更新收成一条条消息 */
export class TurnSink {
  private cur: any[] = [];
  private held: any[] = [];
  tools = new Map<string, ToolState>();
  toolNames: string[] = [];
  /** 它报的会话累计费用（美元）；没报过是 null */
  cost: number | null = null;
  private said: { text: string; afterTool: number }[] = [];
  constructor(private ev: SinkEvents, private model: string) {}

  get running() { return [...this.tools.values()].filter((t) => !t.done).length; }
  /** 收尾的话：最后一次用工具之后说的；没说就用之前最后说的那段 */
  get finalText(): string {
    const tail = this.said.filter((s) => s.afterTool === this.toolNames.length).map((s) => s.text).join("\n").trim();
    return tail || (this.said.at(-1)?.text ?? "").trim();
  }

  update(u: any) {
    switch (u?.sessionUpdate) {
      case "agent_message_chunk": return this.chunk("text", blockText(u.content));
      case "agent_thought_chunk": return this.chunk("thinking", blockText(u.content));
      case "tool_call": case "tool_call_update": this.tool(u); return;
      case "usage_update": if (u.cost?.currency === "USD" && Number.isFinite(u.cost.amount)) this.cost = Number(u.cost.amount); return;
      case "plan": {
        const es: any[] = Array.isArray(u.entries) ? u.entries : [];
        this.ev.plan(es.filter((e) => e.status === "completed").length, es.length, String(es.find((e) => e.status === "in_progress")?.content ?? ""));
      }
    }
  }

  private chunk(type: "text" | "thinking", s: string) {
    if (!s) return;
    if (this.cur.some((c) => c.type === "toolCall")) this.flush();
    const last = this.cur.at(-1);
    if (last?.type === type) last[type] += s; else this.cur.push({ type, [type]: s });
    this.ev[type](s);
  }

  /** 工具调用的新建 / 更新（批准请求里带的那份也走这里，字段可能不全） */
  tool(u: any): ToolState {
    const id = String(u.toolCallId ?? "");
    let t = this.tools.get(id);
    const fresh = !t;
    if (!t) { t = { id, title: "", kind: "other", status: "pending", rawInput: undefined, rawOutput: undefined, content: [], locations: [], done: false, label: "" }; this.tools.set(id, t); }
    for (const k of ["title", "kind", "status", "rawInput", "rawOutput", "content", "locations"] as const) if (u[k] !== undefined && u[k] !== null) (t as any)[k] = u[k];
    if (!Array.isArray(t.content)) t.content = [];
    if (!Array.isArray(t.locations)) t.locations = [];
    if (fresh) {
      t.label = KIND[t.kind] ?? KIND.other;
      this.toolNames.push(t.label);
      this.cur.push({ type: "toolCall", id });
      this.ev.tool(t.label, true);
    }
    if (!t.done && (t.status === "completed" || t.status === "failed")) this.finish(t);
    return t;
  }

  private finish(t: ToolState, note = "") {
    t.done = true;
    this.ev.tool(t.label, false);
    const text = note || contentText(t.content) || (t.rawOutput !== undefined ? json(t.rawOutput) : "") || (t.status === "failed" ? "失败了" : "完成");
    this.held.push({ role: "toolResult", toolCallId: t.id, toolName: t.title.replace(/\s+/g, " ").slice(0, 80) || t.label, content: [{ type: "text", text: clipText(text, RESULT_MAX) }], isError: t.status === "failed" || !!note, timestamp: Date.now() });
    // 正在往外说的一句话别从中间切开：等它说完再把结果排在后面
    if (!this.cur.some((c) => c.type === "text")) this.flush();
    else if (this.cur.some((c) => c.type === "toolCall")) this.flush();
  }

  flush() {
    if (this.cur.length) {
      const n = this.toolNames.length - this.cur.filter((c) => c.type === "toolCall").length;
      for (const c of this.cur) if (c.type === "text" && c.text.trim()) this.said.push({ text: c.text, afterTool: n });
      const content = this.cur.map((c) => {
        if (c.type !== "toolCall") return c;
        const t = this.tools.get(c.id)!;
        const cmd = commandOf(t.rawInput);
        const paths = t.locations.map((l) => l?.path).filter(Boolean);
        return { type: "toolCall", id: c.id, name: t.label, arguments: { ...(t.title ? { title: t.title } : {}), ...(cmd && cmd !== t.title ? { command: cmd } : {}), ...(paths.length ? { path: paths.join("、") } : {}) } };
      });
      this.cur = [];
      this.ev.message({ role: "assistant", content, api: "acp", provider: "external", model: this.model, usage: ZERO, stopReason: "stop", timestamp: Date.now() });
    }
    for (const r of this.held.splice(0)) this.ev.message(r);
  }

  end(note = "") {
    for (const t of this.tools.values()) if (!t.done) this.finish(t, note || "（没等到结果）");
    this.flush();
  }
}
