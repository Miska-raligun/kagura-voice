// 外部任务用到的 git 操作：开 worktree、看改动、合并、丢弃。只调本机的 git，不联网、不推送、不跑仓库里的钩子
// （外部 agent 改得到钩子文件，替主人合并时不能把它们带起来跑）。
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { distroOf, toHost, toWsl, wslEnv } from "./wsl.ts";

export interface FileStat { path: string; add: number; del: number; binary: boolean }
export interface GitResult { code: number; out: string; err: string }

const SAFE = ["-c", "core.hooksPath=" + path.join(os.tmpdir(), "kagura-no-hooks"), "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "core.longpaths=true", "-c", "core.quotepath=false"];
const TIMEOUT = 3 * 60_000;

let bin = "";
/** git 在哪。Windows 上装过但没进 PATH（或者装完还没重启 Kagura）的，去常见位置找 */
export function gitBin(): string {
  if (bin) return bin;
  if (process.platform !== "win32") return (bin = "git");
  const dirs = [...(process.env.PATH ?? "").split(path.delimiter), ...[process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs")].filter(Boolean).map((d) => path.join(d!, "Git", "cmd"))];
  const hit = dirs.map((d) => path.join(d, "git.exe")).find((f) => fs.existsSync(f));
  if (hit) bin = hit;                    // 没找到不记住：可能一会儿就装上了
  return hit ?? "git";
}
/** 实际怎么起 git。项目在 WSL 里的用 WSL 里的 git：Windows 的 git 去碰那边的文件会报「不是你的目录」，换行、可执行位、符号链接也都不对 */
export function gitSpawn(cwd: string, args: string[], env: Record<string, string>, base: Record<string, string>) {
  const d = distroOf(cwd), own = { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...env };
  if (!d) return { file: gitBin(), args: [...SAFE, ...args], cwd, env: { ...base, ...own } };
  const abs = (s: string) => (/^[a-zA-Z]:[\\/]/.test(s) || distroOf(s) ? toWsl(s) : s);
  const safe = SAFE.map((s) => (s.startsWith("core.hooksPath=") ? "core.hooksPath=/nonexistent/kagura-no-hooks" : s));
  return { file: "wsl.exe", args: ["-d", d, "--cd", toWsl(cwd), "-e", "git", ...safe, ...args.map((a, i) => (args[i - 1] === "-m" ? a : abs(a)))], cwd: os.homedir(),
    env: wslEnv(Object.fromEntries(Object.entries(own).map(([k, v]) => [k, abs(v)])), base) };
}
/** git 打印出来的绝对路径 → 这边认得的 */
const fromGit = (cwd: string, p: string) => { const d = distroOf(cwd); return path.resolve(cwd, d ? toHost(p, d) : p); };
export function gitRaw(cwd: string, args: string[], env: Record<string, string> = {}, maxBuffer = 64 * 1024 * 1024): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const s = gitSpawn(cwd, args, env, process.env as Record<string, string>), wsl = s.file === "wsl.exe";
    execFile(s.file, s.args, { cwd: s.cwd, timeout: TIMEOUT, maxBuffer, windowsHide: true, encoding: "utf8", env: s.env }, (e: any, out, err) => {
      if (wsl && e && /execvpe/i.test(`${out}${err}`)) return reject(new Error(`WSL 的 ${distroOf(cwd)} 里没装 git，在里面装好再试`));
      if (e?.code === "ENOENT") return reject(new Error(fs.existsSync(cwd) ? "这台电脑上没装 git（git-scm.com），装好再试" : `没有这个目录：${cwd}`));
      if (e && typeof e.code !== "number") return reject(new Error(e.killed ? "git 太久没反应，停了" : `git 出错：${e.message.slice(0, 300)}`));
      resolve({ code: e ? e.code : 0, out: String(out), err: String(err) });
    });
  });
}
export async function git(cwd: string, args: string[], env?: Record<string, string>): Promise<string> {
  const r = await gitRaw(cwd, args, env);
  if (r.code) throw new Error(`git ${args[0]} 失败：${(r.err || r.out).trim().slice(0, 400)}`);
  return r.out.trimEnd();
}

/** 所在的 git 仓库根目录；不是仓库返回 "" */
export async function repoRoot(dir: string): Promise<string> {
  const r = await gitRaw(dir, ["rev-parse", "--show-toplevel"]);
  return r.code ? "" : fromGit(dir, r.out.trim());
}
/** 当前分支名；游离状态返回 "" */
export const currentBranch = async (repo: string) => (await gitRaw(repo, ["symbolic-ref", "--short", "-q", "HEAD"])).out.trim();

/** 没设过名字的电脑也能提交 */
async function identity(repo: string): Promise<string[]> {
  const r = await gitRaw(repo, ["config", "user.email"]);
  return r.out.trim() ? [] : ["-c", "user.name=Kagura", "-c", "user.email=kagura@localhost"];
}

/**
 * 副本里不属于这个项目的 git 仓库（外部 agent 自己 git init / clone 的）。git 只会记一个指向它的指针，内容带不走；
 * 还没提交过的（unborn）连指针都记不了，git add 会直接失败。写在 .gitmodules 里的是正经子模块，不算
 */
export async function nested(wt: string): Promise<{ path: string; unborn: boolean }[]> {
  const own = new Set((await gitRaw(wt, ["config", "-z", "-f", ".gitmodules", "--get-regexp", "\\.path$"])).out.split("\0").filter(Boolean).map((l) => l.slice(l.indexOf("\n") + 1)));
  // 没跟踪的里面，以 / 结尾的就是另一个仓库；已经 add 过的是 160000 那种条目
  const loose = (await git(wt, ["ls-files", "-o", "--exclude-standard", "-z"])).split("\0").filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1));
  const added = (await git(wt, ["ls-files", "-s", "-z"])).split("\0").filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1));
  const out = [];
  for (const p of new Set([...loose, ...added])) {
    const dir = path.join(wt, p);
    if (!own.has(p) && fs.existsSync(path.join(dir, ".git"))) out.push({ path: p, unborn: !!(await gitRaw(dir, ["rev-parse", "-q", "--verify", "HEAD"])).code });
  }
  return out;
}

/** 工作目录现在的样子（含没提交的、新建的，不含 .gitignore 掉的）存成一个 tree。用临时索引，不动它自己的暂存区 */
export async function snapshot(wt: string): Promise<string> {
  const idx = path.join(os.tmpdir(), `kagura-idx-${crypto.randomUUID()}`);
  try {
    const own = fromGit(wt, await git(wt, ["rev-parse", "--git-path", "index"]));
    if (fs.existsSync(own)) {
      fs.copyFileSync(own, idx);
      // 索引的修改时间要带过去：git 靠它认出「和检出在同一秒、大小没变」的文件要比内容，时间变新了就会漏掉这种改动
      const t = Math.floor(fs.statSync(own).mtimeMs / 1000);
      fs.utimesSync(idx, t, t);
    }
    const skip = (await nested(wt)).filter((n) => n.unborn).map((n) => `:(exclude,top,literal)${n.path}`);
    await git(wt, ["add", "-A", ...(skip.length ? ["--", ".", ...skip] : [])], { GIT_INDEX_FILE: idx });
    return await git(wt, ["write-tree"], { GIT_INDEX_FILE: idx });
  } finally { fs.rmSync(idx, { force: true }); fs.rmSync(`${idx}.lock`, { force: true }); }
}

export async function stat(repo: string, base: string, tree: string): Promise<FileStat[]> {
  const out = await git(repo, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", base, tree]);
  return out.split("\0").filter(Boolean).map((l) => {
    const [a, d, ...p] = l.split("\t");
    return { path: p.join("\t"), add: Number(a) || 0, del: Number(d) || 0, binary: a === "-" };
  });
}
const PATCH_MAX = 300_000;
export async function patch(repo: string, base: string, tree: string, file: string): Promise<string> {
  const out = await git(repo, ["diff", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", base, tree, "--", `:(top,literal)${file}`]);
  return out.length > PATCH_MAX ? `${out.slice(0, PATCH_MAX)}\n…（太长，后面的没显示）` : out;
}

/** 把现在的样子提交成一个 commit（接在它自己的 HEAD 后面）；没有没提交的改动就是 HEAD */
export async function commitAll(wt: string, message: string): Promise<string> {
  const tree = await snapshot(wt);
  const head = await git(wt, ["rev-parse", "HEAD"]);
  if (await git(wt, ["rev-parse", "HEAD^{tree}"]) === tree) return head;
  return await git(wt, [...(await identity(wt)), "commit-tree", tree, "-p", head, "-m", message]);
}

export class ConflictError extends Error { constructor(readonly files: string[]) { super(`和主目录现在的内容冲突：${files.slice(0, 10).join("、")}${files.length > 10 ? ` 等 ${files.length} 个文件` : ""}`); } }

/** 合并进主目录现在检出的分支。有冲突就不动主目录，抛 ConflictError */
export async function merge(repo: string, commit: string, message: string): Promise<string> {
  // 主人自己的合并 / 变基 / 摘取做到一半：后面的 git merge 会失败，再按「冲突了」去 merge --abort，撤掉的就是主人的
  if ((await gitRaw(repo, ["ls-files", "-u"])).out.trim() || !(await gitRaw(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"])).code) {
    throw new Error("主目录里有一次合并（或变基）还没做完，先弄完或者撤掉再来");
  }
  const id = await identity(repo);
  const t = await gitRaw(repo, ["merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", commit]);
  if (t.code === 1) throw new ConflictError([...new Set(t.out.split("\n").slice(1).map((l) => l.trim()).filter(Boolean))]);
  if (t.code > 1) {
    // 老版本 git（2.38 以前）没有「先试一下」：主目录干净才敢真合，冲突了能完整退回去
    if (await git(repo, ["status", "--porcelain", "--untracked-files=no"])) throw new Error("主目录里有没提交的改动，先提交或收起来再合并（或者把 git 升级到 2.38 以上）");
  }
  const r = await gitRaw(repo, [...id, "merge", "--no-ff", "--no-edit", "-m", message, commit]);
  if (r.code) {
    const files = (await gitRaw(repo, ["diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
    if (files.length) { await gitRaw(repo, ["merge", "--abort"]); throw new ConflictError(files); }
    // 主目录里有没提交的改动会被盖掉：git 自己会拒绝，什么都没动
    const msg = (r.err || r.out).trim();
    throw new Error(/would be overwritten|local changes/i.test(msg) ? `主目录里有没提交的改动和这次的撞上了，先提交或收起来再合并：\n${msg.slice(0, 400)}` : `合并失败：${msg.slice(0, 400)}`);
  }
  return await git(repo, ["rev-parse", "HEAD"]);
}

export async function addWorktree(repo: string, dir: string, branch: string, base: string) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo, ["worktree", "add", "-b", branch, dir, base]);
}
/**
 * 副本里的 .git 文件指回主仓库，默认写的是绝对路径（C:/…），WSL 里的 git 认不出来；改成相对的两边都认（老版本 git 也支持读）。
 * 副本要和项目在同一个盘
 */
export function relativeGitLink(dir: string) {
  const f = path.join(dir, ".git"), to = /^gitdir: (.+)$/m.exec(fs.readFileSync(f, "utf8"))?.[1].trim();
  if (to && path.isAbsolute(to)) fs.writeFileSync(f, `gitdir: ${path.relative(dir, to).split(path.sep).join("/")}\n`);
}
/** 删掉工作目录和分支。dir 必须在 root 下面（免得记录坏了删错地方） */
export async function removeWorktree(repo: string, dir: string, branch: string, root: string) {
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`不在外部任务的目录里，不删：${dir}`);
  if (fs.existsSync(dir)) {
    const r = await gitRaw(repo, ["worktree", "remove", "--force", dir]);
    if (r.code && fs.existsSync(dir)) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
      catch (e: any) { throw new Error(`删不掉 ${dir}（可能还有程序开着里面的文件）：${e.message}`); }
    }
  }
  await gitRaw(repo, ["worktree", "prune"]);
  await gitRaw(repo, ["branch", "-D", branch]);
}
