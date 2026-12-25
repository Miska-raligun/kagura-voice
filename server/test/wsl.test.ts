import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { makeRuntime, tmpdir } from "./helpers.ts";
import { ExternalAgents, LIMITS } from "../src/agent/external/host.ts";
import { Catalog, parseRegistry } from "../src/agent/external/catalog.ts";
import { Approvals } from "../src/agent/external/approvals.ts";
import { addWorktree, commitAll, git, gitRaw, gitSpawn, relativeGitLink, removeWorktree } from "../src/agent/external/git.ts";
import { distroOf, insideWsl, toHost, toWsl, wslCommand, wslHome } from "../src/agent/external/wsl.ts";

const FAKE = path.resolve(import.meta.dirname, "fixtures/fake-acp.mjs");
const PATH0 = process.env.PATH, HOME0 = process.env.HOME, limits = { ...LIMITS };
let bin: string, home: string;
const exts: ExternalAgents[] = [];
/** 假的 wsl.exe：和真的一样只带 WSLENV 列出的变量，SHELL / HOME / PATH 用 WSL 自己的 */
beforeEach(() => {
  bin = tmpdir("bin"); home = tmpdir("home");
  fs.writeFileSync(path.join(home, ".bashrc"), `echo 欢迎; export PATH=${home}/nodebin:$PATH\n`);
  fs.writeFileSync(path.join(home, ".bash_profile"), ". ~/.bashrc\n");
  const js = `#!${process.execPath}
const { spawnSync } = require("child_process"); const a = process.argv.slice(2); let cwd = ${JSON.stringify(home)}, cmd = [];
for (let i = 0; i < a.length; i++) { if (a[i] === "-d") i++; else if (a[i] === "--cd") cwd = a[++i]; else if (a[i] === "-e") { cmd = a.slice(i + 1); break; } }
const env = { HOME: ${JSON.stringify(home)}, SHELL: "/bin/bash", PATH: "/usr/bin:/bin" };
for (const n of (process.env.WSLENV || "").split(":")) { const k = n.split("/")[0]; if (k && process.env[k] !== undefined) env[k] = process.env[k]; }
const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, stdio: "inherit" }); process.exit(r.status ?? 1);`;
  for (const n of ["wsl", "wsl.exe"]) fs.writeFileSync(path.join(bin, n), js, { mode: 0o755 });
  process.env.PATH = `${bin}:${PATH0}`;
});
afterEach(() => { process.env.PATH = PATH0; process.env.HOME = HOME0; Object.assign(LIMITS, limits); for (const e of exts.splice(0)) e.stopAll(); });
const until = async (f: () => unknown) => { for (let i = 0; i < 500; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 10)); } throw new Error("等太久"); };
/** npx 换成假的：先「下载」（写一行记录），再跑假 agent */
function npx(dir: string, body: string) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "npx"), `#!/bin/sh\necho "$@" >> ${home}/npx.log\n${body}\n`, { mode: 0o755 }); }
const calls = () => { try { return fs.readFileSync(path.join(home, "npx.log"), "utf8").trim().split("\n"); } catch { return []; } };
function setup(x: any) {
  const k = makeRuntime(), cwd = tmpdir("proj"), cat = tmpdir("cat");
  const make = () => { const e = new ExternalAgents(new Catalog(cat, fetch), new Approvals(), { version: "t", proxy: () => "http://127.0.0.1:7890" }); exts.push(e); k.rt.external = e; return e; };
  k.reg.create("cc", { name: "CC", external: { registry_id: "claude-acp", launch: { npx: { package: "pkg@1" } }, env: { FAKE_STATE: path.join(tmpdir("st"), "s.json"), MY_KEY: "a'b $x \"q\"" }, cwd, ...x } as any });
  const run = async () => JSON.parse((await k.rt.run({ agentId: "cc", sessionKey: "cc:webchat:1", kind: "chat", channel: "webchat", text: "你好" })).text);
  return { ...k, cwd, make, ext: make(), run };
}
const START = `case "$1 $2" in "-y -p") exit 0;; esac\nexec ${process.execPath} ${FAKE}`;

describe("第一次用：下载和启动分开", () => {
  it("先下载再启动，看得到进度；下载不占启动的时限；下载过就不再单独下载", async () => {
    npx(bin, `case "$1 $2" in "-y -p") sleep 1.3; exit 0;; esac\nexec ${process.execPath} ${FAKE}`);
    const k = setup({});
    const p = k.run(), seen = new Set<string>();
    const t = setInterval(() => seen.add(k.ext.info("cc").stage), 20);
    LIMITS.initMs = 1200;
    await p; clearInterval(t);
    expect([...seen].some((s) => s.includes("正在下载") && s.includes("1 秒"))).toBe(true);
    expect(k.ext.info("cc")).toMatchObject({ state: "running", stage: "" });
    k.ext.stopAll(); LIMITS.initMs = 60_000;
    k.make(); await k.run();
    expect(calls()).toEqual(["-y -p pkg@1 node --version", "-y pkg@1", "-y pkg@1"]);
  });
  it("下载失败说清楚；下载时能停，停了不算出错，也不会自己又冒出来", async () => {
    npx(bin, "echo 'npm error ENOTFOUND registry' >&2; exit 1");
    const k = setup({});
    await expect(k.run()).rejects.toThrow(/下载没成功[\s\S]*ENOTFOUND/);
    npx(bin, "sleep 30");
    const p = k.run().catch((e) => e.message);
    await until(() => k.ext.info("cc").stage.includes("正在下载"));
    k.ext.stop("cc");
    expect(await p).toContain("已停止");
    expect(k.ext.info("cc")).toMatchObject({ state: "stopped", error: "" });
  });
});

describe("在 WSL 里跑", () => {
  it("路径换算", () => {
    for (const [w, l] of [["D:\\code\\a b", "/mnt/d/code/a b"], ["C:\\", "/mnt/c"], ["\\\\wsl.localhost\\Ubuntu\\home\\u\\x", "/home/u/x"]]) expect(toWsl(w)).toBe(l);
    expect(toWsl("\\\\wsl$\\Ubuntu\\home")).toBe("/home");
    expect(toHost("/mnt/d/code/x", "Ubuntu")).toBe("D:\\code\\x");
    expect(toHost("/home/u/x", "Ubuntu")).toBe("\\\\wsl.localhost\\Ubuntu\\home\\u\\x");
    expect(toHost("D:\\x", "Ubuntu")).toBe("D:\\x");
    expect([distroOf("\\\\wsl.localhost\\Ubuntu-22.04\\home"), distroOf("D:\\x"), distroOf("\\\\nas\\x")]).toEqual(["Ubuntu-22.04", "", ""]);
  });
  it("过一遍主人的登录 shell（nvm 的 node 找得到）；环境变量带得过去、代理不带；密钥不上命令行", async () => {
    npx(path.join(home, "nodebin"), START);
    const k = setup({ wsl: "Ubuntu" });
    const a = await k.run();
    expect(a).toMatchObject({ cwd: k.cwd, key: "a'b $x \"q\"", mode: "default" });
    expect(calls()).toEqual(["-y -p pkg@1 node --version", "-y pkg@1"]);
    const c = wslCommand("Ubuntu", "D:\\p", "npx", ["-y", "x"], { K: "secret" }, { WSLENV: "A/u" });
    expect(c.args.join(" ")).not.toContain("secret");
    expect(c.env.WSLENV).toMatch(/^A\/u:K\/u:/);
    expect(c.env.WSLENV).not.toContain("PROXY");
  });
  it("WSL 里没装 Node（或者只有 Windows 的）：说清楚缺什么", async () => {
    const only = tmpdir("only");
    fs.symlinkSync("/bin/sh", path.join(only, "sh"));
    fs.writeFileSync(path.join(home, ".bash_profile"), `export PATH=${only}\n`);
    await expect(setup({ wsl: "Ubuntu" }).run()).rejects.toThrow("WSL 的 Ubuntu 里没装 Node.js");
  });
  it("改的文件在不在副本里：在 WSL 里解析符号链接", async () => {
    const root = tmpdir("wt"), out = tmpdir("out");
    fs.symlinkSync(out, path.join(root, "link"));
    const ok = (...p: string[]) => insideWsl("Ubuntu", root, p);
    expect(await ok("a.ts", path.join(root, "new/b.ts"))).toBe(true);
    for (const p of ["link/x", "../x", ".git/hooks/pre-commit", root, "/etc/passwd"]) expect(await ok("a.ts", p), p).toBe(false);
    process.env.PATH = "/nonexistent";
    expect(await ok("a.ts")).toBe(false);
  });
  it("项目在 WSL 里：用 WSL 里的 git", async () => {
    const repo = tmpdir("repo"), unc = `\\\\wsl.localhost\\Ubuntu${repo.replace(/\//g, "\\")}`;
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    fs.writeFileSync(path.join(repo, "a"), "1");
    await git(unc, ["add", "-A"]);
    await git(unc, ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "-m", "C:\\不是路径 \"引号\"\n第二行 $HOME"]);
    expect(await git(repo, ["log", "--format=%B"])).toBe("C:\\不是路径 \"引号\"\n第二行 $HOME");
    expect((await gitRaw(unc, ["rev-parse", "HEAD^{tree}"])).code).toBe(0);
    const s = gitSpawn(unc, ["worktree", "add", `${unc}-w`], { GIT_INDEX_FILE: "C:\\t\\i" }, {});
    expect(s.args.at(-1)).toBe(`${repo}-w`);
    expect(s.env.GIT_INDEX_FILE).toBe("/mnt/c/t/i");
    expect(await wslHome("Ubuntu")).toBe(home);
  });
  it("Windows 盘上的项目：副本的 .git 换成相对路径，照样能看改动、提交、删除", async () => {
    const top = tmpdir("disk"), repo = path.join(top, "p"), dir = path.join(top, "wt", "p", "1-cc");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    await git(repo, ["-c", "user.name=x", "-c", "user.email=x@x", "commit", "--allow-empty", "-m", "x"]);
    await addWorktree(repo, dir, "kagura/1-cc", "HEAD");
    relativeGitLink(dir);
    expect(fs.readFileSync(path.join(dir, ".git"), "utf8")).toBe("gitdir: ../../../p/.git/worktrees/1-cc\n");
    fs.writeFileSync(path.join(dir, "n"), "1");
    expect(await git(dir, ["status", "--porcelain"])).toBe("?? n");
    expect(await commitAll(dir, "m")).toMatch(/^[0-9a-f]{40}$/);
    await removeWorktree(repo, dir, "kagura/1-cc", path.join(top, "wt"));
    expect(fs.existsSync(dir)).toBe(false);
    expect(await git(repo, ["worktree", "list"])).not.toContain("1-cc");
  });
  it("Windows 的注册表条目带上 Linux 版；没有 Windows 版的照旧不列", () => {
    const b = (n: string) => ({ archive: `https://x/${n}.zip`, cmd: "./a" });
    const [a, ...rest] = parseRegistry({ agents: [{ id: "a", distribution: { binary: { "windows-x86_64": b("w"), "linux-x86_64": b("l") } } }, { id: "b", distribution: { binary: { "linux-x86_64": b("l") } } }] }, "windows-x86_64");
    expect(rest).toEqual([]);
    expect([a.launch.binary!.archive, a.launch.linux!.archive]).toEqual(["https://x/w.zip", "https://x/l.zip"]);
  });
});
