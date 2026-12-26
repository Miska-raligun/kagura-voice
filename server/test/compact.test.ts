// 压缩出错时不丢对话：摘要模型报错 / 卡住 / 被取消 / 放弃之后才返回，历史和锁各是什么样
import { describe, it, expect } from "vitest";
import { makeRuntime } from "./helpers.ts";

const base = { kind: "main" as const, channel: "device", agentId: "main", sessionKey: "main:main", trusted: true };
const texts = (rt: any) => rt.store("main").history("main:main").map((h: any) => JSON.stringify(h.msg));

/** 聊 n 轮，之后把 quick（摘要用的那次调用）换成 q */
async function talked(n: number, q?: (...a: any[]) => Promise<any>) {
  const env = makeRuntime();
  env.reg.update("main", { compaction: { max_tokens: 100_000, keep_messages: 2 } });
  for (let i = 0; i < n; i++) { env.fake.queue.push(`回复${i}`); await env.rt.run({ ...base, text: `第${i}个约定` }); }
  if (q) env.models.quick = q as any;
  return env;
}
const reply = (text: string) => ({ provider: "fake", model: "fake", stopReason: "stop", content: [{ type: "text", text }] });

describe("压缩失败不丢对话", () => {
  it("摘要模型一直报错：较早的用户原话留在摘要里（带出处编号），最近一轮原样保留", async () => {
    const { rt } = await talked(4, async () => { throw new Error("额度用完"); });
    expect(await rt.compact("main", "main:main")).toBe(true);
    const sum = rt.store("main").getSession("main:main")!.summary!;
    for (const i of [0, 1, 2]) expect(sum).toMatch(new RegExp(`第${i}个约定（#m\\d+）`));
    const left = texts(rt).join("\n");
    expect(left).toContain("第3个约定");
    expect(left).toContain("回复3");
    expect(left).not.toContain("第2个约定");
  });

  it("有上一版摘要时摘要模型报错：上一版的内容还在，不会被这次的兜底冲掉", async () => {
    let n = 0;
    const env = await talked(3, async () => { if (n++) throw new Error("断网"); return reply("【摘要】\n主人对花生过敏（#m1）"); });
    await env.rt.compact("main", "main:main");
    env.fake.queue.push("好", "好");
    await env.rt.run({ ...base, text: "周五去体检" });
    await env.rt.run({ ...base, text: "再说吧" });
    await env.rt.compact("main", "main:main");
    const sum = env.rt.store("main").getSession("main:main")!.summary!;
    expect(sum).toContain("主人对花生过敏");
    expect(sum).toContain("周五去体检");
  });

  it("回复前的压缩卡住：到时限就放弃、这一轮照常回复；晚到的摘要不能再改历史", async () => {
    let late!: (v: any) => void;
    const { rt, reg, fake } = await talked(3, () => new Promise((r) => { late = r; }));
    (rt as any).opts.timeoutSecs = 0.05;                    // 摘要按段数最多等几个 timeoutSecs
    rt.compactChunk = 1_000_000;
    reg.update("main", { compaction: { max_tokens: 10, keep_messages: 2 } });
    const store = rt.store("main");
    await (rt as any).compactor.maybeCompact(reg.get("main"), store, "main:main", undefined, { limit: 10 });
    const before = texts(rt);
    expect(before).toHaveLength(6);                         // 一条没少
    late(reply("迟到的摘要"));
    (rt as any).opts.timeoutSecs = 10;
    reg.update("main", { compaction: { max_tokens: 100_000, keep_messages: 2 } });
    fake.queue.push("在的");
    const r = await rt.run({ ...base, text: "在吗" });      // 锁没被占着
    expect(r.text).toBe("在的");
    expect(texts(rt).slice(0, 6)).toEqual(before);
    expect(store.getSession("main:main")?.summary ?? "").toBe("");
  });

  it("压缩途中被叫停：历史和摘要都不动", async () => {
    const ac = new AbortController();
    const { rt, reg } = await talked(3, async () => { ac.abort(); return reply("半截"); });
    const before = texts(rt);
    await (rt as any).compactor.maybeCompact(reg.get("main"), rt.store("main"), "main:main", ac.signal, { limit: 1 });
    expect(texts(rt)).toEqual(before);
    expect(rt.store("main").getSession("main:main")?.summary ?? "").toBe("");
  });

  it("只有一轮对话时不压（最近一轮永远留着）", async () => {
    const { rt } = await talked(1, async () => reply("摘要"));
    expect(await rt.compact("main", "main:main")).toBe(false);
    expect(texts(rt)).toHaveLength(2);
  });
});
