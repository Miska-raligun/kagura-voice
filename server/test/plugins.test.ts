import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { tmpdir, makeRuntime } from "./helpers.ts";
import { McpManager, NOTIFY_MAX, expandValue, exposureOf, toolName, validateServer } from "../src/agent/mcp.ts";
import { Extensions, extensionTools, GLOBAL, loadExtension } from "../src/agent/extensions.ts";
import { mcpImportSources } from "../src/routes/admin-plugins.ts";

const FIXTURE = path.join(import.meta.dirname, "fixtures", "mcp-echo.mjs");
const scopeOf = (trusted: boolean): any => ({ agentId: "main", sessionKey: "k", kind: "main", channel: "device", purpose: "chat", hop: 0, chain: [], meta: {}, trusted });
const text = (r: any) => r.content.map((c: any) => c.text).join("");

describe("MCP 配置小函数", () => {
  it("工具名 mcp__服务器__工具，非法字符换成 _", () => {
    expect(toolName("fs", "read_file")).toBe("mcp__fs__read_file");
    expect(toolName("my server", "a.b")).toMatch(/^mcp__my_server__a_b$/);
  });
  it("${VAR} 展开环境变量", () => {
    expect(expandValue("Bearer ${TK}", { TK: "abc" })).toBe("Bearer abc");
    expect(expandValue("x${NOPE}y", {})).toBe("xy");
  });
  it("toolExposure 隐藏指定工具；校验 command / url 至少一个", () => {
    expect(exposureOf({ command: "x", toolExposure: { secret: "hidden" } } as any, "secret")).toBe("hidden");
    expect(exposureOf({ command: "x" } as any, "echo")).toBe("direct");
    expect(validateServer("a", {})).toBeTruthy();
    expect(validateServer("a", { command: "node" })).toBe("");
  });
  it("导入来源包含 pi / Claude / Cursor", () => {
    expect(mcpImportSources({}, "/h").map((s) => s.id)).toEqual(["pi", "claude", "cursor"]);
    expect(mcpImportSources({}, "/h")[0].file).toBe(path.join("/h", ".pi", "agent", "mcp.json"));
  });
});

describe("MCP 管理（真起一个 stdio 服务器）", () => {
  let mgr: McpManager | null = null;
  afterEach(async () => { await mgr?.closeAll(); mgr = null; });

  it("连上、列出工具、调用；隐藏的工具不给模型；不可信会话默认看不到", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [FIXTURE], env: { ECHO_PREFIX: "${KAGURA_TEST_P}" }, toolExposure: { secret: "hidden" } } } }));
    process.env.KAGURA_TEST_P = "";
    const st = mgr.status();
    expect(st[0]).toMatchObject({ name: "echo", state: "connected", transport: "stdio" });
    expect(st[0].tools.map((t: any) => t.tool)).toEqual(["mcp__echo__echo", "mcp__echo__add", "mcp__echo__secret"]);
    const agent: any = { id: "main" };
    const tools = mgr.tools()(scopeOf(true), agent);
    expect(tools.map((t) => t.name)).toEqual(["mcp__echo__echo", "mcp__echo__add"]);
    const add = tools.find((t) => t.name === "mcp__echo__add")!;
    const r: any = await add.execute("1", { a: 2, b: 3 });
    expect(text(r)).toBe("5");
    expect(r.details).toEqual({ sum: 5 });
    expect(mgr.tools()(scopeOf(false), agent)).toEqual([]);
  });

  it("allowUntrusted 的服务器陌生人也能用；配置没变不重连，删掉就断开", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    const cfg = { mcpServers: { e: { command: process.execPath, args: [FIXTURE], allowUntrusted: true } } };
    await mgr.writeConfigText(JSON.stringify(cfg));
    expect(mgr.tools()(scopeOf(false), {} as any).length).toBe(3);
    const before = (mgr as any).servers.get("e").client;
    await mgr.writeConfigText(JSON.stringify(cfg));
    expect((mgr as any).servers.get("e").client).toBe(before);
    await mgr.writeConfigText(JSON.stringify({ mcpServers: {} }));
    expect(mgr.status()).toEqual([]);
  });

  it("主动通知：开了 notify 的服务器发来的通知（notice 及以上）原话交出去；没开的、级别低的不管；太密就不送", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    const got: [string, string][] = [];
    mgr.onNotify = (server, text) => got.push([server, text]);
    const base = { command: process.execPath, args: [FIXTURE] };
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { loud: { ...base, notify: true }, picky: { ...base, notify: { agent: "mio", delivery: "feishu:a:b" } }, quiet: base } }));
    expect(mgr.notifyConfig("loud")).toEqual({});
    expect(mgr.notifyConfig("picky")).toEqual({ agent: "mio", delivery: "feishu:a:b" });
    expect(mgr.notifyConfig("quiet")).toBe(null);
    expect(Object.fromEntries(mgr.status().map((s: any) => [s.name, s.notify]))).toEqual({ loud: true, picky: true, quiet: false });
    const echo = (server: string, text: string) => mgr!.tools()(scopeOf(true), {} as any).find((t) => t.name === `mcp__${server}__echo`)!.execute("1", { text });
    await echo("loud", "notify:打印完成了");
    await echo("loud", "log:只是日志");
    await echo("quiet", "notify:没开通知");
    await new Promise((r) => setTimeout(r, 50));
    expect(got).toEqual([["loud", "打印完成了"]]);
    for (let i = 0; i < NOTIFY_MAX + 3; i++) await echo("picky", `notify:第 ${i} 条`);
    await new Promise((r) => setTimeout(r, 50));
    expect(got.filter((g) => g[0] === "picky")).toHaveLength(NOTIFY_MAX);
  });

  it("叫醒 agent：开了 wake 的服务器发 kagura.wake 才交出去；没开的不理、也不当通知念；两次之间有最短间隔", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    const woke: [string, string][] = [], said: [string, string][] = [];
    mgr.onWake = (server, text) => woke.push([server, text]);
    mgr.onNotify = (server, text) => said.push([server, text]);
    const base = { command: process.execPath, args: [FIXTURE] };
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { watch: { ...base, wake: { agent: "mio" } }, loud: { ...base, notify: true } } }));
    expect(mgr.wakeConfig("watch")).toEqual({ agent: "mio" });
    expect(mgr.wakeConfig("loud")).toBe(null);
    const echo = (server: string, text: string) => mgr!.tools()(scopeOf(true), {} as any).find((t) => t.name === `mcp__${server}__echo`)!.execute("1", { text });
    await echo("watch", "wake:看一眼打印机");
    await echo("watch", "wake:马上又叫");
    await echo("loud", "wake:没开 wake 的服务器");
    await echo("watch", "notify:没开 notify 的普通通知");
    await new Promise((r) => setTimeout(r, 50));
    expect(woke).toEqual([["watch", "看一眼打印机"]]);
    expect(said).toEqual([]);
  });

  it("ownerOnly：这些工具只在主人本人的对话里有，待办 / 定时任务 / heartbeat / 子任务里没有", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { p: { command: process.execPath, args: [FIXTURE], ownerOnly: ["ad*"] } } }));
    const names = (o: any) => mgr!.tools()({ ...scopeOf(true), ...o }, {} as any).map((t) => t.name);
    expect(names({})).toEqual(["mcp__p__echo", "mcp__p__add", "mcp__p__secret"]);
    for (const o of [{ purpose: "task" }, { purpose: "cron" }, { purpose: "heartbeat" }, { kind: "sub" }, { channel: "a2a" }]) expect(names(o)).toEqual(["mcp__p__echo", "mcp__p__secret"]);
  });

  it("mcp.json 被直接改了（她用文件工具改、主人用编辑器改）：重连按新配置，或者等一会儿自己重新加载；改坏的 JSON 不动现在的连接", async () => {
    const dir = tmpdir("mcp");
    const file = path.join(dir, "mcp.json");
    mgr = new McpManager(file, { cwd: dir });
    const cfg = (p: string) => JSON.stringify({ mcpServers: { echo: { command: process.execPath, args: [FIXTURE], env: { ECHO_PREFIX: p } } } });
    await mgr.writeConfigText(cfg("A:"));
    const echo = async () => text(await mgr!.tools()(scopeOf(true), { id: "main" } as any).find((t) => t.name === "mcp__echo__echo")!.execute("1", { text: "hi" }) as any);
    expect(await echo()).toBe("A:hi");
    fs.writeFileSync(file, cfg("B:"));                         // 直接改文件（换访问码那种）
    await mgr.reconnect("echo");
    expect(await echo()).toBe("B:hi");
    fs.writeFileSync(file, "{ 改到一半");                     // 坏的 JSON：重连照旧，不会把服务器都断开
    await mgr.reconnect("echo");
    expect(mgr.status()[0].state).toBe("connected");
    mgr.watch();
    fs.writeFileSync(file, cfg("C:"));
    const t0 = Date.now();
    while (Date.now() - t0 < 8000) { await new Promise((r) => setTimeout(r, 300)); if (mgr.status()[0]?.state === "connected" && (await echo().catch(() => "")) === "C:hi") break; }
    expect(await echo()).toBe("C:hi");
  }, 15_000);

  it("自带的服务器：command 写 kagura = 用这个程序自己起（参数接在后面）", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir, self: [process.execPath, FIXTURE] });
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { own: { command: "kagura", args: ["mcp", "whatever"] } } }));
    expect(mgr.status()[0]).toMatchObject({ name: "own", state: "connected", target: "kagura mcp whatever" });
  });

  it("起不来的服务器标成出错并带上原因；格式错的配置单独列出", async () => {
    const dir = tmpdir("mcp");
    mgr = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    await mgr.writeConfigText(JSON.stringify({ mcpServers: { bad: { command: process.execPath, args: ["-e", "console.error('nope'); process.exit(3)"], timeout: 5 }, empty: {} } }));
    const st = mgr.status();
    expect(st.find((s) => s.name === "bad")!.state).toBe("error");
    expect(st.find((s) => s.name === "empty")!.error).toBeTruthy();
    expect(() => JSON.parse("{")).toThrow();
    await expect(mgr.writeConfigText("{")).rejects.toThrow();
  });
});

const EXT = `import { Type } from "@earendil-works/pi-ai";
import { greet } from "./lib/greet";
import os from "node:os";
export default function (pi) {
  pi.registerTool({
    name: "hello_tool", label: "打招呼", description: "say hi",
    parameters: Type.Object({ who: Type.String() }),
    async execute(id, params: { who: string }, signal, onUpdate, ctx) {
      return { content: [{ type: "text", text: greet(params.who) + "@" + ctx.agentId + (typeof os.hostname() === "string" ? "" : "?") }], details: { ok: true } };
    },
  });
  pi.registerTool({ name: "open_tool", description: "open", parameters: Type.Object({}), allowUntrusted: true, execute: async () => "公开" });
  pi.registerCommand("x", {});
  pi.on("session_start", () => {});
}`;

describe("扩展（pi 格式）", () => {
  it("TS 扩展：相对 import、node 内置模块、ctx；不支持的 API 记下来但不报错", async () => {
    const dir = tmpdir("ext");
    fs.mkdirSync(path.join(dir, "lib"));
    fs.writeFileSync(path.join(dir, "lib", "greet.ts"), "export const greet = (w: string): string => `你好，${w}`;\n");
    fs.writeFileSync(path.join(dir, "hello.ts"), EXT);
    const e = await loadExtension(path.join(dir, "hello.ts"), GLOBAL, "hello");
    expect(e.error).toBe("");
    expect(e.tools.map((t) => t.name)).toEqual(["hello_tool", "open_tool"]);
    expect(e.unsupported).toEqual(["registerCommand"]);     // session_start 现在支持（启动时触发一次）
  });

  it("语法错 / 没有 default 导出 / 工具名非法 → error 里说清楚", async () => {
    const dir = tmpdir("ext");
    const load = async (code: string) => { fs.writeFileSync(path.join(dir, "x.ts"), code); return (await loadExtension(path.join(dir, "x.ts"), GLOBAL, "x")).error; };
    expect(await load("export default function (pi) { let = ; }")).toBeTruthy();
    expect(await load("export const a = 1;")).toMatch(/export default/);
    expect(await load(`export default (pi) => pi.registerTool({ name: "坏 名字", description: "", parameters: {}, execute: async () => "" })`)).toBeTruthy();
  });

  it("运行时：全局 + 自己的扩展；不可信会话只给 allowUntrusted；extension_* 只在可信会话里有", async () => {
    const { rt, reg, fake } = makeRuntime();
    const gdir = tmpdir("gext");
    const exts = new Extensions(gdir, reg);
    rt.addTools(extensionTools(exts));
    rt.addTools(exts.tools(), { plugin: true });     // 同 system.ts：扩展按插件注册
    // agent 自己写一个工具
    fake.queue.push({ tool_calls: [{ name: "extension_write", args: { name: "hello", code: EXT.replace('import { greet } from "./lib/greet";', "const greet = (w) => `你好，${w}`;") } }], then: "写好了" });
    const r1 = await rt.run({ agentId: "main", sessionKey: "main:main", kind: "main", channel: "device", text: "给自己写个打招呼工具", trusted: true });
    expect(r1.toolCalls).toEqual(["extension_write"]);
    const owned = exts.list().find((e) => e.name === "hello")!;
    expect(owned.owner).toBe("main");
    expect(owned.error).toBe("");
    expect(fs.existsSync(path.join(reg.get("main")!.workspace, "extensions", "hello.ts"))).toBe(true);
    // 下一轮直接调用
    fake.queue.push({ tool_calls: [{ name: "hello_tool", args: { who: "主人" } }], then: "好了" });
    await rt.run({ agentId: "main", sessionKey: "main:main", kind: "main", channel: "device", text: "打个招呼", trusted: true });
    const tr = rt.store("main").history("main:main").map((h) => h.msg).filter((m: any) => m.role === "toolResult").pop() as any;
    expect(tr.isError).toBeFalsy();
    expect(tr.content[0].text).toBe("你好，主人@main");
    // 别的 agent 看不到 main 自己的扩展；不可信会话只有 open_tool、没有 extension_*
    const names = (scope: any, id: string) => (rt as any).toolsFor(scope, reg.get(id)!, { text: "" }).map((t: any) => t.name);
    expect(names(scopeOf(true), "mio")).not.toContain("hello_tool");
    const untrusted = names({ ...scopeOf(false), channel: "feishu" }, "main");
    expect(untrusted).toContain("open_tool");
    expect(untrusted).not.toContain("hello_tool");
    expect(untrusted).not.toContain("extension_write");
    // 删除挪进回收站
    await exts.remove("main", "hello");
    expect(exts.list().length).toBe(0);
    expect(fs.readdirSync(path.join(reg.get("main")!.workspace, "extensions", ".trash")).length).toBe(1);
  });

  it("扩展里 registerMcpServer 的服务器交给 MCP 管理", async () => {
    const { reg } = makeRuntime();
    const gdir = tmpdir("gext");
    fs.writeFileSync(path.join(gdir, "withmcp.js"), `export default (pi) => pi.registerMcpServer("from_ext", { command: ${JSON.stringify(process.execPath)}, args: [${JSON.stringify(FIXTURE)}] });`);
    const exts = new Extensions(gdir, reg);
    let got: any[] = [];
    exts.onMcpServers = (l) => { got = l; };
    await exts.reloadAll();
    expect(got).toMatchObject([{ name: "from_ext", source: "扩展 withmcp" }]);
  });
});

describe("模型表", () => {
  it("id / 模型名首尾空格去掉；模型名里带 / 也能找到；找不到时列出已配置的", async () => {
    const { ModelRegistry } = await import("../src/agent/models.ts");
    const r = new ModelRegistry({ providers: [
      { id: "minimax", api: "openai-completions", base_url: "https://x/v1", api_key: "k", models: [{ id: "MiniMax-M2" }] },
      { id: " sf ", api: "openai-completions", base_url: " https://api.siliconflow.cn/v1 ", api_key: "k", models: [{ id: "deepseek-ai/DeepSeek-V3 " }, { id: "" }] },
    ], default: "minimax/MiniMax-M2", cheap: "" });
    expect(r.resolve("sf/deepseek-ai/DeepSeek-V3").provider).toBe("sf");
    expect(r.resolve(" sf/deepseek-ai/DeepSeek-V3 ").id).toBe("deepseek-ai/DeepSeek-V3");
    expect(() => r.resolve("sf/nope")).toThrow(/已配置的有：minimax\/MiniMax-M2、sf\/deepseek-ai\/DeepSeek-V3/);
  });
});

describe("MCP 配置在一轮中间改了", () => {
  const cfg = (p: string) => ({ command: process.execPath, args: [FIXTURE], env: { ECHO_PREFIX: p } });
  const save = (m: McpManager, s: any) => m.writeConfigText(JSON.stringify({ mcpServers: s }));
  it("手里的旧工具用新配置的服务器；删掉的说清楚，不再连起来", async () => {
    const dir = tmpdir("mcp"), m = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
    try {
      await save(m, { e: cfg("旧") });
      const old = m.tools()(scopeOf(true), { id: "main" } as any)[0];
      await save(m, { e: cfg("新") });
      expect(text(await old.execute("1", { text: "x" }))).toBe("新x");
      await save(m, {});
      await expect(old.execute("1", { text: "x" })).rejects.toThrow(/删掉|停用/);
    } finally { await m.closeAll(); }
  });
});

it("两个扩展共用的模块加载时抛错：两个都报加载失败（以前第二个拿到半截模块、显示正常）", async () => {
  const g = path.join(tmpdir("ext"), "extensions"); fs.mkdirSync(path.join(g, "lib"), { recursive: true });
  fs.writeFileSync(path.join(g, "lib", "dep.ts"), `export const a = 1; throw new Error("dep 坏了"); export const b = 2;`);
  for (const n of ["x", "y"]) fs.writeFileSync(path.join(g, `${n}.ts`), `import * as dep from "./lib/dep"; export default (pi) => { pi.registerTool({ name: "${n}", execute: async () => String(dep.b) }); }`);
  const r = await new Extensions(g, { list: () => [], get: () => undefined } as any).reloadAll();
  expect(r.map((x) => x.error.includes("dep 坏了"))).toEqual([true, true]);
});

it("MCP：重新加载还没做完又来一次：以最后一次的配置为准", async () => {
  const dir = tmpdir("mcp"), m = new McpManager(path.join(dir, "mcp.json"), { cwd: dir });
  const cfg = (p: string) => ({ command: process.execPath, args: [FIXTURE], env: { ECHO_PREFIX: p } });
  const save = (s: any) => m.writeConfigText(JSON.stringify({ mcpServers: s }));
  try {
    await save({ e: cfg("1"), z: cfg("1") });
    const off = (m as any).disconnect.bind(m); let first = true;         // 第一个断得慢一点，让两次确实撞上
    (m as any).disconnect = async (s: any) => { const slow = first; first = false; await off(s); if (slow) await new Promise((r) => setTimeout(r, 300)); };
    await Promise.all([save({ e: cfg("2"), z: cfg("2") }), save({ e: cfg("3") })]);
    expect(m.status().map((s) => s.name)).toEqual(["e"]);
    expect(text(await m.tools()(scopeOf(true), { id: "main" } as any)[0].execute("1", { text: "x" }))).toBe("3x");
  } finally { await m.closeAll(); }
});

it("扩展的工具带 lazyGroup：接进来时没丢", async () => {
  const g = path.join(tmpdir("lazy"), "extensions"); fs.mkdirSync(g);
  fs.writeFileSync(path.join(g, "a.ts"), `export default (pi) => { pi.registerTool({ name: "t1", description: "d", parameters: { type: "object", properties: {} }, lazyGroup: { id: "g", label: "一组", hint: "h" }, execute: async () => "ok" }); };`);
  const e = new Extensions(g, { list: () => [], get: () => undefined } as any); await e.reloadAll();
  expect((e.tools()(scopeOf(true), { id: "main", workspace: g } as any)[0] as any).lazyGroup?.id).toBe("g");
});
