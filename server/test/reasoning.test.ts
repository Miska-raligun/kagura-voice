import { ThinkingGuard } from "../src/agent/turnguard.ts";
import { describe, expect, it, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage, fauxThinking, fauxText, fauxToolCall, Type } from "@earendil-works/pi-ai";
import { makeRuntime } from "./helpers.ts";
import { runScope } from "../src/agent/scope.ts";

const req = { agentId: "main", kind: "main" as const, channel: "webchat", sessionKey: "main:main", text: "继续" };
const think = (n: number) => fauxAssistantMessage(fauxThinking("想".repeat(n)), { stopReason: "length" });
function plan(...messages: ReturnType<typeof fauxAssistantMessage>[]) {
  const { models, rt } = makeRuntime();
  const core = createFauxCore({ provider: "fake", api: "fake", models: [{ id: "fake" }], tokenSize: { min: 256, max: 256 }, tokensPerSecond: 1e7 });
  core.setResponses(messages);
  const calls: boolean[] = [];
  const contexts: string[] = [];
  models.chatStream = (m, ctx, opts) => {
    calls.push(!!runScope()?.noThink);
    contexts.push(JSON.stringify(ctx.messages));
    return core.streamSimple(m, ctx, opts);
  };
  const store = rt.store("main");
  return { rt, calls, store, contexts };
}

describe("纯思考保护", () => {
  it("已做过的写入只执行一次，保留配对结果，恢复后下一轮仍能正常思考", async () => {
    const write = vi.fn(async () => ({ content: [{ type: "text" as const, text: "已写" }], details: {} }));
    const { rt, calls, store } = plan(fauxAssistantMessage(fauxToolCall("write_once", {}), { stopReason: "toolUse" }),
      think(35000), fauxAssistantMessage("已保存"), fauxAssistantMessage("下一轮"));
    rt.addTools(() => [{ name: "write_once", label: "写", description: "写", parameters: Type.Object({}), execute: write }]);
    const r = await rt.run(req);
    expect(r.text).toBe("已保存");
    expect(r.reasoningLimited).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    const h = store.history(req.sessionKey).map(x => x.msg);
    expect(h.map(x => x.role)).toEqual(["user","assistant","toolResult","assistant"]);
    expect(JSON.stringify(h)).not.toContain("想想想");
    await rt.run(req);
    expect(calls).toEqual([false, false, true, false]);
  });

  it("自然触顶的用量在会话、返回值、SQLite 各计一次，不保存空回复", async () => {
    const a = think(80), b = fauxAssistantMessage("答");
    // Pi 假模型按每四字一个 token 估算用量。
    const { rt, calls, store } = plan(a, b);
    const r = await rt.run(req);
    expect(calls).toEqual([false, true]);
    expect(r.usage).toMatchObject({ output: 21 });
    expect(store.usageByScene()[0]).toMatchObject({ calls: 2, output: 21 });
    const h = store.history(req.sessionKey);
    expect(h).toHaveLength(2);
    expect(h[1].msg).toMatchObject({ usage: { output: 21 }, kctx: { calls: 2 } });
  });

  it("服务商忽略关闭思考也只恢复一次", async () => {
    const { rt, calls } = plan(think(35000), think(35000));
    await expect(rt.run(req)).rejects.toThrow(/思考/);
    expect(calls).toEqual([false, true]);
  });

  it("已有正文、正常短思考不触发", async () => {
    const { rt, calls } = plan(fauxAssistantMessage([fauxThinking("先想"), fauxText("正文"), fauxThinking("想".repeat(35000))]));
    expect((await rt.run(req)).text).toBe("正文");
    expect(calls).toEqual([false]);
  });
});

it("计时从第一段思考开始，连续增量不续时；工具参数、正文、结束都会撤销", () => {
  vi.useFakeTimers();
  try {
    const trip = vi.fn();
    const g = new ThinkingGuard(30, 100, trip);
    g.start();
    vi.advanceTimersByTime(60000);
    g.update("thinking_delta", "想");
    vi.advanceTimersByTime(29999);
    g.update("thinking_delta", "想");
    expect(trip).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(trip).toHaveBeenCalledWith(2, 30000);
    for (const kind of ["toolcall_start", "text_delta", "end"]) {
      g.start();
      g.update("thinking_delta", "想");
      if (kind === "end") g.stop(); else g.update(kind, "回答");
      g.update("thinking_delta", "想".repeat(101));
      vi.advanceTimersByTime(60000);
    }
    expect(trip).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("关闭保护不提前中断，原有的空回复补救保留", async () => {
  const { rt, calls } = plan(think(35000), fauxAssistantMessage("已答"));
  rt.setLimits({ thinkingGuard: false });
  const result = await rt.run(req);
  expect(result.reasoningLimited).toBe(false);
  expect(result.usage.output).toBeGreaterThan(8750);
  expect(calls).toEqual([false, true]);
});

it("用户在思考时取消，不触发补救", async () => {
  const { rt, calls } = plan(think(35000));
  const ac = new AbortController();
  const run = rt.run({ ...req, signal: ac.signal });
  await vi.waitFor(() => expect(calls.length).toBe(1), { interval: 1 });
  ac.abort();
  await expect(run).rejects.toThrow(/取消/);
  expect(calls).toEqual([false]);
});

it("兼容接口一直吐 reasoning_content 时主动断流，第二次请求明确关思考", async () => {
  const http = await import("node:http");
  const { ModelRegistry } = await import("../src/agent/models.ts");
  const requests: any[] = [];
  const server = http.createServer(async (request, res) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const send = (delta: object, finish_reason: string | null = null) => res.write("data: " + JSON.stringify({
      id: "test", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }]
    }) + "\n\n");
    if (requests.length === 1) {
      send({ role: "assistant", reasoning_content: "想".repeat(11000) });
      return; // 等客户端断流，不主动送 finish_reason
    }
    send({ role: "assistant", content: "恢复成功" });
    send({}, "stop");
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const { rt } = makeRuntime();
    const base_url = "http://127.0.0.1:" + (server.address() as any).port + "/v1";
    rt.models = new ModelRegistry({ providers: [{ id: "minimax", api: "openai-completions", base_url, api_key: "test", models: [{ id: "m" }] }], default: "minimax/m", cheap: "" });
    expect((await rt.run(req)).text).toBe("恢复成功");
    expect(requests).toHaveLength(2);
    expect(requests[1].thinking).toEqual({ type: "disabled" });
    expect(JSON.stringify(requests[1])).not.toContain("想想想");
  } finally { server.closeAllConnections(); server.close(); }
});

it("工具完成后两次思考超限，退出实时页仍有原问题、回执和统计，续做只发一次", async () => {
  const { rt, calls, contexts } = plan(fauxAssistantMessage(fauxToolCall("write_once", {}), { stopReason: "toolUse" }),
    think(35000), think(35000), fauxAssistantMessage("已经写好了"));
  const write = vi.fn(async () => ({ content: [{ type: "text" as const, text: "已保存文件" }], details: {} }));
  rt.addTools(() => [{ name: "write_once", label: "写", description: "写", parameters: Type.Object({}), execute: write }]);
  await expect(rt.run({ ...req, text: "保存文件" })).rejects.toThrow(/思考/);
  rt.closeStore("main");
  const rows = rt.store("main").transcript(req.sessionKey);
  expect(rows.map(x => x.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  expect(JSON.stringify(rows)).toContain("已保存文件");
  expect(JSON.stringify(rows)).not.toContain("想想想");
  expect(rows.at(-1)!.msg).toMatchObject({ kctx: { calls: 3, resumable: true, thinkingChars: expect.any(Number), interruption: expect.stringContaining("思考") } });
  const resume = { ...req, resumeFrom: rows.at(-1)!.id };
  const result = await Promise.allSettled([rt.run(resume), rt.run(resume)]);
  expect(result.map(r => r.status)).toEqual(["fulfilled","rejected"]);
  expect(calls).toEqual([false,false,true,true]);
  expect(contexts.at(-1)).toContain("已保存文件");
  expect(contexts.at(-1)).not.toContain("kctx");
  expect(write).toHaveBeenCalledTimes(1);
});

it("临时执行不落库，访客中断不能通过主人身份续做", async () => {
  const { rt, store } = plan(...Array.from({ length: 4 }, () => think(35000)));
  await expect(rt.run({ ...req, persist: false })).rejects.toThrow(/思考/);
  expect(store.transcript(req.sessionKey)).toHaveLength(0);
  await expect(rt.run({ ...req, trusted: false })).rejects.toThrow(/思考/);
  const last = store.transcript(req.sessionKey).at(-1)!;
  expect(last.msg).toMatchObject({ kctx: { resumable: false } });
  await expect(rt.run({ ...req, resumeFrom: last.id })).rejects.toThrow(/无法续做/);
});
