import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeRuntime, tmpdir } from "./helpers.ts";
import { FileHistory, absToRel, history, relToAbs } from "../src/agent/history.ts";
import { fileTools } from "../src/agent/tools/files.ts";
import { parseToolsConfig } from "../src/config.ts";
import { Memories } from "../src/agent/tools/memory.ts";
import { fillSecrets, stripFile } from "../src/backup.ts";

let k: ReturnType<typeof makeRuntime>, ws: string;
beforeEach(() => { k = makeRuntime(); ws = k.reg.get("main")!.workspace; history.open(k.root, k.reg); });
afterEach(async () => { await history.settle(); history.close(); });
const put = (f: string, s: string) => { fs.mkdirSync(path.dirname(path.join(ws, f)), { recursive: true }); fs.writeFileSync(path.join(ws, f), s); };
const read = (f: string) => fs.readFileSync(path.join(ws, f), "utf8");
const log = async (p?: string, root = "agent-main") => { await history.settle(); return history.log({ root, path: p }); };
const brief = (v: any[]) => v.map((x) => `${x.who}|${x.why}|${x.files.map((f: any) => f.status + f.path).join(",")}`);

describe("版本记录", () => {
  it("第一次记底；每次改动一版；改之前有人直接改过的也不丢", async () => {
    put("SOUL.md", "一\r\n");
    await history.sweepAll();
    const soul = path.join(ws, "SOUL.md");
    history.write(soul, "二\n", "改文件", "main");
    history.write(soul, "三\n", "改文件", "main");
    await history.settle();
    put("SOUL.md", "主人手改\n");
    history.write(soul, "四\n", "整理守则", "main");
    const v = await log("SOUL.md");
    expect(brief(v)).toEqual(["main|整理守则|MSOUL.md", "|直接改的文件|MSOUL.md", "main|改文件|MSOUL.md", "main|改文件|MSOUL.md", "|开始记录|ASOUL.md"]);
    expect((await history.read("agent-main", v[0].commit, "SOUL.md", true))!.toString()).toBe("主人手改\n");
    expect((await history.read("agent-main", v[4].commit, "SOUL.md"))!.toString()).toBe("一\r\n");      // 换行原样
    expect(await history.diff("agent-main", v[2].commit, "SOUL.md")).toContain("-二\n+三");
    expect(history.error).toBe("");
    expect(fs.existsSync(path.join(ws, ".git"))).toBe(false);
  });

  it("还没记底就先改了文件：先记底，老文件不会算成后来新建的", async () => {
    put("a.md", "1"); put("b.md", "1");
    while (Date.now() % 1000 < 990) await new Promise((r) => setTimeout(r, 2));      // 故意跨秒：记底的时间比改动晚
    history.write(path.join(ws, "a.md"), "2", "改文件", "main");
    await history.settle(); await history.sweepAll();
    const v = await log();
    expect(v[0]).toMatchObject({ why: "改文件", files: [{ path: "a.md", status: "M" }] });
    expect(new Set(v.slice(1).map((x) => x.why))).toEqual(new Set(["开始记录"]));
    expect(v.slice(1).flatMap((x) => x.files.map((f) => f.path))).toEqual(expect.arrayContaining(["a.md", "b.md"]));
  });

  it("恢复、撤销整次、恢复本身也能退回来；删掉的找得回来", async () => {
    put("a.md", "1"); put("b/中文 \"名\".md", "1");
    await history.sweepAll();
    put("a.md", "2"); fs.rmSync(path.join(ws, "b/中文 \"名\".md")); put("new.md", "x");
    await history.sweep("agent-main", "main", "执行命令");
    const [v] = await log();
    expect(v.files.map((f) => f.status + f.path).sort()).toEqual(["Anew.md", "Db/中文 \"名\".md", "Ma.md"]);
    await history.undo("agent-main", v.commit);
    expect(read("a.md")).toBe("1"); expect(read("b/中文 \"名\".md")).toBe("1"); expect(fs.existsSync(path.join(ws, "new.md"))).toBe(false);
    const [u] = await log();
    expect(u).toMatchObject({ who: "主人", why: "撤销：执行命令" });
    expect(u.files.length).toBe(3);
    await history.restore("agent-main", v.commit, "a.md");
    expect(read("a.md")).toBe("2");
    const first = (await log()).at(-1)!;
    await expect(history.undo("agent-main", first.commit)).rejects.toThrow("最早");
  });

  it("恢复时现在的内容还没记过：先留一版", async () => {
    put("a.md", "1"); await history.sweepAll();
    const [v] = await log("a.md");
    put("a.md", "没记过的");
    await history.restore("agent-main", v.commit, "a.md");
    const l = await log("a.md");
    expect((await history.read("agent-main", l[0].commit, "a.md", true))!.toString()).toBe("没记过的");
  });

  it("二进制、太大、密钥文件、依赖目录、别的 git 仓库不记；没变就不加版本", async () => {
    fs.writeFileSync(path.join(ws, "x.stl"), Buffer.from([1, 0, 2]));
    put("big.txt", "x".repeat(1024 * 1024 + 1)); put(".env", "K=1"); put("node_modules/a.js", "1"); put("proj/.git/HEAD", "x"); put("proj/a.js", "1"); put("ok.txt", "1");
    await history.sweepAll();
    const n = (await log()).flatMap((v) => v.files.map((f) => f.path));
    expect(n).toContain("ok.txt");
    for (const f of ["x.stl", "big.txt", ".env", "node_modules/a.js", "proj/a.js", "proj/.git/HEAD"]) expect(n).not.toContain(f);
    const c = (await log()).length;
    await history.sweepAll();
    expect((await log()).length).toBe(c);
    put("ok.txt", "x".repeat(1024 * 1024 + 1));                        // 长大到超过上限：留着以前的版本，不当成删除
    await history.sweepAll();
    expect((await log()).length).toBe(c);
  });

  it("工作目录整个不见了（盘没插）：不当成全删了", async () => {
    put("a.md", "1"); await history.sweepAll();
    fs.renameSync(ws, `${ws}-off`);
    await history.sweepAll();
    expect((await log()).length).toBe(1);
    fs.renameSync(`${ws}-off`, ws);
  });

  it("设置：密钥不进历史，恢复时用现在的补上", async () => {
    const f = path.join(k.root, "config.json"), w = (o: any) => fs.writeFileSync(f, JSON.stringify(o));
    w({ api_token: "sk-secret-1", port: 1, models: { providers: [{ id: "a", api_key: "sk-secret-2" }] } });
    fs.writeFileSync(path.join(k.root, "mcp.json"), JSON.stringify({ mcpServers: { x: { command: "y", env: { FOO: "sk-secret-3" } } } }));
    await history.sweepAll();
    w({ api_token: "sk-new", port: 2, models: { providers: [{ id: "a", api_key: "sk-new2" }] } });
    await history.sweepAll();
    const v = await log("config.json", "settings");
    expect(v.length).toBe(2);
    for (const x of v) expect((await history.read("settings", x.commit, "config.json"))!.toString()).not.toContain("sk-");
    expect((await history.read("settings", v[1].commit, "mcp.json"))!.toString()).not.toContain("sk-");
    await history.restore("settings", v[1].commit, "config.json");
    expect(JSON.parse(fs.readFileSync(f, "utf8"))).toEqual({ api_token: "sk-new", port: 1, models: { providers: [{ id: "a", api_key: "sk-new2" }] } });
    const aj = JSON.stringify({ external: { env: { ANY: "v" } } });
    expect(fillSecrets(JSON.parse(stripFile("agents/x/agent.json", Buffer.from(aj)).toString()), JSON.parse(aj))).toEqual(JSON.parse(aj));
  });

  it("文件工具：工作目录外面的也记；她能看历史、自己恢复；数据目录里的设置碰不到", async () => {
    const out = tmpdir("proj"), f = path.join(out, "build.py"), a = k.reg.get("main")!;
    fs.writeFileSync(f, "a = 1\r\n");
    const t = Object.fromEntries(fileTools(parseToolsConfig({}))({ sessionKey: "main:x", agentId: "main", trusted: true } as any, a).map((x) => [x.name, async (p: any) => ((await x.execute("1", p)) as any).content[0].text as string]));
    await t.read_file({ path: f });
    await t.edit_file({ path: f, old: "a = 1", new: "a = 2" });
    const l = await t.file_history({ path: f });
    expect(l.split("\n").length).toBe(2);
    const id = l.split(" ")[0];
    expect(await t.file_history({ path: f, version: id })).toContain("+a = 2");
    expect(await t.file_history({ path: f, version: id, restore: "before" })).toContain("恢复好了");
    expect(fs.readFileSync(f, "utf8")).toBe("a = 1\r\n");
    fs.writeFileSync(f, "命令改的\n");
    await history.sweep("files", "main", "执行命令");
    expect((await t.file_history({ path: f })).split("\n")[0]).toContain("执行命令");
    fs.writeFileSync(path.join(k.root, "config.json"), "{}");
    expect(await t.file_history({ path: path.join(k.root, "config.json") })).toContain("没有版本记录");
  });

  it("一个会话改过的文件合成一份看：从第一次改之前到最后一次改之后；别的会话的、时间范围外的不算", async () => {
    put("a.md", "一\n"); await history.sweepAll();
    const step = async (text: string, session: string, f = "a.md") => { put(f, text); await history.sweep("agent-main", "main", "执行命令", session); };
    await step("二\n", "main:task:1"); await step("三\n", "main:task:1"); await step("新\n", "main:task:1", "b.md");
    await step("别人\n", "main:task:12", "c.md");
    const fs1 = await history.bySession("main:task:1");
    expect(fs1.map((f) => f.path)).toEqual(["a.md", "b.md"]);
    const d = await history.diff(fs1[0].root, fs1[0].to, "a.md", fs1[0].from);
    expect(d).toContain("-一\n+三"); expect(d).not.toContain("二");
    expect(await history.bySession("main:task:1", Date.now() / 1000 + 60)).toEqual([]);
    expect(await history.bySession("main:task:1", 0, 1)).toEqual([]);
  });

  it("记忆写入、执行命令的一轮都记到她和那个会话头上", async () => {
    await history.sweepAll();
    k.rt.addTools(new Memories(k.rt, null).tools());
    k.rt.addTools(() => [{ name: "exec", label: "x", description: "x", parameters: { type: "object", properties: {} } as any, execute: async () => { put("out.txt", "1"); return { content: [{ type: "text", text: "ok" }], details: {} }; } }]);
    k.fake.queue.push({ text: "", tool_calls: [{ name: "memory_write", args: { target: "long", text: "主人的打印机是 P1S" } }, { name: "exec", args: {} }], then: "好" } as any);
    await k.rt.run({ agentId: "main", sessionKey: "main:t", kind: "chat", channel: "webchat", trusted: true, text: "记一下" });
    const v = await log();
    expect(v.find((x) => x.files.some((f) => f.path === "MEMORY.md") && x.why === "记长期记忆")).toMatchObject({ who: "main", session: "main:t" });
    expect(v.find((x) => x.files.some((f) => f.path === "out.txt"))).toMatchObject({ who: "main", why: "执行命令", session: "main:t" });
  });

  it("重启后接着记；清空后从现在重新开始", async () => {
    put("a.md", "1"); await history.sweepAll();
    const h2 = new FileHistory(); h2.open(k.root, k.reg);
    put("a.md", "2"); await h2.sweepAll("Kagura 没开着的时候改的");
    expect(brief(await h2.log({ root: "agent-main", path: "a.md" }))[0]).toBe("|Kagura 没开着的时候改的|Ma.md");
    await h2.clear();
    expect(brief(await h2.log({ root: "agent-main", path: "a.md" })).length).toBe(1);
    h2.close();
  });

  it("仓库是正常的 git 仓库；不受这台电脑 git 配置影响；瞎传的参数挡掉", async () => {
    put("a.md", "1"); await history.sweepAll();
    const dir = path.join(k.root, ".history", "agent-main.git");
    expect(execFileSync("git", ["--git-dir", dir, "fsck", "--strict"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })).toBe("");
    await expect(history.diff("agent-main", "--output=x", "a.md")).rejects.toThrow("版本号");
    await expect(history.log({ root: "../x" })).rejects.toThrow("没有这个范围");
  });

  it("Windows 路径来回换算", () => {
    for (const p of ["C:\\code\\a b\\x.py", "\\\\wsl.localhost\\Ubuntu\\home\\x"]) expect(relToAbs(absToRel(p, true), true)).toBe(p);
    expect(absToRel("c:\\x", true)).toBe("C/x");
  });
});

it("git 用不了：排队的改动记不成也要放掉，不能越攒越多", async () => {
  const e = makeRuntime();
  const h = new FileHistory();
  h.open(e.root, e.reg);
  (h as any).git = async () => { throw new Error("这台电脑上没装 git"); };
  for (let i = 0; i < 5; i++) h.write(path.join(e.reg.get("main")!.workspace, "a.md"), `${i}`, "t", "main");
  await h.settle();
  const left = (h as any).states.get("agent-main").edits.length;
  h.close();
  expect(left).toBe(0);
});
