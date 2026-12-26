// 外部任务：一件活交给一个或几个外部 agent，各自在单独的 git worktree 里做，互不影响、也不动主目录；做完主人看改动，决定合并还是丢弃。
//
//   新建  从项目现在的提交开 worktree（~/kagura-worktrees/<项目>/<编号>-<agent>，分支 kagura/<编号>-<agent>），每个 agent 一个会话 <agent>:work:<编号>
//   做    就是外部 agent 的普通一轮（会话页看得到过程、能接着聊）；工作目录由 place() 按会话名给出
//   合并  只有主人能点（管理界面 / IM 里主人发 /merge）；不给 agent 做合并工具。先试合并，有冲突不动主目录
//   丢弃  先把它的改动存成一个 commit 再删目录和分支，记下编号：反悔时 git 还没清理就找得回来
//
// 存 system.sqlite 的 works 表。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentInfo, AgentRegistry } from "../registry.ts";
import type { RunRequest, RunResult } from "../runtime.ts";
import { ConflictError, addWorktree, relativeGitLink, commitAll, currentBranch, git, gitRaw, merge, nested, patch, removeWorktree, repoRoot, snapshot, stat, type FileStat } from "./git.ts";
import { validateCwd, type Place } from "./host.ts";
import { distroOf, toHost, wslHome } from "./wsl.ts";

export type RunStatus = "running" | "done" | "failed" | "stopped" | "merged" | "dropped";
export interface WorkRun {
  agent: string; branch: string; dir: string;
  /** 它的工作目录：项目是仓库里的子目录时，worktree 里对应的那个 */
  cwd: string;
  status: RunStatus; result: string; error: string;
  started: number; finished: number | null;
  files: number; add: number; del: number;
  /** 合并后的 commit / 丢弃前存的 commit */
  commit: string;
}
export interface Work {
  id: number; title: string; task: string; repo: string;
  /** 从哪个 commit 开始的、当时在哪个分支 */
  base: string; branch: string;
  /** 新建时主目录里没提交的文件数（副本里没有这些改动） */
  dirty: number;
  origin: string; source: "admin" | "agent" | "task"; created: number;
  runs: WorkRun[];
}
export interface WorkHost {
  run(req: RunRequest): Promise<RunResult>;
  busy(agent: string, session: string): boolean;
  cancel(agent: string, session: string): void;
}
const MAX_AGENTS = 4;
const nowS = () => Date.now() / 1000;
export const workKey = (agent: string, id: number) => `${agent}:work:${id}`;
export const open = (r: WorkRun) => r.status !== "merged" && r.status !== "dropped";
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

export class Works {
  /** 正在做的 / 正在合并丢弃的 */
  private active = new Map<string, Promise<void>>();
  /** 停下用自己的信号：刚派出去、运行时还没登记时 cancel() 找不到它 */
  private ctl = new Map<string, AbortController>();
  private locked = new Set<string>();
  private repoChain = new Map<string, Promise<unknown>>();
  /** 静默时段里做的待办：没人能批准 */
  quiet: () => boolean = () => false;
  onDone: (w: Work) => void = () => {};

  constructor(private db: DatabaseSync, private agents: AgentRegistry, private host: WorkHost, private dataDir: string,
    private root = process.env.KAGURA_WORKTREES || path.join(os.homedir(), "kagura-worktrees")) {
    db.exec("CREATE TABLE IF NOT EXISTS works (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)");
    for (const w of this.list()) {
      if (!w.runs.some((r) => r.status === "running")) continue;
      for (const r of w.runs) if (r.status === "running") Object.assign(r, { status: "stopped", error: "做到一半服务端重启了，可以让它接着做", finished: nowS() });
      this.save(w);
    }
  }

  list(): Work[] { return (this.db.prepare("SELECT id, data FROM works ORDER BY id DESC LIMIT 300").all() as any[]).map((r) => ({ ...JSON.parse(r.data), id: Number(r.id) })); }
  get(id: number): Work | undefined { const r = this.db.prepare("SELECT data FROM works WHERE id = ?").get(id) as any; return r ? { ...JSON.parse(r.data), id } : undefined; }
  private save(w: Work) { this.db.prepare("UPDATE works SET data = ? WHERE id = ?").run(JSON.stringify(w), w.id); }
  need(id: number, agent: string): { w: Work; r: WorkRun } {
    const w = this.get(id), r = w?.runs.find((x) => x.agent === agent);
    if (!w || !r) throw bad("没有这个外部任务", 404);
    return { w, r };
  }
  private patchRun(id: number, agent: string, p: Partial<WorkRun>) { const { w, r } = this.need(id, agent); Object.assign(r, p); this.save(w); return w; }
  /** 还没合并 / 丢弃的有没有这个 agent 的（删 agent 前问） */
  holds(agent: string) { return this.list().some((w) => w.runs.some((r) => r.agent === agent && open(r))); }

  /** 这个会话在哪个目录干活。不是外部任务的会话返回 null */
  place(a: AgentInfo, key: string): Place | null {
    const m = /^([^:]+):work:(\d+)$/.exec(key);
    if (!m) return null;
    const { w, r } = this.need(Number(m[2]), m[1]);
    if (this.locked.has(key)) throw new Error("正在合并 / 丢弃，等一下再说");
    if (!open(r)) throw new Error(`这份改动已经${r.status === "merged" ? "合并" : "丢弃"}了，它的工作目录没有了；要接着做就新建一个外部任务`);
    return { cwd: r.cwd, auto: a.external!.auto, quiet: w.source === "task" && this.quiet() };
  }

  /** 同一个仓库的 git 操作排队，免得抢锁 */
  private inRepo<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const p = (this.repoChain.get(repo) ?? Promise.resolve()).catch(() => {}).then(fn);
    this.repoChain.set(repo, p.catch(() => {}));
    return p;
  }

  /**
   * 副本放哪：平时是家目录下的 kagura-worktrees。项目在 WSL 里的放那边的家目录（跨过去读写很慢）；
   * 项目在 Windows 盘上、交给 WSL 里的 agent 做的，要和项目同一个盘（见 relativeGitLink）。
   * 给 dir = 问这个已有的副本在哪个目录下面（删之前核对用），都不在就按平时的，由删除那里拒绝
   */
  private async rootOf(repo: string, dir = "", wsl = false): Promise<string> {
    const d = distroOf(repo);
    if (d) return path.join(toHost(await wslHome(d), d), "kagura-worktrees");
    const disk = path.parse(repo).root, near = path.join(disk, "kagura-worktrees");
    const other = disk.toLowerCase() !== path.parse(this.root).root.toLowerCase();
    if (dir) { const r = path.relative(near, dir); return other && r && !r.startsWith("..") && !path.isAbsolute(r) ? near : this.root; }
    return wsl && other ? near : this.root;
  }

  /** 开好 worktree，还没开始做 */
  async prepare(q: { title?: string; task: string; agents: string[]; repo?: string; origin?: string; source: Work["source"] }): Promise<Work> {
    const task = String(q.task ?? "").trim();
    const ids = [...new Set(q.agents)];
    if (!task) throw bad("要写清楚做什么");
    if (!ids.length || ids.length > MAX_AGENTS) throw bad(`选 1～${MAX_AGENTS} 个外部 agent`);
    const infos = ids.map((id) => {
      const a = this.agents.get(id);
      if (!a?.external) throw bad(`没有外部 agent ${id}`);
      if (a.external.terminal) throw bad(`${a.name} 是用终端方式接的，不能自动派活`);
      return a;
    });
    // 项目在 WSL 里：先把它叫醒，再去读那边的文件
    const where = q.repo || infos[0].external!.cwd, distro = distroOf(where);
    if (distro) {
      const out = infos.find((a) => a.external!.wsl.toLowerCase() !== distro.toLowerCase());
      if (out) throw bad(`项目在 WSL 的 ${distro} 里，${out.name} 不在那里运行。到它的设置里把「在哪运行」改成 ${distro}`);
      await wslHome(distro);
    }
    const project = validateCwd(q.repo || infos[0].external!.cwd, this.dataDir);
    const repo = await repoRoot(project);
    if (!repo) throw bad(`${project} 不是 git 仓库，没法开单独的副本。先在里面 git init 并提交一次`);
    validateCwd(repo, this.dataDir);
    return this.inRepo(repo, async () => {
      const base = await git(repo, ["rev-parse", "--verify", "HEAD"]).catch(() => { throw bad("这个仓库还没有任何提交，先提交一次"); });
      const w: Work = {
        id: 0, title: (q.title?.trim() || task.split("\n")[0]).slice(0, 80), task, repo, base, branch: await currentBranch(repo),
        dirty: (await git(repo, ["status", "--porcelain"])).split("\n").filter(Boolean).length,
        origin: q.origin ?? "", source: q.source, created: nowS(), runs: [],
      };
      w.id = Number(this.db.prepare("INSERT INTO works(data) VALUES (?)").run("{\"runs\":[]}").lastInsertRowid);
      // 项目在仓库子目录里：realpath 之后再算，免得符号链接让相对路径跳出去
      const sub = path.relative(fs.realpathSync(repo), fs.realpathSync(project));
      const inWsl = infos.some((a) => a.external!.wsl);
      const root = await this.rootOf(repo, "", inWsl);
      const home = path.join(root, `${path.basename(repo).replace(/[^\w.-]/g, "_")}-${crypto.createHash("sha1").update(repo).digest("hex").slice(0, 6)}`);
      try {
        for (const a of infos) {
          const dir = path.join(home, `${w.id}-${a.id}`), branch = `kagura/${w.id}-${a.id}`;
          // 换了数据目录、导入旧备份之后编号会从头数，撞上以前留下的副本：那份不是这次建的，不能进 w.runs（出错时会照着它清理）
          if (fs.existsSync(dir) || !(await gitRaw(repo, ["show-ref", "--verify", "-q", `refs/heads/${branch}`])).code) throw bad(`以前留下的副本 ${branch} 还在，这次没开成。再来一次会换个编号`, 409);
          w.runs.push({ agent: a.id, branch, dir, cwd: path.join(dir, sub), status: "stopped", result: "", error: "", started: nowS(), finished: null, files: 0, add: 0, del: 0, commit: "" });
          await addWorktree(repo, dir, branch, base);
          if (a.external!.wsl && !distroOf(repo)) relativeGitLink(dir);
          fs.mkdirSync(path.join(dir, sub), { recursive: true });
        }
      } catch (e) {
        for (const r of w.runs) await removeWorktree(repo, r.dir, r.branch, root).catch(() => {});
        this.db.prepare("DELETE FROM works WHERE id = ?").run(w.id);
        throw e;
      }
      this.save(w);
      console.log(`[works] 🌿 #${w.id}「${w.title}」${ids.join("、")} 各开了一个副本（${repo}）`);
      return w;
    });
  }

  brief(w: Work, r: WorkRun, task = w.task) {
    return `${task}\n\n（你在这个项目的一份单独副本里：git worktree，分支 ${r.branch}。放心改，不影响主目录，做完主人看改动再决定合不合并。`
      + "不用提交，不要切换分支、不要推送、不要去改副本外面的文件；依赖没装的话先装。最后用几句话说改了什么、怎么验证的、还有什么没做。）";
  }

  async create(q: Parameters<Works["prepare"]>[0]): Promise<Work> {
    const w = await this.prepare(q);
    for (const r of w.runs) this.launch(w.id, r.agent, this.brief(w, r));
    return this.get(w.id)!;
  }

  /** 让它接着做（还记得前面的） */
  resume(id: number, agent: string, text: string): Work {
    const { w, r } = this.need(id, agent);
    const key = workKey(agent, id);
    if (!open(r)) throw bad("已经合并 / 丢弃了");
    if (this.locked.has(key) || this.host.busy(agent, key)) throw bad("它还在做，等做完再说", 409);
    if (!text.trim()) throw bad("要写清楚接下来做什么");
    // 第一轮都没跑成（没登录、起不来）的：它没见过任务内容，一起带上
    this.launch(id, agent, r.result ? text : `${this.brief(w, r)}\n\n${text}`);
    return this.get(id)!;
  }

  private launch(id: number, agent: string, text: string) {
    const key = workKey(agent, id), w0 = this.patchRun(id, agent, { status: "running", error: "", started: nowS(), finished: null });
    const ac = new AbortController();
    this.ctl.set(key, ac);
    const p = (async () => {
      try {
        const r = await this.host.run({ agentId: agent, sessionKey: key, kind: "isolated", channel: "system", purpose: "work", trusted: true, origin: w0.origin || undefined, signal: ac.signal, text });
        this.patchRun(id, agent, { status: "done", result: r.text });
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        this.patchRun(id, agent, { status: ac.signal.aborted || /终止|取消/.test(msg) ? "stopped" : "failed", error: msg });
      }
      await this.measure(id, agent);
      this.patchRun(id, agent, { finished: nowS() });
    })().catch((e) => console.log(`[works] ⚠️  #${id} ${agent}: ${e.message}`)).finally(() => {
      this.active.delete(key);
      this.ctl.delete(key);
      const w = this.get(id);
      if (w && ![...this.active.keys()].some((k) => k.endsWith(`:work:${id}`))) { console.log(`[works] 🏁 #${id}「${w.title}」都停下来了`); try { this.onDone(w); } catch (e: any) { console.log(`[works] ⚠️  ${e.message}`); } }
    });
    this.active.set(key, p);
  }

  /** 待办那边跑完了：记下改了多少 */
  async settle(id: number, agent: string) { await this.measure(id, agent); this.patchRun(id, agent, { status: "done", finished: nowS() }); }

  /** 等这件的都做完（有上限的是每一轮自己） */
  async wait(id: number): Promise<Work> {
    for (;;) {
      const ps = [...this.active].filter(([k]) => k.endsWith(`:work:${id}`)).map(([, p]) => p);
      if (!ps.length) return this.get(id)!;
      await Promise.all(ps);
    }
  }
  stop(id: number, agent?: string) { for (const r of this.get(id)?.runs ?? []) if (!agent || r.agent === agent) { const k = workKey(r.agent, id); this.ctl.get(k)?.abort(); this.host.cancel(r.agent, k); } }

  /** 改了多少（记进列表里显示） */
  async measure(id: number, agent: string): Promise<{ tree: string; files: FileStat[] }> {
    const { w, r } = this.need(id, agent);
    if (!open(r)) {
      if (!r.commit) return { tree: "", files: [] };
      const from = r.status === "merged" ? `${r.commit}^1` : w.base;
      return { tree: r.commit, files: await stat(w.repo, from, r.commit) };
    }
    const tree = await snapshot(r.dir), files = await stat(r.dir, w.base, tree);
    // 刚 git init、还没提交的目录进不了 tree，也列出来，免得看着像没改
    for (const n of await nested(r.dir)) if (n.unborn) files.push({ path: `${n.path}/`, add: 0, del: 0, binary: false });
    this.patchRun(id, agent, { files: files.length, add: files.reduce((n, f) => n + f.add, 0), del: files.reduce((n, f) => n + f.del, 0) });
    return { tree, files };
  }
  async patch(id: number, agent: string, tree: string, file: string): Promise<string> {
    const { w, r } = this.need(id, agent);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) throw bad("参数不对");
    return patch(open(r) ? r.dir : w.repo, r.status === "merged" ? `${r.commit}^1` : w.base, tree, file);
  }

  private async exclusive<T>(id: number, agent: string, fn: (w: Work, r: WorkRun) => Promise<T>): Promise<T> {
    const { w, r } = this.need(id, agent), key = workKey(agent, id);
    if (!open(r)) throw bad(`已经${r.status === "merged" ? "合并" : "丢弃"}过了`, 409);
    if (this.locked.has(key) || this.active.has(key) || this.host.busy(agent, key)) throw bad("它还在做，等做完或者先停掉", 409);
    this.locked.add(key);
    try { return await this.inRepo(w.repo, () => fn(w, r)); } finally { this.locked.delete(key); }
  }

  /** 合并进主目录。into = 主人看到的目标分支：中途切了分支就不合，免得合错地方 */
  merge(id: number, agent: string, into?: string): Promise<{ text: string }> {
    return this.exclusive(id, agent, async (w, r) => {
      const cur = await currentBranch(w.repo);
      if (!cur) throw bad("主目录现在不在任何分支上，先切到要合并进去的分支", 409);
      if (cur !== (into ?? w.branch)) throw bad(`主目录现在在 ${cur} 分支，不是 ${into ?? w.branch}。确认要合到哪里再来`, 409);
      const who = this.agents.get(agent)?.name ?? agent;
      const inner = await nested(r.dir);
      if (inner.length) throw bad(`副本里的 ${inner.map((n) => n.path).join("、")} 自己是一个 git 仓库，直接合并会丢掉里面的内容，先没合。可以让它把那里面的 .git 删掉（内容留着）再来`, 409);
      const commit = await commitAll(r.dir, `${w.title}（${who}）`);
      if (!(await stat(w.repo, w.base, commit)).length) throw bad("它没有改任何文件，没什么可合并的");
      let done: string;
      try { done = await merge(w.repo, commit, `合并 ${who} 的改动：${w.title}`); }
      catch (e) { if (e instanceof ConflictError) throw Object.assign(bad(`${e.message}。主目录没动；可以让它先把 ${cur} 合进自己的分支、解决冲突`, 409), { conflict: true }); throw e; }
      this.patchRun(id, agent, { status: "merged", commit: done, files: (await stat(w.repo, `${done}^1`, done)).length });
      console.log(`[works] ✅ #${id} ${agent} 合并进 ${cur}（${done.slice(0, 8)}）`);
      let note = "";
      await removeWorktree(w.repo, r.dir, r.branch, await this.rootOf(w.repo, r.dir)).catch((e) => { note = `\n${e.message}`; });
      return { text: `合并进 ${cur} 了（${done.slice(0, 8)}，没有推送）${note}` };
    });
  }

  drop(id: number, agent: string): Promise<{ text: string }> {
    return this.exclusive(id, agent, async (w, r) => {
      let commit = "";
      /** 存不下来的不删：记录清掉，副本留在原处 */
      const keep = (why: string) => {
        const text = `${why}，存不下来，副本没删，还在 ${r.dir}，不要的话自己删掉`;
        this.patchRun(id, agent, { status: "dropped", commit: "", error: text });
        console.log(`[works] 🗑️  #${id} ${agent} 丢弃了，${text}`);
        return { text: `丢弃了。${text}` };
      };
      if (fs.existsSync(r.dir) && !(await repoRoot(r.dir))) return keep(`原来的项目 ${w.repo} 不在了`);
      const inner = fs.existsSync(r.dir) ? await nested(r.dir) : [];
      if (inner.length) return keep(`里面的 ${inner.map((n) => n.path).join("、")} 自己是一个 git 仓库`);
      if (fs.existsSync(r.dir)) {
        const c = await commitAll(r.dir, `${w.title}（丢弃前的样子）`);
        if (c !== w.base) commit = c;
        await removeWorktree(w.repo, r.dir, r.branch, await this.rootOf(w.repo, r.dir));
      } else if (fs.existsSync(w.repo)) await removeWorktree(w.repo, r.dir, r.branch, await this.rootOf(w.repo, r.dir));      // 副本被手动删了：分支还在
      this.patchRun(id, agent, { status: "dropped", commit });
      console.log(`[works] 🗑️  #${id} ${agent} 丢弃了${commit ? `（改动存在 ${commit.slice(0, 12)}）` : ""}`);
      return { text: `丢弃了${commit ? `。反悔的话在项目里执行 git branch 找回来 ${commit.slice(0, 12)}（git 过一阵会清掉）` : ""}` };
    });
  }

  remove(id: number) {
    const w = this.get(id);
    if (!w) throw bad("没有这个外部任务", 404);
    if (w.runs.some(open)) throw bad("还有没处理的副本，先合并或丢弃", 409);
    this.db.prepare("DELETE FROM works WHERE id = ?").run(id);
  }

  /** 「12」「12-2」→ 哪一份；只有一份没处理时可以省后半截 */
  pick(ref: string): { w: Work; r: WorkRun } {
    const m = /^#?(\d+)(?:-(\d+))?$/.exec(ref.trim());
    const w = m && this.get(Number(m[1]));
    if (!w) throw bad("没有这个外部任务");
    const left = w.runs.filter(open), r = m![2] ? w.runs[Number(m![2]) - 1] : left.length === 1 ? left[0] : undefined;
    if (!r) throw bad(left.length ? `#${w.id} 有 ${left.length} 份，说清楚是哪一份：${w.runs.map((x, i) => (open(x) ? `${w.id}-${i + 1} ${this.agents.get(x.agent)?.name ?? x.agent}` : "")).filter(Boolean).join("、")}` : `#${w.id} 已经处理完了`);
    return { w, r };
  }

  changes = (r: WorkRun) => (r.files ? `改了 ${r.files} 个文件（+${r.add} −${r.del}）` : "没有改动文件");
  /** 做完以后给主人 / 派活的 agent 看的 */
  report(w: Work): string {
    const many = w.runs.length > 1;
    const lines = w.runs.map((r, i) => {
      const who = this.agents.get(r.agent)?.name ?? r.agent;
      return `${many ? `【${w.id}-${i + 1} ${who}】` : ""}${r.status === "done" ? r.result : `没做完：${r.error}${r.result ? `\n之前的进展：${r.result}` : ""}`}\n${this.changes(r)}`;
    });
    return `${lines.join("\n\n")}\n\n${this.howto(w)}`;
  }
  howto(w: Work) {
    if (!w.runs.some((r) => open(r) && r.files)) return `（外部任务 #${w.id}）`;
    return `（外部任务 #${w.id}：改动在单独的副本里，还没合并。在管理界面「外部任务」里看改动；主人回 /merge ${w.id}${w.runs.length > 1 ? "-序号" : ""} 合并、/drop ${w.id}${w.runs.length > 1 ? "-序号" : ""} 丢弃）`;
  }
}
