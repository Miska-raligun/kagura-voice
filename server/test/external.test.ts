import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { makeRuntime, tmpdir } from "./helpers.ts";
import { ExternalAgents, LIMITS, askModeOf, readSettings, validateCwd } from "../src/agent/external/host.ts";
import { Catalog, parseRegistry, platformKey } from "../src/agent/external/catalog.ts";
import { Approvals, approvalText, plainAnswer, type Approval } from "../src/agent/external/approvals.ts";
import { diffText } from "../src/agent/external/messages.ts";
import { A2A } from "../src/agent/a2a.ts";
import { AgentRegistry } from "../src/agent/registry.ts";
import { exportBackup } from "../src/backup.ts";
import { unzip, zip } from "../src/util/zip.ts";

const FAKE = path.resolve(import.meta.dirname, "fixtures/fake-acp.mjs");
const saved = { ...LIMITS };
const opened: ExternalAgents[] = [];
afterEach(() => { Object.assign(LIMITS, saved); for (const e of opened.splice(0)) e.stopAll(); });

function setup(env: Record<string, string> = {}, ttl?: number, x: any = {}) {
  const k = makeRuntime();
  const cwd = tmpdir("proj");
  const state = path.join(tmpdir("state"), "s.json");
  const ap = new Approvals(ttl);
  const ext = new ExternalAgents(new Catalog(tmpdir("cat"), fetch), ap, { version: "t" });
  opened.push(ext);
  k.rt.external = ext;
  k.reg.create("codex", { name: "Codex", external: { command: process.execPath, args: [FAKE], env: { FAKE_STATE: state, ...env }, cwd, ...x } as any });
  const run = (text: string, more: any = {}) => k.rt.run({ agentId: "codex", sessionKey: "codex:webchat:1", kind: "chat", channel: "webchat", text, ...more });
  const roles = () => k.rt.store("codex").transcript("codex:webchat:1").map((r) => r.role);
  const texts = () => k.rt.store("codex").transcript("codex:webchat:1").flatMap((r) => (r.msg as any).content.filter((c: any) => c.type === "text").map((c: any) => c.text));
  return { ...k, cwd, ap, ext, run, roles, texts, readState: () => JSON.parse(fs.readFileSync(state, "utf8")) };
}
const until = async <T>(f: () => T | undefined | false | null): Promise<T> => { for (let i = 0; i < 500; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error("等不到"); };

describe("外部 agent：跑一轮", () => {
  it("默认切到「每次都问」的模式；同一会话接着聊、进程只起一个；环境变量和模型设置带得过去", async () => {
    const k = setup({ MY_KEY: "abc", FAKE_STDOUT_NOISE: "1" }, undefined, { options: { model: "b" } });
    const a = JSON.parse((await k.run("你好")).text);
    expect(a).toMatchObject({ mode: "default", model: "b", n: 1, key: "abc", cwd: k.cwd, img: false });
    expect(JSON.parse((await k.run("再来", { images: [{ type: "image", data: "AAAA", mimeType: "image/png" }] })).text)).toMatchObject({ n: 2, img: true });
    expect(k.roles()).toEqual(["user", "assistant", "user", "assistant"]);
    expect(k.fake.calls.length).toBe(0);                 // 没动自己的模型
    expect(k.ext.info("codex")).toMatchObject({ state: "running", askMode: "default", mode: "default", version: "9.9" });
  });

  it("主人选了别的模式就用别的", async () => {
    const k = setup({}, undefined, { mode: "auto" });
    expect(JSON.parse((await k.run("你好")).text).mode).toBe("auto");
  });

  it("切不到要问的模式：不执行", async () => {
    const k = setup({ FAKE_MODE_FAIL: "1" });
    await expect(k.run("你好")).rejects.toThrow(/切不到权限模式/);
    expect(k.readState().sessions.s1.prompts).toEqual([]);
  });

  it("要执行命令时问主人，看得到完整命令；批准后接着做，过程按顺序落盘、实时页也有", async () => {
    const k = setup();
    const live: any[] = [];
    k.rt.watchLive("codex", "codex:webchat:1", (e) => live.push(e.type === "tool" ? `${e.name}:${e.running}` : e.type));
    const p = k.run("run", { origin: "feishu:x:1" });
    const a = await until(() => k.ap.list()[0]);
    expect(a).toMatchObject({ action: "执行命令", agentName: "Codex", origin: "feishu:x:1", cwd: k.cwd });
    expect(a.detail).toContain("npm install left-pad");
    expect(k.rt.activeRuns()[0].stage).toBe("等主人批准");
    k.ap.answer(a.id, "once");
    const r = await p;
    expect(r.text).toBe("结果是 y");
    expect(r.toolCalls).toEqual(["执行命令"]);
    expect(k.roles()).toEqual(["user", "assistant", "toolResult", "assistant"]);
    const call = (k.rt.store("codex").transcript("codex:webchat:1")[1].msg as any).content.at(-1);
    expect(call).toMatchObject({ type: "toolCall", name: "执行命令", arguments: { command: "npm install left-pad" } });
    expect(live).toContain("执行命令:true"); expect(live).toContain("执行命令:false"); expect(live.at(-1)).toBe("end");
  });

  it("拒绝：告诉它没批准；改文件的请求带着改动", async () => {
    const k = setup();
    const p = k.run("edit");
    const a = await until(() => k.ap.list()[0]);
    expect(a.action).toBe("修改文件");
    expect(a.detail).toContain("- two\n+ TWO");
    expect(a.detail).not.toContain("three");
    expect(k.ap.answer(a.id, "reject").text).toContain("拒绝了");
    expect((await p).text).toBe("改了 n");
    expect(k.ap.answer(a.id, "once").ok).toBe(false);          // 答过了不能再答
  });

  it("没人答：到点当拒绝；等批准的时间不算超时", async () => {
    LIMITS.idleMs = 100; LIMITS.toolMs = 100; LIMITS.maxMs = 200; LIMITS.tickMs = 20;
    const k = setup({}, 600);
    expect((await k.run("run")).text).toBe("结果是 n");
  });

  it("叫停：已经做的记下来，下一轮照常", async () => {
    const k = setup();
    const p = k.run("slow");
    p.catch(() => {});
    await until(() => k.rt.liveOf("codex|codex:webchat:1")?.partial.text);
    k.rt.cancelRun("codex|codex:webchat:1");
    await expect(p).rejects.toThrow("终止");
    expect(k.texts()).toEqual(["slow", "干着呢", "（这一轮被主人打断了）"]);
    expect(JSON.parse((await k.run("你好")).text).n).toBe(2);
  });

  it("等批准时叫停：请求一起撤掉", async () => {
    const k = setup();
    const p = k.run("run"); p.catch(() => {});
    await until(() => k.ap.list()[0]);
    k.rt.cancelRun("codex|codex:webchat:1");
    await expect(p).rejects.toThrow("终止");
    expect(k.ap.list()).toEqual([]);
  });

  it("叫停了不理会：关掉进程放开会话，不会一直占着", async () => {
    LIMITS.cancelMs = 100;
    const k = setup();
    const p = k.run("hang"); p.catch(() => {});
    await until(() => k.rt.liveOf("codex|codex:webchat:1")?.partial.text);
    k.rt.cancelRun("codex|codex:webchat:1");
    await expect(p).rejects.toThrow("终止");
    expect(k.ext.info("codex").state).toBe("stopped");
  });

  it("没动静超时", async () => {
    LIMITS.idleMs = 150; LIMITS.tickMs = 20; 
    await expect(setup().run("slow")).rejects.toThrow(/超时/);
  });

  for (const how of ["resume", "load"]) it(`进程崩了：报清楚，下一句自动重启并接回原会话（${how}），重放的历史不算这轮的话`, async () => {
    const k = setup({ FAKE_RESUME: how });
    await expect(k.run("crash")).rejects.toThrow(/Codex 的进程退出了（3）/);
    const r = JSON.parse((await k.run("你好")).text);
    expect(r).toMatchObject({ n: 2, mode: "default" });         // 同一个会话，权限模式也重新切好
  });

  it("接不上旧会话：开新的，并在会话里说明", async () => {
    const k = setup();
    await k.run("你好");
    k.ext.stop("codex");
    expect(JSON.parse((await k.run("你好")).text).n).toBe(1);
    expect(k.texts().some((t: string) => t.includes("接不上之前的会话"))).toBe(true);
  });

  it("清空上下文后是新会话", async () => {
    const k = setup();
    await k.run("你好");
    k.rt.store("codex").reset("codex:webchat:1");
    expect(JSON.parse((await k.run("你好")).text).n).toBe(1);
  });

  it("没登录：说清楚去哪登录；登录后能用", async () => {
    const k = setup({ FAKE_AUTH: "1" });
    await expect(k.run("你好")).rejects.toThrow(/还没登录/);
    expect(k.ext.info("codex")).toMatchObject({ needLogin: true, auth: [{ id: "web", name: "Log in" }] });
    expect(await k.ext.login(k.reg.get("codex")!, "web")).toMatchObject({ needLogin: false });
    expect(JSON.parse((await k.run("你好")).text).n).toBe(1);
  });

  it("陌生人不能用；命令不存在说清楚", async () => {
    const k = setup();
    await expect(k.run("你好", { channel: "feishu", trusted: false })).rejects.toThrow("只听主人的");
    await expect(k.run("你好", { channel: "feishu" })).rejects.toThrow("只听主人的");
    await expect(setup({}, undefined, { command: "no-such-cmd-xyz" }).run("你好")).rejects.toThrow(/没启动起来：.*no-such-cmd-xyz|ENOENT/);
  });

  it("不占自己 agent 的并发名额", async () => {
    const k = setup();
    const ps = [1, 2, 3, 4, 5].map((i) => { const p = k.run("slow", { sessionKey: `codex:webchat:c${i}` }); p.catch(() => {}); return p; });
    await until(() => k.rt.activeRuns().length === 5);
    expect((await k.rt.run({ agentId: "main", sessionKey: "main:main", kind: "main", channel: "webchat", text: "在吗" })).text).toBe("好的。");
    for (const r of k.rt.activeRuns()) k.rt.cancelRun(r.key);
    await Promise.allSettled(ps);
  });
});

describe("派活给外部 agent", () => {
  const withA2A = () => {
    const k = setup();
    const a2a = new A2A(path.join(k.root, "sys.sqlite"), k.rt, k.reg, { enabled: true, maxHops: 3, perPairPerMin: 10 });
    k.rt.addTools(a2a.tools());
    const names = (id: string) => k.rt.allToolNames(k.reg.get(id)!).map((t) => t.name);
    return { ...k, a2a, names };
  };
  it("主人给了权限的 agent 才有 external_task；做完结果交回来，还能接着那个会话做", async () => {
    const k = withA2A();
    expect(k.names("main")).not.toContain("external_task");
    k.reg.update("main", { a2a: { allow: ["codex"] } });
    expect(k.names("main")).toContain("external_task");
    expect(k.names("mio")).not.toContain("external_task");
    k.fake.queue.push({ text: "", tool_calls: [{ name: "external_task", args: { agent: "codex", task: "run 一下" } }], then: "安排了" } as any, "Codex 做完了");
    const said: string[] = [];
    k.a2a.announce = async (_s, t) => { said.push(t); };
    const r = await k.rt.run({ agentId: "main", sessionKey: "main:feishu:c", kind: "chat", channel: "feishu", trusted: true, origin: "feishu:a:c", text: "让 codex 跑一下" });
    expect(r.text).toBe("安排了");
    const a = await until(() => k.ap.list()[0]);
    expect(a.origin).toBe("feishu:a:c");                      // 问回主人说话的那个聊天
    expect(a.session).toMatch(/^codex:sub:/);
    k.ap.answer(a.id, "once");
    await until(() => said.length);
    expect(said).toEqual(["Codex 做完了"]);
    expect(JSON.stringify(k.fake.calls.at(-1))).toContain("结果是 y");
    k.fake.queue.push({ text: "", tool_calls: [{ name: "external_task", args: { agent: "codex", task: "你好", session: a.session } }], then: "好" } as any, "收到");
    await k.rt.run({ agentId: "main", sessionKey: "main:feishu:c", kind: "chat", channel: "feishu", trusted: true, origin: "feishu:a:c", text: "接着" });
    await until(() => said.length === 2);
    expect(k.readState().sessions.s1.prompts).toEqual(["run 一下", "你好"]);
  });
  it("陌生人的会话里没有这个工具", async () => {
    const k = withA2A();
    k.reg.update("main", { a2a: { allow: ["codex"] } });
    const scope: any = { agentId: "main", sessionKey: "main:x", kind: "chat", channel: "feishu", purpose: "chat", hop: 0, chain: [], meta: {}, trusted: false };
    expect(k.a2a.tools()(scope, k.reg.get("main")!).map((t) => t.name)).not.toContain("external_task");
  });
});

describe("批准请求的答复", () => {
  const add = (ap: Approvals, over: Partial<Approval> = {}) => { const p = ap.ask({ agent: "c", agentName: "Codex", session: "s", action: "执行命令", detail: "$ x", cwd: "/p", origin: "", options: [{ id: "y", name: "Yes", kind: "allow_once" }, { id: "n", name: "No", kind: "reject_once" }], ...over }, new AbortController().signal); const a = ap.list().at(-1)!; return { p, a }; };
  it("聊天里直接回「批准」：只认问过的那个聊天，几个在等时要带编号", async () => {
    const ap = new Approvals();
    const one = add(ap); one.a.chats.push("feishu:a:1");
    expect(plainAnswer(ap, "feishu:a:2", "批准")).toBeNull();
    expect(plainAnswer(ap, "feishu:a:1", "批准一下这个方案吧")).toBeNull();
    const two = add(ap); two.a.chats.push("feishu:a:1");
    expect(plainAnswer(ap, "feishu:a:1", "批准")).toContain("2 个等着");
    expect(plainAnswer(ap, "feishu:a:1", `拒绝 ${two.a.id}`)).toContain("拒绝了");
    expect(await two.p).toBe("n");
    expect(plainAnswer(ap, "feishu:a:1", "批准。")).toContain("批准了");
    expect(await one.p).toBe("y");
    expect(plainAnswer(ap, "feishu:a:1", "批准")).toBeNull();
  });
  it("没有「以后都允许」就不能选；太长的内容说明被截了", () => {
    const ap = new Approvals();
    const { a } = add(ap, { detail: "x".repeat(5000) });
    expect(ap.answer(a.id, "always").ok).toBe(false);
    expect(ap.list().length).toBe(1);
    expect(approvalText(a)).toContain("后面还有 3500 字");
    expect(approvalText(a)).not.toContain("/always");
  });
});

describe("注册表和安装", () => {
  const bin = (archive: string, cmd: string, sha256?: string) => ({ archive, cmd, args: ["acp"], sha256 });
  it("只列这个平台能用的，常用的排前面", () => {
    const l = parseRegistry({ agents: [
      { id: "zzz", name: "Z", version: "1", distribution: { npx: { package: "z@1" } } },
      { id: "codex-acp", name: "Codex", version: "2", distribution: { npx: { package: "c@2" }, binary: { "windows-x86_64": bin("https://x/a.zip", "./c.exe") } } },
      { id: "mac", name: "M", version: "1", distribution: { binary: { "darwin-aarch64": bin("https://x/a", "./m") } } },
      { id: "../evil", name: "E", distribution: { npx: { package: "e" } } }] }, "windows-x86_64");
    expect(l.map((x) => x.id)).toEqual(["codex-acp", "zzz"]);
    expect(l[0].launch.binary!.cmd).toBe("./c.exe");
    expect([platformKey("win32", "x64"), platformKey("linux", "arm64")]).toEqual(["windows-x86_64", "linux-aarch64"]);
  });
  it("连不上注册表：先用上次的，再没有用内置的几个", async () => {
    const dir = tmpdir();
    const bad = (async () => { throw new Error("offline"); }) as any;
    expect((await new Catalog(dir, bad).list()).agents.map((a) => a.id)).toContain("claude-acp");
    const good = (async () => new Response(JSON.stringify({ agents: [{ id: "q", name: "Q", version: "1", distribution: { npx: { package: "q@1" } } }] }))) as any;
    await new Catalog(dir, good).list();
    const r = await new Catalog(dir, bad).list(true);
    expect(r.agents.map((a) => a.id)).toEqual(["q"]);
    expect(r.stale).toContain("上次的列表");
  });
  it("下载可执行文件：校验 sha256、zip / 裸文件都认、装过不再下；校验不对不装；路径跳出目录不装", async () => {
    const z = zip([{ name: "pkg/run", data: Buffer.from("#!/bin/sh\n") }]);
    const sha = crypto.createHash("sha256").update(z).digest("hex");
    const f = vi.fn(async (u: any) => new Response(String(u).endsWith(".zip") ? new Uint8Array(z) : "raw"));
    const c = new Catalog(tmpdir(), f as any);
    const exe = await c.install(bin("https://x/a.zip", "./pkg\\run", sha));
    expect(fs.readFileSync(exe, "utf8")).toContain("#!/bin/sh");
    if (process.platform !== "win32") expect(fs.statSync(exe).mode & 0o111).toBeTruthy();
    await c.install(bin("https://x/a.zip", "./pkg/run", sha));
    expect(f).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(await c.install(bin("https://x/muse", "./muse")), "utf8")).toBe("raw");
    await expect(c.install(bin("https://x/b.zip", "./pkg/run", "00"))).rejects.toThrow("校验不对");
    await expect(c.install(bin("https://x/a.zip", "../../x"))).rejects.toThrow("路径不对");
    await expect(c.install(bin("http://x/a.zip", "./pkg/run"))).rejects.toThrow("https");
  });
  it("设置项新旧两种给法都认", () => {
    const viaOpt = readSettings({ configOptions: [{ id: "m", category: "mode", currentValue: "agent", options: [{ value: "read-only", name: "R" }, { group: "g", name: "G", options: [{ value: "agent", name: "A" }] }] }] });
    expect(viaOpt).toMatchObject({ mode: "agent", modeOption: "m", settings: [] });
    expect(askModeOf(viaOpt.modes)).toBe("read-only");
    expect(askModeOf([{ value: "build", name: "", description: "" }])).toBe("");
  });
  it("改动只列变了的行，太长说明省略了多少", () => {
    expect(diffText({ path: "a", oldText: null, newText: "x" })).toBe("a（新文件）\n+ x");
    expect(diffText({ path: "a", oldText: "", newText: "1\n2\n3" }, 1)).toContain("还有 2 行改动没显示");
  });
});

describe("和自己的 agent 分开", () => {
  it("不进设备角色、不当默认、不建人设文件；最后一个自己的 agent 不能删；重启读得回来", () => {
    const k = setup({}, undefined, {});
    k.reg.update("codex", { order: -5 });
    expect(k.reg.default().id).toBe("main");
    expect(k.reg.roleDefs().map((r) => r.agent)).toEqual(["main", "mio"]);
    expect(fs.existsSync(path.join(k.reg.get("codex")!.workspace, "SOUL.md"))).toBe(false);
    k.reg.remove("mio");
    expect(() => k.reg.remove("main")).toThrow("至少要保留");
    const again = new AgentRegistry(path.join(k.root, "agents")); again.load(null);
    expect(again.get("codex")!.external).toMatchObject({ cwd: k.cwd, args: [FAKE] });
    expect(() => k.reg.update("main", { external: again.get("codex")!.external })).toThrow("不能互相转换");
  });
  it("项目目录：要存在、不能碰到数据目录", () => {
    const d = tmpdir(), data = path.join(d, "data");
    fs.mkdirSync(data);
    expect(validateCwd(tmpdir(), data)).toBeTruthy();
    expect(() => validateCwd(d, data)).toThrow("数据目录");
    expect(() => validateCwd(data, data)).toThrow("数据目录");
    expect(() => validateCwd("rel/x")).toThrow("完整路径");
    expect(() => validateCwd(path.join(d, "none"))).toThrow("没有这个目录");
  });
  it("不带密钥的导出：环境变量清空，其它照旧", () => {
    const k = setup({ MY_KEY: "sk-secret" });
    const open = (secrets: boolean) => unzip(exportBackup(k.root, ["agent:codex:profile"], { secrets, version: "t" }).buf).find((e) => e.name.endsWith("agent.json"))!.data.toString();
    expect(open(false)).not.toContain("sk-secret");
    expect(JSON.parse(open(false)).external.cwd).toBe(k.cwd);
    expect(open(true)).toContain("sk-secret");
  });
});
