// 批准请求：外部 agent 要执行命令 / 改文件时先问主人。同一个请求在管理界面、手机、飞书 / QQ 都能答，谁先答算谁的。
//
// 只有主人能答：管理界面限本机、手机要配对、IM 要白名单里标了「主人」的人。不给 agent 做「批准」工具——不能自己批自己。
import { health } from "../health.ts";

export interface ApprovalOption { id: string; name: string; kind: string }
export interface Approval {
  id: number; agent: string; agentName: string; session: string;
  /** 要做什么：「执行命令」「修改文件」…… */
  action: string;
  /** 具体内容（完整命令、改哪些文件），给主人看的 */
  detail: string;
  cwd: string; at: number; expires: number;
  options: ApprovalOption[];
  /** 这一轮是从哪来的（feishu:<账号>:<聊天>、device:…），往哪问用 */
  origin: string;
  /** 已经问到了哪个 IM 聊天：在那里直接回「批准」就行 */
  chats: string[];
}
export type Decision = "once" | "always" | "reject";

export const APPROVAL_MS = 30 * 60_000;
const PREFER: Record<Decision, string[]> = { once: ["allow_once"], always: ["allow_always"], reject: ["reject_once", "reject_always"] };

export class Approvals {
  private items = new Map<number, { a: Approval; done: (optionId: string | null) => void }>();
  private n = 0;
  /** 有新的请求 / 有请求处理完了：通知手机页面、发 IM */
  onAsk: (a: Approval) => void = () => {};
  onChange: () => void = () => {};
  /** 管理界面最近一次来看是什么时候（开着就不用再往别处喊） */
  seenAt = 0;
  constructor(private ttlMs = APPROVAL_MS) {}

  list(): Approval[] { return [...this.items.values()].map((x) => x.a); }
  get(id: number) { return this.items.get(id)?.a; }

  /** 问主人。返回选中的选项 id；null = 这一轮被叫停了 */
  ask(q: Omit<Approval, "id" | "at" | "expires" | "chats">, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return Promise.resolve(null);
    const at = Date.now();
    const a: Approval = { ...q, id: ++this.n, at, expires: at + this.ttlMs, chats: [] };
    return new Promise((resolve) => {
      const finish = (v: string | null, how: string) => {
        if (!this.items.delete(a.id)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const opt = a.options.find((o) => o.id === v);
        console.log(`[external] 🔐 #${a.id} ${a.agent} ${a.action} → ${opt?.name ?? "没批准"}（${how}，等了 ${Math.round((Date.now() - at) / 1000)}s）`);
        health.record({ kind: "approval", ok: !!opt && opt.kind.startsWith("allow"), agent: a.agent, session: a.session, ms: Date.now() - at, detail: { action: a.action, how } });
        this.onChange();
        resolve(v);
      };
      const onAbort = () => finish(null, "这一轮被叫停");
      const timer = setTimeout(() => finish(pick(a, "reject")?.id ?? null, "没人答，当拒绝"), this.ttlMs);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      this.items.set(a.id, { a, done: (v) => finish(v, "主人答的") });
      console.log(`[external] 🔐 #${a.id} ${a.agent} 想${a.action}：${a.detail.replace(/\s+/g, " ").slice(0, 120)}`);
      try { this.onAsk(a); this.onChange(); } catch (e: any) { console.log(`[external] ⚠️  批准请求没通知出去: ${e.message}`); }
    });
  }

  /** 主人的答复。返回给主人看的一句话 */
  answer(id: number, d: Decision | { option: string }): { ok: boolean; text: string } {
    const it = this.items.get(id);
    if (!it) return { ok: false, text: `没有等着批准的 #${id}（可能已经处理过、或者那一轮结束了）` };
    const opt = typeof d === "string" ? pick(it.a, d) : it.a.options.find((o) => o.id === d.option);
    if (!opt) {
      // 对方没给「拒绝」选项：按协议回「取消」
      if (d === "reject") { it.done(null); return { ok: true, text: `拒绝了 #${id}` }; }
      return { ok: false, text: d === "always" ? `#${id} 没有「以后都允许」这个选项，只能批准这一次` : "没有这个选项" };
    }
    it.done(opt.id);
    return { ok: true, text: `${opt.kind.startsWith("allow") ? (opt.kind === "allow_always" ? "批准了，以后同类的不再问" : "批准了") : "拒绝了"} #${id}：${it.a.agentName} ${it.a.action}` };
  }
}

function pick(a: Approval, d: Decision): ApprovalOption | undefined {
  for (const k of PREFER[d]) { const o = a.options.find((x) => x.kind === k); if (o) return o; }
  return undefined;
}

/** 发到聊天软件里的样子 */
export function approvalText(a: Approval): string {
  const always = a.options.some((o) => o.kind === "allow_always");
  const detail = a.detail.length > 1500 ? `${a.detail.slice(0, 1500)}\n…（太长，后面还有 ${a.detail.length - 1500} 字，完整的在管理界面看）` : a.detail;
  return [`🔐 ${a.agentName} 想${a.action}，批准吗？（#${a.id}）`, detail, `目录：${a.cwd}`,
    `回「批准」或「拒绝」（也可以发 /ok ${a.id}、/no ${a.id}${always ? `；/always ${a.id} = 以后同类的都允许` : ""}）。`,
    `${Math.round((a.expires - a.at) / 60000)} 分钟没答就当拒绝。`].join("\n");
}

const YES = /^(批准|同意|允许)\s*#?(\d*)$/, NO = /^(拒绝|不批准|不同意|不允许)\s*#?(\d*)$/;
/**
 * 主人在被问到的那个聊天里直接回「批准」/「拒绝」。返回回给主人的话；null = 这句话跟批准无关，照常交给 agent。
 * 只认问过的那个聊天，而且同时等着好几个时要带编号，免得批错
 */
export function plainAnswer(ap: Approvals, chat: string, text: string): string | null {
  const t = text.trim().replace(/[。！!.]$/, "");
  const y = YES.exec(t), n = NO.exec(t);
  if (!y && !n) return null;
  const mine = ap.list().filter((a) => a.chats.includes(chat));
  if (!mine.length) return null;
  const num = (y ?? n)![2];
  if (!num && mine.length > 1) return `现在有 ${mine.length} 个等着：\n${mine.map((a) => `#${a.id} ${a.agentName} ${a.action}：${a.detail.split("\n")[0].slice(0, 60)}`).join("\n")}\n回「批准 编号」或「拒绝 编号」。`;
  const id = num ? Number(num) : mine[0].id;
  if (!mine.some((a) => a.id === id)) return `没有等着批准的 #${id}`;
  return ap.answer(id, y ? "once" : "reject").text;
}
