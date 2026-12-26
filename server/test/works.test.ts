import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { makeRuntime, tmpdir } from "./helpers.ts";
import { ExternalAgents, editsInside } from "../src/agent/external/host.ts";
import { Catalog } from "../src/agent/external/catalog.ts";
import { Approvals } from "../src/agent/external/approvals.ts";
import { Works, workKey } from "../src/agent/external/works.ts";
import { Terminals } from "../src/agent/external/terminal.ts";
import { TaskQueue } from "../src/agent/tasks.ts";
import { taskTools } from "../src/agent/tools/tasks.ts";
import { A2A } from "../src/agent/a2a.ts";
import { runCommand } from "../src/channels/commands.ts";

const FAKE = path.resolve(import.meta.dirname, "fixtures/fake-acp.mjs");
const opened: ExternalAgents[] = [];
afterEach(() => { for (const e of opened.splice(0)) e.stopAll(); });
const sh = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const read = (...p: string[]) => fs.readFileSync(path.join(...p), "utf8");
const until = async <T>(f: () => T | undefined | false | null): Promise<T> => { for (let i = 0; i < 800; i++) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } throw new Error("等不到"); };

function setup(x: any = {}) {
  const k = makeRuntime();
  const repo = fs.realpathSync(tmpdir("repo"));
  sh(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  fs.writeFileSync(path.join(repo, ".gitignore"), "ignored\n");
  sh(repo, "add", "-A"); sh(repo, "commit", "-qm", "init");
  const ap = new Approvals(), ext = new ExternalAgents(new Catalog(tmpdir("cat"), fetch), ap, { version: "t" });
  opened.push(ext);
  k.rt.external = ext;
  for (const id of ["cc", "cx"]) k.reg.create(id, { name: id.toUpperCase(), external: { command: process.execPath, args: [FAKE], env: { FAKE_STATE: path.join(tmpdir("st"), "s.json") }, cwd: repo, ...x } as any });
  const db = new DatabaseSync(path.join(k.root, "system.sqlite")), wtRoot = tmpdir("wt");
  const host = { run: (r: any) => k.rt.run(r), busy: (a: string, s: string) => k.rt.busy(a, s), cancel: (a: string, s: string) => { k.rt.cancelRun(`${a}|${s}`); } };
  const works = new Works(db, k.reg, host, k.root, wtRoot);
  ext.place = (a, key) => works.place(a, key);
  return { ...k, repo, ap, ext, works, db, host, wtRoot };
}

describe("外部任务", () => {
  it("两个各做一份：互不影响、不动主目录；副本里改文件不用批准；看改动、合并一份、丢弃另一份", async () => {
    const k = setup();
    fs.writeFileSync(path.join(k.repo, "wip.txt"), "没提交的");
    let told = 0; k.works.onDone = () => { told++; };
    let w = await k.works.create({ task: "write a.txt=two write sub/new.txt=hi", agents: ["cc", "cx"], source: "admin" });
    expect(w).toMatchObject({ id: 1, branch: "main", dirty: 1 });
    w = await k.works.wait(1);
    expect(w.runs.map((r) => [r.status, r.files, r.add, r.del])).toEqual([["done", 2, 2, 1], ["done", 2, 2, 1]]);
    expect(told).toBe(1);
    expect(k.ap.list()).toEqual([]);
    expect(read(k.repo, "a.txt")).toBe("one\n");
    expect(read(w.runs[0].dir, "a.txt")).toBe("two\n");
    const d = await k.works.measure(1, "cc");
    expect(d.files.map((f) => f.path)).toEqual(["a.txt", "sub/new.txt"]);
    expect(await k.works.patch(1, "cc", d.tree, "a.txt")).toContain("-one\n+two");
    expect(sh(w.runs[0].dir, "diff", "--cached", "--name-only")).toBe("");           // 没动它自己的暂存区
    await expect(k.works.merge(1, "cc", "dev")).rejects.toThrow("主目录现在在 main");
    expect((await k.works.merge(1, "cc", "main")).text).toContain("合并进 main 了");
    expect(read(k.repo, "a.txt")).toBe("two\n");
    expect(read(k.repo, "wip.txt")).toBe("没提交的");                                  // 主人没提交的东西还在
    expect(fs.existsSync(w.runs[0].dir)).toBe(false);
    expect((await k.works.measure(1, "cc")).files.length).toBe(2);                    // 合并后还看得到改了什么
    const text = (await k.works.drop(1, "cx")).text;
    const sha = /找回来 (\w+)/.exec(text)![1];
    expect(sh(k.repo, "show", `${sha}:sub/new.txt`)).toBe("hi");                       // 丢弃的找得回来
    expect(sh(k.repo, "branch", "--list", "kagura/*")).toBe("");
    expect(sh(k.repo, "worktree", "list").split("\n").length).toBe(1);
    await expect(k.rt.run({ agentId: "cc", sessionKey: workKey("cc", 1), kind: "chat", channel: "webchat", text: "你好" })).rejects.toThrow("已经合并了");
    k.works.remove(1);
    expect(k.works.list()).toEqual([]);
  });

  it("冲突：不动主目录、说清楚哪些文件；接着做能记得前面的", async () => {
    const k = setup();
    await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
    await k.works.wait(1);
    fs.writeFileSync(path.join(k.repo, "a.txt"), "three\n");
    sh(k.repo, "commit", "-qam", "x");
    const head = sh(k.repo, "rev-parse", "HEAD");
    await expect(k.works.merge(1, "cc", "main")).rejects.toThrow(/冲突：a.txt/);
    expect(sh(k.repo, "rev-parse", "HEAD")).toBe(head);
    expect(sh(k.repo, "status", "--porcelain")).toBe("");
    k.works.resume(1, "cc", "write a.txt=three");
    await expect(k.works.merge(1, "cc", "main")).rejects.toThrow("还在做");
    await k.works.wait(1);
    expect((await k.works.merge(1, "cc", "main")).text).toContain("合并进");
  });

  it("主目录没提交的改动和这次的撞上：拒绝，内容不丢；没改东西的不合并", async () => {
    const k = setup();
    await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
    await k.works.create({ task: "你好", agents: ["cx"], source: "admin" });
    await k.works.wait(1); await k.works.wait(2);
    fs.writeFileSync(path.join(k.repo, "a.txt"), "我正在改\n");
    await expect(k.works.merge(1, "cc", "main")).rejects.toThrow("没提交的改动");
    expect(read(k.repo, "a.txt")).toBe("我正在改\n");
    await expect(k.works.merge(2, "cx", "main")).rejects.toThrow("没有改任何文件");
  });

  it("仓库里的钩子不会被带起来跑", async () => {
    const k = setup();
    const mark = path.join(tmpdir(), "ran");
    for (const h of ["post-checkout", "post-merge", "pre-merge-commit", "commit-msg"]) fs.writeFileSync(path.join(k.repo, ".git/hooks", h), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
    await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
    await k.works.wait(1);
    await k.works.merge(1, "cc", "main");
    expect(fs.existsSync(mark)).toBe(false);
  });

  it("副本外面的文件、命令照样问；停掉以后可以接着做", async () => {
    const k = setup();
    const out = path.join(tmpdir(), "x.txt");
    await k.works.create({ task: `write ${out}=no then-sh`, agents: ["cc"], source: "admin" });
    const a = await until(() => k.ap.list()[0]);
    expect(a.action).toBe("修改文件");
    expect(a.cwd).toContain("1-cc");
    k.ap.answer(a.id, "reject");
    expect((await until(() => k.ap.list()[0])).detail).toContain("npm test");
    k.works.stop(1);
    expect((await k.works.wait(1)).runs[0].status).toBe("stopped");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("项目是仓库里的子目录：在副本的对应目录里做", async () => {
    const k = setup();
    fs.mkdirSync(path.join(k.repo, "pkg")); fs.writeFileSync(path.join(k.repo, "pkg/p.txt"), "p"); sh(k.repo, "add", "-A"); sh(k.repo, "commit", "-qm", "p");
    const w = await k.works.create({ task: "write q.txt=1", agents: ["cc"], repo: path.join(k.repo, "pkg"), source: "admin" });
    await k.works.wait(w.id);
    expect((await k.works.measure(w.id, "cc")).files.map((f) => f.path)).toEqual(["pkg/q.txt"]);
  });

  it("不是仓库 / 没有提交 / 数据目录：说清楚；出错不留半个副本", async () => {
    const k = setup();
    const plain = tmpdir(), empty = tmpdir(); sh(empty, "init", "-q");
    await expect(k.works.create({ task: "x", agents: ["cc"], repo: plain, source: "admin" })).rejects.toThrow("不是 git 仓库");
    await expect(k.works.create({ task: "x", agents: ["cc"], repo: empty, source: "admin" })).rejects.toThrow("还没有任何提交");
    await expect(k.works.create({ task: "x", agents: ["cc"], repo: k.root, source: "admin" })).rejects.toThrow("数据目录");
    await expect(k.works.create({ task: "x", agents: ["main"], source: "admin" })).rejects.toThrow("没有外部 agent main");
    sh(k.repo, "branch", "kagura/1-cx");
    await expect(k.works.create({ task: "x", agents: ["cc", "cx"], source: "admin" })).rejects.toThrow();
    expect(k.works.list()).toEqual([]);
    expect(sh(k.repo, "worktree", "list").split("\n").length).toBe(1);
  });

  it("重启：做到一半的标成停了，能接着做", async () => {
    const k = setup();
    await k.works.create({ task: "slow", agents: ["cc"], source: "admin" });
    const again = new Works(k.db, k.reg, k.host, k.root, k.wtRoot);
    expect(again.get(1)!.runs[0]).toMatchObject({ status: "stopped", error: expect.stringContaining("重启") });
    k.works.stop(1); await k.works.wait(1);
  });

  it("副本或项目被手动删了，也能丢弃掉这条记录", async () => {
    const k = setup();
    await k.works.create({ task: "write a.txt=two", agents: ["cc", "cx"], source: "admin" });
    const w = await k.works.wait(1);
    fs.rmSync(w.runs[0].dir, { recursive: true });
    await k.works.drop(1, "cc");
    expect(sh(k.repo, "branch", "--list", "kagura/1-cc")).toBe("");
    fs.rmSync(w.runs[1].dir, { recursive: true }); fs.rmSync(k.repo, { recursive: true });
    await k.works.drop(1, "cx");
    k.works.remove(1);
  });

  it("和检出在同一秒改的、大小没变的文件也算改动", async () => {
    const k = setup();
    const w = await k.works.prepare({ task: "x", agents: ["cc"], source: "admin" });
    const f = path.join(w.runs[0].dir, "a.txt"), idx = sh(w.runs[0].dir, "rev-parse", "--git-path", "index"), t = 1_700_000_000;
    fs.utimesSync(f, t, t); sh(w.runs[0].dir, "update-index", "--refresh"); fs.utimesSync(idx, t, t);
    fs.writeFileSync(f, "two\n"); fs.utimesSync(f, t, t);
    expect((await k.works.measure(1, "cc")).files.length).toBe(1);
  });

  it("自动批准只认副本里面的真实位置：.git、符号链接、带命令的都不算", () => {
    const root = tmpdir("in"), out = tmpdir("out");
    fs.symlinkSync(out, path.join(root, "link")); fs.symlinkSync(path.join(out, "none"), path.join(root, "dangling"));
    const t = (p: string, o: any = {}) => editsInside({ kind: "edit", rawInput: {}, content: [], locations: [{ path: p }], ...o }, root);
    expect(t(path.join(root, "x/y/z.txt"))).toBe(true);
    expect(t("rel.txt")).toBe(true);
    for (const p of [path.join(out, "a"), path.join(root, "../a"), path.join(root, "link/a"), path.join(root, "dangling"), path.join(root, ".git"), path.join(root, ".GIT/hooks/x"), root]) expect(t(p), p).toBe(false);
    expect(t(path.join(root, "a"), { kind: "execute" })).toBe(false);
    expect(t(path.join(root, "a"), { rawInput: { command: "rm" } })).toBe(false);
    expect(t(path.join(root, "a"), { content: [{ type: "diff", path: path.join(out, "b") }] })).toBe(false);
    expect(editsInside({ kind: "edit", rawInput: {}, content: [], locations: [] }, root)).toBe(false);
  });
});

describe("待办交给外部 agent", () => {
  function withTasks(x: any = {}) {
    const k = setup(x);
    const said: string[] = [];
    const q: TaskQueue = new TaskQueue(path.join(k.root, "t.sqlite"), k.reg, {
      run: (r) => k.rt.run(r), report: async (a, _o, t) => { said.push(`${a}|${t}`); return "ok"; }, reset: (a, s) => k.rt.store(a).reset(s),
      prepare: async (t) => (await k.works.prepare({ title: t.title, task: t.detail, agents: [t.worker!], source: "task" })).id,
      summary: async (t) => { await k.works.settle(t.work!, t.worker!); const w = k.works.get(t.work!)!; return `${k.works.changes(w.runs[0])}\n${k.works.howto(w)}`; },
    });
    return { ...k, q, said };
  }
  it("在单独的副本里做，主人不在时命令直接跳过、不吵人；汇报带上改了多少和怎么合并", async () => {
    const k = withTasks();
    k.works.quiet = () => true;
    const t = k.q.add({ agent: "main", worker: "cc", title: "改 a", detail: "write a.txt=two then-sh" });
    k.q.runNow(t.id); await k.q.idle();
    const r = k.q.get(t.id)!;
    expect(r).toMatchObject({ status: "done", work: 1 });
    expect(r.result).toContain("有 1 个操作因为你不在");
    expect(r.result).toContain("npm test");
    expect(r.result).toContain("改了 1 个文件（+1 −1）");
    expect(r.result).toContain("/merge 1 ");
    expect(r.tokens_out).toBe(20);
    expect(k.ap.list()).toEqual([]);
    k.q.setSettings({ report_at: "", window: "01:00-01:01" });
    await k.q.report(new Date(2026, 0, 1, 12).getTime() / 1000);
    expect(k.said[0]).toMatch(/^main\|「改 a」做完了/);
    expect(read(k.repo, "a.txt")).toBe("one\n");
  });
  it("设成都不问的，夜里命令也跑", async () => {
    const k = withTasks({ auto: "all" });
    k.works.quiet = () => true;
    const t = k.q.add({ agent: "main", worker: "cc", title: "x", detail: "write a.txt=two then-sh" });
    k.q.runNow(t.id); await k.q.idle();
    expect(k.q.get(t.id)!.result).not.toContain("因为你不在");
  });
  it("只能记在自己的 agent 名下；task_add 只给有权限的列出来", async () => {
    const k = withTasks();
    expect(() => k.q.add({ agent: "cc", title: "x", detail: "x" })).toThrow("自己的 agent 名下");
    expect(() => k.q.add({ agent: "main", worker: "mio", title: "x", detail: "x" })).toThrow("没有外部 agent");
    const scope: any = { trusted: true, kind: "main", purpose: "chat", channel: "webchat" };
    const add = () => taskTools(k.q, k.reg)(scope, k.reg.get("main")!)[0];
    expect(add().description).not.toContain("worker");
    expect(((await add().execute("1", { title: "x", detail: "x", worker: "cc" })) as any).content[0].text).toContain("不能交给 cc");
    k.reg.update("main", { a2a: { allow: ["cc"] } });
    expect(add().description).toContain("cc（CC");
    await add().execute("1", { title: "x", detail: "x", worker: "cc" });
    expect(k.q.list()[0].worker).toBe("cc");
  });
});

describe("派活和 IM", () => {
  it("一次派给两个比着做，都做完了结果一起交回来；主人在 IM 里合并", async () => {
    const k = setup();
    const a2a = new A2A(path.join(k.root, "sys.sqlite"), k.rt, k.reg, { enabled: true, maxHops: 3, perPairPerMin: 10 });
    a2a.works = k.works;
    k.rt.addTools(a2a.tools());
    k.reg.update("main", { a2a: { allow: ["cc", "cx"] } });
    k.fake.queue.push({ text: "", tool_calls: [{ name: "external_task", args: { agent: "cc, cx", task: "write a.txt=two" } }], then: "安排了" } as any, "都做完了");
    const said: string[] = [];
    a2a.announce = async (_s, t) => { said.push(t); };
    await k.rt.run({ agentId: "main", sessionKey: "main:feishu:c", kind: "chat", channel: "feishu", trusted: true, origin: "feishu:a:c", text: "让它们比一下" });
    await until(() => said.length);
    const got = JSON.stringify(k.fake.calls.at(-1));
    expect(got).toContain("【1-1 CC】"); expect(got).toContain("【1-2 CX】"); expect(got).toContain("不能替主人合并");
    const cmd = (text: string, owner = true) => runCommand(text, { owner, agentId: "main", sessionKey: "main:feishu:c" } as any, { agents: k.reg, rt: k.rt, works: () => k.works, version: "t" } as any);
    expect(await cmd("/merge 1-2", false)).not.toContain("合并进");
    expect(read(k.repo, "a.txt")).toBe("one\n");
    expect(await cmd("/merge")).toContain("1-2 CX：改了 1 个文件");
    expect(await cmd("/merge 1")).toContain("说清楚是哪一份");
    expect(await cmd("/merge 1-2")).toContain("合并进 main");
    expect(await cmd("/drop 1")).toContain("丢弃了");
    expect(read(k.repo, "a.txt")).toBe("two\n");
  });
});

describe("用量、限额、账号", () => {
  it("每轮的 token 和费用记下来（费用取差值），限额查得到；额度用完说清楚", async () => {
    const k = setup();
    const run = (text: string) => k.rt.run({ agentId: "cc", sessionKey: "cc:webchat:1", kind: "chat", channel: "webchat", text });
    k.reg.update("cc", { external: { ...k.reg.get("cc")!.external!, auto: "all" } });
    for (const v of ["1", "2"]) { const p = run(`write z.txt=${v}`); const a = await until(() => k.ap.list()[0]); k.ap.answer(a.id, "once"); await p; }     // auto 只管外部任务的副本，直接聊照样问
    expect(k.rt.store("cc").externalUsage(1)).toEqual({ turns: 2, input: 220, output: 40, usd: 1 });
    expect((await k.ext.quota("cc"))!.pools[0].meters[0].usedPercent).toBe(42.4);
    await expect(run("overquota")).rejects.toThrow("CC 的额度用完了");
  });
  it("单独的账号用单独的配置目录；名字不许带路径", async () => {
    const k = setup();
    const ext = new ExternalAgents(new Catalog(tmpdir(), fetch), k.ap, { version: "t", accountsDir: path.join(k.root, "external_accounts") });
    opened.push(ext);
    const a = k.reg.update("cc", { external: { ...k.reg.get("cc")!.external!, registry_id: "codex-acp", account: "work" } });
    const spec = await ext.terminalSpec(a);
    expect(spec.env.CODEX_HOME).toBe(path.join(k.root, "external_accounts", "codex-acp", "work"));
    expect(fs.existsSync(spec.env.CODEX_HOME)).toBe(true);
    expect(() => k.reg.update("cc", { external: { ...a.external!, account: "../x" } })).toThrow("账号名");
  });
});

describe("终端", () => {
  it("后来打开的看得到前面的输出；结束有说明；用终端接的不能聊、不能派活", async () => {
    const k = setup({ terminal: true });
    const wrote: string[] = []; let data: any, exit: any, opts: any;
    const T = new Terminals(new Catalog(tmpdir(), fetch), async () => ({ spawn: (_f: string, _a: string[], o: any) => { opts = o; return { pid: 0, onData: (f: any) => { data = f; }, onExit: (f: any) => { exit = f; }, write: (s: string) => wrote.push(s), resize: () => {}, kill: () => {} }; } }));
    const t = await T.open("cc", "CC", await k.ext.terminalSpec(k.reg.get("cc")!));
    expect(opts).toMatchObject({ useConptyDll: true, cwd: k.repo });
    data("hello");
    const got: any[] = [];
    T.watch(t.id, (s) => got.push(s));
    data(" world"); T.write(t.id, "ls\r"); exit({ exitCode: 0 });
    expect(got[0] + got[1]).toBe("hello world"); expect(got.at(-1)).toBeNull(); expect(wrote).toEqual(["ls\r"]);
    await expect(T.open("cc", "x", { command: "no-such-xyz", args: [], env: {}, cwd: k.repo })).rejects.toThrow("找不到 no-such-xyz");
    await expect(k.rt.run({ agentId: "cc", sessionKey: "cc:webchat:1", kind: "chat", channel: "webchat", text: "x" })).rejects.toThrow("终端方式");
    await expect(k.works.create({ task: "x", agents: ["cc"], source: "admin" })).rejects.toThrow("终端方式");
  });
});

it("主人正在解冲突时点了合并：拒绝，主人解了一半的内容和合并状态都还在", async () => {
  const k = setup();
  await k.works.create({ task: "write new.txt=x", agents: ["cc"], source: "admin" });
  await k.works.wait(1);
  sh(k.repo, "checkout", "-qb", "feature"); fs.writeFileSync(path.join(k.repo, "a.txt"), "feature\n"); sh(k.repo, "commit", "-qam", "f");
  sh(k.repo, "checkout", "-q", "main"); fs.writeFileSync(path.join(k.repo, "a.txt"), "main\n"); sh(k.repo, "commit", "-qam", "m");
  expect(() => sh(k.repo, "merge", "feature")).toThrow();
  fs.writeFileSync(path.join(k.repo, "a.txt"), "主人手工解好的内容\n");
  await expect(k.works.merge(1, "cc", "main")).rejects.toThrow(/主目录.*没做完/);
  expect(read(k.repo, "a.txt")).toBe("主人手工解好的内容\n");
  expect(fs.existsSync(path.join(k.repo, ".git/MERGE_HEAD"))).toBe(true);
  sh(k.repo, "commit", "-qam", "解完了");
  expect((await k.works.merge(1, "cc", "main")).text).toContain("合并进 main 了");
});

it("外部 agent 正干着活时发 /reset：做完之后下一句是新会话", async () => {
  const k = setup();
  const key = "cc:feishu:oc1", say = (text: string) => k.rt.run({ agentId: "cc", sessionKey: key, kind: "chat", channel: "webchat", text } as any);
  const p = say("write a.txt=two");
  const a = await until(() => k.ap.list()[0]);
  k.rt.store("cc").reset(key);
  k.ap.answer(a.id, "once"); await p;
  expect(JSON.parse((await say("你好")).text).n).toBe(1);
});

it.skipIf(process.platform === "win32")("看改动时不跑仓库配置里的 core.fsmonitor 命令（和钩子一样，外部 agent 改得到）", async () => {
  const k = setup(), d = tmpdir("m"), mark = path.join(d, "ran"), sc = path.join(d, "fs.sh");
  fs.writeFileSync(sc, `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
  await k.works.wait(1);
  sh(k.repo, "config", "core.fsmonitor", sc);
  await k.works.measure(1, "cc");
  expect(fs.existsSync(mark)).toBe(false);
});

it("编号撞上以前留下的副本（换了数据目录、导入旧备份）：拒绝，旧副本里没合并的改动还在；再来一次换个编号就好", async () => {
  const k = setup();
  await k.works.create({ task: "write keep.txt=precious", agents: ["cc"], source: "admin" });
  const old = (await k.works.wait(1)).runs[0];
  const again = new Works(new DatabaseSync(":memory:"), k.reg, k.host, k.root, k.wtRoot);
  await expect(again.create({ task: "write b.txt=1", agents: ["cc"], source: "admin" })).rejects.toThrow();
  expect(read(old.dir, "keep.txt")).toBe("precious\n");
  expect(sh(k.repo, "branch", "--list", old.branch)).toContain(old.branch);
  expect((await again.create({ task: "write b.txt=1", agents: ["cc"], source: "admin" })).id).toBe(2);
  await again.wait(2);
});

describe("副本里它自己又建了一个 git 仓库（git 只记一个指针，删掉副本内容就没了）", () => {
  const work = async (commit: boolean) => {
    const k = setup();
    await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
    const r = (await k.works.wait(1)).runs[0], app = path.join(r.dir, "app 目录");
    fs.mkdirSync(app); fs.writeFileSync(path.join(app, "x.txt"), "x"); sh(app, "init", "-q");
    if (commit) { sh(app, "add", "-A"); sh(app, "commit", "-qm", "i"); }
    return { ...k, r, app };
  };
  it.each([["提交过", true], ["还没提交过", false]])("%s：看得到、不给合并并说清楚；去掉里面的 .git 就能合", async (_n, commit) => {
    const k = await work(commit);
    expect((await k.works.measure(1, "cc")).files.map((f) => f.path.replace(/\/$/, "")).sort()).toEqual(["a.txt", "app 目录"]);
    await expect(k.works.merge(1, "cc", "main")).rejects.toThrow(/app 目录.*git 仓库/);
    expect(read(k.repo, "a.txt")).toBe("one\n");
    expect(read(k.app, "x.txt")).toBe("x");
    fs.rmSync(path.join(k.app, ".git"), { recursive: true });
    await k.works.merge(1, "cc", "main");
    expect(read(k.repo, "app 目录", "x.txt")).toBe("x");
  });
  it("它自己 git add 过也一样；项目本来就有的子模块不拦", async () => {
    const k = await work(true);
    sh(k.r.dir, "add", "-A"); sh(k.r.dir, "commit", "-qm", "w");
    await expect(k.works.merge(1, "cc", "main")).rejects.toThrow(/git 仓库/);
    fs.writeFileSync(path.join(k.r.dir, ".gitmodules"), '[submodule "x"]\n\tpath = app 目录\n\turl = https://example.com/x\n');
    expect((await k.works.merge(1, "cc", "main")).text).toContain("合并进 main 了");
  });
  it.each([["提交过", true], ["还没提交过", false]])("%s：丢弃时存不下来，副本就留着并告诉主人在哪；记录能清掉", async (_n, commit) => {
    const k = await work(commit);
    expect((await k.works.drop(1, "cc")).text).toContain(k.r.dir);
    expect(read(k.app, "x.txt")).toBe("x");
    expect(k.works.holds("cc")).toBe(false);
    k.works.remove(1);
  });
});

it("项目目录被删（或换成了别的）、副本还在：能丢弃，副本留着并说在哪", async () => {
  for (const recreate of [false, true]) {
    const k = setup();
    await k.works.create({ task: "write a.txt=two", agents: ["cc"], source: "admin" });
    const r = (await k.works.wait(1)).runs[0];
    fs.rmSync(k.repo, { recursive: true });
    if (recreate) { fs.mkdirSync(k.repo); sh(k.repo, "init", "-q"); }
    expect((await k.works.drop(1, "cc")).text).toContain(r.dir);
    expect(read(r.dir, "a.txt")).toBe("two\n");
    expect(k.works.holds("cc")).toBe(false);
    k.works.remove(1);
  }
});
