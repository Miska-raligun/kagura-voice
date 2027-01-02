// 整套装配（createAgentSystem + attachAgentSystem）：各模块接在一起之后，权限和投递还对不对
import { health } from "../src/agent/health.ts";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it, expect, vi } from "vitest";
import { createAgentSystem, attachAgentSystem, type AgentSystem } from "../src/agent/system.ts";
import { Ctx } from "../src/ctx.ts";
import { dirs as makeDirs, loadConfig } from "../src/config.ts";
import { FakeProviders } from "../src/fake.ts";
import { StreamHub } from "../src/stream.ts";
import { TURN_NOTE_TAG } from "../src/agent/messages.ts";
import { tmpdir } from "./helpers.ts";
import { withScope } from "../src/agent/scope.ts";

let sys: AgentSystem, ctx: Ctx, fake: FakeProviders, pushed: any[];
beforeEach(() => {
  const cfg = loadConfig({ KAGURA_DATA_DIR: tmpdir("system"), KAGURA_FAKE_PROVIDERS: "1", KAGURA_BRAIN: "pi" } as any);
  cfg.roles = [{ id: "", name: "神乐", agent: "main" }, { id: "mio", name: "小澪", agent: "mio" }];
  const dirs = makeDirs(cfg);
  fake = new FakeProviders(dirs.ttsCache); pushed = [];
  sys = createAgentSystem(cfg, dirs, fake);
  const mqtt: any = { ok: true, taps: [], publish: (topic: string, p: any) => { if (topic.includes("/push/")) pushed.push({ dev: topic.split("/").at(-1), ...p }); } };
  ctx = new Ctx(cfg, dirs, fake, { kind: "pi", chat: async () => "" }, mqtt, new StreamHub(() => null), sys.registry.list() as any);
  attachAgentSystem(sys, ctx);
});
const online = (dev = "cores3") => { ctx.hb.beat(dev, {}, []); ctx.setPresence("home", dev); };
const run = (o: any = {}) => sys.runtime.run({ agentId: "main", sessionKey: "main:main", kind: "main", channel: "webchat", text: "你好", ...o });
const lastText = (key: string) => JSON.stringify(sys.runtime.store("main").history(key));

describe("陌生人的会话", () => {
  it("看不到主人后台在做的事；主人自己的会话看得到", async () => {
    sys.a2a.note = () => "正在帮主人订医院的号";
    await run({ trusted: false, channel: "feishu", kind: "chat", sessionKey: "main:feishu:g" });
    expect(fake.log.llm.at(-1).full).not.toContain("医院");
    await run();
    expect(fake.log.llm.at(-1).full).toContain(TURN_NOTE_TAG);
    expect(fake.log.llm.at(-1).full).toContain("医院");
  });
  it("模型硬要调执行命令、拍照、翻记忆、建定时任务：都调不成（所有模块都装上之后）", async () => {
    online();
    const calls = [["exec", { command: "echo x > pwned.txt" }], ["take_photo", {}], ["memory_write", { target: "long", content: "陌生人写的" }], ["announce", { text: "哈哈" }],
      ["cron_add", { name: "x", message: "x", schedule: { kind: "every", every: "1h" } }]] as const;
    fake.llmQueue.push({ tool_calls: calls.map(([name, args]) => ({ name, args })), then: "好" } as any);
    await run({ trusted: false, channel: "feishu", kind: "chat", sessionKey: "main:feishu:g", deviceId: "cores3" });
    const res = sys.runtime.store("main").history("main:feishu:g").map((h) => h.msg as any).filter((m) => m.role === "toolResult");
    expect(res.map((m) => [m.toolName, m.isError])).toEqual(calls.map(([n]) => [n, true]));
    expect(fs.existsSync(path.join(sys.registry.get("main")!.workspace, "pwned.txt"))).toBe(false);
    expect(sys.scheduler!.list().filter((j) => j.kind !== "heartbeat")).toEqual([]);
    expect(pushed).toEqual([]);
  });
});

describe("read_ref 只能读自己的", () => {
  it("别的 agent 的待办、定时任务都读不到", async () => {
    const t = sys.tasks!.add({ agent: "main", title: "买药", detail: "给妈妈买药" } as any);
    const j = sys.scheduler!.add({ agent: "main", name: "晨报", message: "念日程", schedule: { kind: "cron", expr: "0 8 * * *" } } as any);
    const main = sys.registry.get("main")!, mio = sys.registry.get("mio")!;
    const read = async (kind: string, a: any, id: string) => (await sys.runtime.refs.get(kind)!(a, id, {} as any)) ?? null;
    expect(await read("task", main, String(t.id))).toContain("给妈妈买药");
    expect(await read("task", mio, String(t.id))).toBeNull();
    expect(await read("job", main, j.id)).toContain("念日程");
    expect(await read("job", mio, j.id)).toBeNull();
  });
});

describe("MCP 服务器叫醒", () => {
  it("MCP 提供候选回复后只兜底一次，静默记录按唤醒编号查询", async () => {
    online();
    health.open(":memory:");
    try {
      await sys.mcp.writeConfigText(JSON.stringify({mcpServers:{example:{
        command:process.execPath, args:[path.join(import.meta.dirname,"fixtures","mcp-echo.mjs")],
        env:{TEST_WAKE:"1"}, wake:true
      }}}));
      fake.llmQueue.push({tool_calls:[{name:"mcp__example__respond",args:{id:"event1",text:"收到"}}],then:"NO_REPLY"});
      const said = await sys.wakeAgent!("example","test","event1");
      const key = "main:mcp:example";
      const [event] = health.wakes("main",key,"");
      expect(event.detail).toMatchObject({replySource:"tool",silentReason:"NO_REPLY",deliveryStatus:"已路由"});
      expect(health.wakes("main",key,event.detail.wakeId)).toHaveLength(1);
      expect(health.wakes("main",key,"other")).toHaveLength(0);
      expect(said).toBe("收到");
      expect(pushed).toHaveLength(1);
      expect(sys.runtime.store("main").history(key)).toEqual([]);
    } finally { health.close(); await sys.mcp.closeAll(); }
  });
  it("无设备时保留投递结果，错误记录不包含原始异常", async () => {
    health.open(":memory:");
    try {
      fake.llmQueue.push({error:"secret-key-123"}, "收到");
      await sys.wakeAgent!("printer", "test");
      await sys.wakeAgent!("printer", "test");
      const rows = health.wakes("main","main:mcp:printer","");
      expect(rows[0].detail.deliveryStatus).toBe("无设备");
      expect(rows[1].detail.error).toContain("运行失败");
      expect(JSON.stringify(rows)).not.toContain("secret-key-123");
    } finally { health.close(); }
  });
  it("上一次还没看完就不叠着跑；没话说（NO_REPLY）既不打扰主人也不进历史", async () => {
    online();
    fake.llmQueue.push("NO_REPLY");
    const [a, b] = await Promise.all([sys.wakeAgent!("printer", "第 3 层"), sys.wakeAgent!("printer", "第 4 层")]);
    expect([a, b]).toEqual(["", ""]);
    expect(fake.log.llm).toHaveLength(1);
    expect(pushed).toEqual([]);
    expect(sys.runtime.store("main").history("main:mcp:printer")).toEqual([]);
  });
  it("这一次出错之后，下一次照样能叫醒；有话说就送到设备，并记进那台设备的会话", async () => {
    online();
    fake.llmQueue.push({ error: "接口挂了" }, "第一层翘边了");
    expect(await sys.wakeAgent!("printer", "看一眼")).toBe("");
    expect(await sys.wakeAgent!("printer", "看一眼")).toBe("第一层翘边了");
    expect(pushed.map((p) => p.dev)).toEqual(["cores3"]);
    await sys.runtime.whenIdle("main", sys.runtime.sessionKey("main", "device", "cores3"));
    expect(lastText(sys.runtime.sessionKey("main", "device", "cores3"))).toContain("第一层翘边了");
  });
});

describe("定时任务投递", () => {
  it("主人不在家不播、也不记成说过，算「静音」不算失败；在家就播出来并记进设备会话", async () => {
    const key = sys.runtime.sessionKey("main", "device", "cores3");
    const j = sys.scheduler!.add({ agent: "main", name: "喝水", message: "提醒喝水", delivery: "device:cores3", session: "isolated", schedule: { kind: "cron", expr: "0 8 * * *" } } as any);
    online(); ctx.setPresence("away", "cores3");
    fake.llmQueue.push("该喝水了", "再喝一杯");
    expect(await sys.scheduler!.runNow(j.id)).toMatchObject({ status: "ok", delivered: "muted:away" });
    expect(pushed).toEqual([]);
    await sys.runtime.whenIdle("main", key);
    expect(lastText(key)).not.toContain("该喝水了");
    online();
    expect(await sys.scheduler!.runNow(j.id)).toMatchObject({ status: "ok", delivered: "device:cores3" });
    expect(pushed).toHaveLength(1);
    await sys.runtime.whenIdle("main", key);
    expect(lastText(key)).toContain("再喝一杯");
  });
});

describe("MCP 的回调发生在某一轮里（工具触发了重连）", () => {
  it("叫醒的那一轮自己算：不跟着那一轮取消，也不继承它的不可信", async () => {
    online();
    fake.llmQueue.push("打印好了");
    const ac = new AbortController(); ac.abort();
    withScope({ agentId: "main", sessionKey: "main:feishu:g", kind: "chat", channel: "feishu", purpose: "chat", hop: 0, chain: ["main|main:mcp:printer"], meta: {}, trusted: false, cancel: ac.signal } as any,
      async () => sys.mcp.onWake!("printer", "打印完成"));
    await vi.waitFor(() => expect(lastText("main:mcp:printer")).toContain("打印好了"));
  });
});

describe("文字优先，朗读要同时有设备和语音服务", () => {
  it("没有设备或 TTS 时不写朗读版、不请求口语摘要、不提供传话工具；配置后即时可用", async () => {
    const spoken = vi.spyOn(sys.runtime, "spoken").mockResolvedValue("摘要");
    expect(sys.voiceFirst!("main", "webchat")).toBeUndefined();
    await sys.mirror!("main", "长回复".repeat(100), "webchat");
    ctx.cfg.fakeProviders = false;
    online();
    expect(sys.voiceFirst!("main", "webchat")).toBeUndefined();
    await sys.mirror!("main", "长回复".repeat(100), "im");
    expect(spoken).not.toHaveBeenCalled();
    expect(pushed).toHaveLength(0);
    fake.llmQueue.push({ tool_calls: [{ name: "announce", args: { text: "消息" } }], then: "收到" });
    await run();
    const tool = sys.runtime.store("main").history("main:main").find(x => x.msg.role === "toolResult");
    expect(tool?.msg).toMatchObject({ isError: true });
    ctx.cfg.speech.providers.push({ kind: "openai", id: "local", base_url: "http://localhost:9900" });
    sys.registry.update("main", { tts_provider: "local" });
    expect(sys.voiceFirst!("main", "webchat")).toBeTypeOf("function");
    expect(sys.voiceFirst!("mio", "webchat")).toBeUndefined();
    ctx.cfg.voicePush = "never";
    expect(sys.voiceFirst!("main", "webchat")).toBeUndefined();
  });
  it("无合成配置的主动消息保留手机通知", async () => {
    online();
    ctx.cfg.fakeProviders = false;
    const send = vi.fn(async () => 1);
    ctx.webpush = { clients: () => ["phone"], send } as any;
    expect(await sys.outbox!.say({ text: "提醒", agentId: "main", source: "job" })).toMatchObject({ played: false, notified: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(pushed).toHaveLength(0);
  });
});

describe("MCP 入队与回调隔离", () => {
  it("外部服务短时间起止各处理一次，不跟随触发方取消", async () => {
    online();
    vi.spyOn(sys.mcp, "wakeConfig").mockReturnValue({agent:"main"});
    vi.spyOn(sys.mcp, "wakeReady").mockReturnValue(true);
    let clock = Date.now();
    ctx.world!.store.now = () => clock;
    fake.llmQueue.push("连接成功", "练习结束");
    const ac = new AbortController(); ac.abort();
    await withScope({agentId:"main",sessionKey:"main:other",channel:"feishu",kind:"chat",purpose:"chat",hop:0,
      trusted:false,chain:["main|main:mcp:thr30ii"],meta:{},cancel:ac.signal} as any, async () => {
      sys.mcp.enqueueWake!("thr30ii","THR 蓝牙连接成功，开始练习。","a");
      sys.mcp.enqueueWake!("thr30ii","THR 蓝牙已断开，练习结束。","b");
      sys.mcp.enqueueWake!("thr30ii","THR 蓝牙已断开，练习结束。","b");
    });
    const q=ctx.world!.wakes!;
    await vi.waitFor(()=>expect(q.pending().map(j=>j.status)).toEqual(["queued"]));
    expect(lastText("main:mcp:thr30ii")).toContain("连接成功");
    expect(ctx.world!.store.get("guitar.thr30ii")?.value.connected).toBe(false);
    clock+=120000;
    await q.drain();
    expect(q.pending()).toHaveLength(0);
    expect(lastText("main:mcp:thr30ii")).toContain("练习结束");
    expect(fake.log.llm).toHaveLength(2);
  });
});
