// 文件版本记录（2026-12，主人「系统所有的文件相关操作都接上 git 管理，包括人设这些核心文件」）。
//
// Kagura 自己存一套 git 仓库在 <数据目录>/.history/<范围>.git（裸仓库，不在任何人的文件夹里放 .git，不碰主人自己的仓库）：
//   global     数据目录里全局的：共享人设、全局技能、扩展、设备代码
//   settings   config.json / mcp.json / channels.json / 各 agent.json —— 密钥先清空再存
//   agent-<id> 这个 agent 的工作目录：人设、记忆、技能、她写的文件
//   files      文件工具在上面这些以外改过的文件（项目代码等），按绝对路径记
//
// 两条来源：
//   edit()   写文件的地方当场把「改前 + 改后」的内容交过来（同步、只入队），一次改动一个版本；改前的内容和上个版本对不上，
//            说明中间有人直接改过，先补记一版，不会被盖掉找不回来
//   sweep()  扫一遍比对磁盘：执行命令、扩展、主人用编辑器直接改的，靠它收（一轮结束、管理界面操作后、每 10 分钟、启动时）
//
// 写用 git fast-import（一次进程写任意多个版本），读用 ls-tree / log / cat-file；不用索引和工作目录，
// 所以没有换行转换、过滤器、钩子、「同一秒改的认不出」这些事。没装 git 就不记，别的照常。
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AgentRegistry } from "./registry.ts";
import { runScope } from "./scope.ts";
import { health } from "./health.ts";
import { gitBin } from "./external/git.ts";
import { resolveInside } from "./paths.ts";
import { fillSecrets, stripFile } from "../backup.ts";

export const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 5000, MAX_TOTAL = 50 * 1024 * 1024;
const SWEEP_MS = 10 * 60_000, FLUSH_MS = 300, TOUCH_MS = 2000;
const SKIP_DIRS = new Set(["node_modules", ".git", ".hg", ".svn", "__pycache__", ".venv", "venv", "dist", "build", ".next", ".cache", ".trash", ".history"]);
/** 先扫的：文件多到超过上限时保证这些记得到 */
const CORE_DIRS = ["memory", "topics", "skills", "extensions"];
const GLOBAL_DIRS = ["shared_persona", "skills", "extensions", "device_files"];
/** 名字一看就是放密钥的：不进历史（历史删不干净） */
const SECRET_FILE = /^(\.env(\..*)?|.*\.(pem|key|pfx|p12)|id_(rsa|ed25519|ecdsa)|credentials(\.json)?|\.npmrc|\.netrc)$/i;
const REF = "refs/heads/main";
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const OWNER = "主人";

export interface Version { root: string; commit: string; ts: number; who: string; why: string; session: string; files: { path: string; status: "A" | "M" | "D" }[] }
interface Commit { ts: number; who: string; why: string; session: string; changes: Map<string, Buffer | null> }
interface Edit { rel: string; before: Buffer | null; after: Buffer | null; ts: number; who: string; why: string; session: string }
interface State {
  chain: Promise<unknown>;
  /** 上个版本里有哪些文件（路径 → blob）；undefined = 还没读 / 出过错要重读 */
  tree?: Map<string, string>;
  stamps: Map<string, { stamp: string; sha: string }>;
  edits: Edit[]; timer?: ReturnType<typeof setTimeout>; commits: number;
}

const blobSha = (b: Buffer) => crypto.createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");
const toBuf = (v: string | Buffer | null) => (v === null ? null : typeof v === "string" ? Buffer.from(v, "utf8") : v);
const readOrNull = (p: string): Buffer | null => { try { return fs.readFileSync(p); } catch { return null; } };
const isText = (b: Buffer) => b.length <= MAX_BYTES && !b.subarray(0, 8000).includes(0);
const slash = (p: string) => p.split(path.sep).join("/");
const nameOk = (rel: string) => !SECRET_FILE.test(rel.slice(rel.lastIndexOf("/") + 1)) && !/(^|\/)\.git(\/|$)/i.test(rel);
const oneLine = (s: string) => s.replace(/[\x00-\x1f<>]+/g, " ").trim();
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

/** files 那一套按绝对路径记：C:\a\b → C/a/b，\\服务器\共享\x → UNC/服务器/共享/x，/home/x → home/x */
export function absToRel(abs: string, win = process.platform === "win32"): string {
  if (!win) return abs.replace(/^\/+/, "");
  const s = abs.replace(/\\/g, "/");
  return s.startsWith("//") ? `UNC/${s.slice(2)}` : s.replace(/^([a-zA-Z]):\//, (_m, d) => `${d.toUpperCase()}/`);
}
export function relToAbs(rel: string, win = process.platform === "win32"): string {
  if (!win) return `/${rel}`;
  return (rel.startsWith("UNC/") ? `//${rel.slice(4)}` : rel.replace(/^([A-Z])\//, "$1:/")).replace(/\//g, "\\");
}

export class FileHistory {
  private dataDir = "";
  private agents: AgentRegistry | null = null;
  private states = new Map<string, State>();
  private touched = new Map<string, { who: string; why: string; session: string; timer: ReturnType<typeof setTimeout> }>();
  private ticker?: ReturnType<typeof setInterval>;
  private failed = "";
  /** 这个 agent 现在是不是正在干活：定时扫到的改动算它的 */
  busy: (agent: string) => boolean = () => false;

  /** 没 open 过（单测、OpenClaw 模式）：记录类的调用什么都不做，写文件照常 */
  open(dataDir: string, agents: AgentRegistry) {
    this.close();
    this.dataDir = dataDir; this.agents = agents;
    this.ticker = setInterval(() => void this.sweepAll(), SWEEP_MS);
    this.ticker.unref?.();
  }
  close() {
    clearInterval(this.ticker);
    for (const t of this.touched.values()) clearTimeout(t.timer);
    for (const s of this.states.values()) clearTimeout(s.timer);
    this.touched.clear(); this.states.clear(); this.dataDir = ""; this.agents = null; this.failed = "";
  }
  get on() { return !!this.dataDir; }
  /** 空 = 正常；否则是没在记的原因 */
  get error() { return this.failed; }

  // ── 范围 ──

  private get home() { return path.join(this.dataDir, ".history"); }
  private gitDir(root: string) { return path.join(this.home, `${root}.git`); }
  private state(root: string): State {
    let s = this.states.get(root);
    if (!s) this.states.set(root, (s = { chain: Promise.resolve(), stamps: new Map(), edits: [], commits: 0 }));
    return s;
  }
  roots(): { id: string; label: string }[] {
    const own = this.agents?.native().map((a) => ({ id: `agent-${a.id}`, label: a.name })) ?? [];
    const out = [{ id: "global", label: "全局（共享人设、技能、扩展）" }, { id: "settings", label: "设置" }, ...own, { id: "files", label: "其它文件" }];
    // 删掉的 agent：历史还在，看得到
    try { for (const f of fs.readdirSync(this.home)) { const id = f.replace(/\.git$/, ""); if (f.endsWith(".git") && !out.some((r) => r.id === id)) out.push({ id, label: `${id.replace(/^agent-/, "")}（已删除）` }); } } catch { /* 还没有 */ }
    return out;
  }
  /** 这个范围对应的目录；"" = 不按目录算（files / settings）；null = 没有了 */
  private base(root: string): string | null {
    if (root === "global") return this.dataDir;
    if (root === "files" || root === "settings") return "";
    return this.agents?.get(root.replace(/^agent-/, ""))?.workspace ?? null;
  }
  absOf(root: string, rel: string): string {
    if (root === "files") return relToAbs(rel);
    const b = root === "settings" ? this.dataDir : this.base(root);
    if (b === null) throw bad("这个 agent 已经删了，只能看不能恢复");
    return path.join(b, ...rel.split("/"));
  }
  /** 一个文件归哪个范围；null = 不记（数据目录里的数据库、密钥之类；设置走扫描） */
  locate(abs: string): { root: string; rel: string } | null {
    if (!this.on) return null;
    const p = path.resolve(abs);
    const under = (dir: string) => { const r = path.relative(dir, p); return r && !r.startsWith("..") && !path.isAbsolute(r) ? slash(r) : null; };
    const mine = this.agents!.native().map((a) => ({ a, rel: under(a.workspace) })).filter((x) => x.rel !== null).sort((x, y) => y.a.workspace.length - x.a.workspace.length)[0];
    if (mine) return { root: `agent-${mine.a.id}`, rel: mine.rel! };
    const g = under(this.dataDir);
    if (g !== null) return GLOBAL_DIRS.includes(g.split("/")[0]) ? { root: "global", rel: g } : null;
    return { root: "files", rel: absToRel(p) };
  }

  // ── 记 ──

  /** 一个文件刚写完（同步调用，不等 git）。before / after：改前改后的完整内容，null = 没有这个文件 */
  edit(abs: string, before: string | Buffer | null, after: string | Buffer | null, why: string, who?: string) {
    const at = this.locate(abs);
    if (!at || !nameOk(at.rel)) return;
    const b = toBuf(before), a = toBuf(after), scope = runScope(), s = this.state(at.root);
    if (a && !isText(a)) return;
    s.edits.push({ rel: at.rel, before: b && isText(b) ? b : null, after: a, ts: Date.now(), who: who ?? scope?.agentId ?? "", why, session: who && who !== scope?.agentId ? "" : scope?.sessionKey ?? "" });
    s.timer ??= setTimeout(() => { s.timer = undefined; void this.flush(at.root); }, FLUSH_MS);
  }
  /** 写文件并记一版 */
  write(abs: string, content: string | Buffer, why: string, who?: string) {
    const before = this.on ? readOrNull(abs) : null;
    fs.writeFileSync(abs, content);
    this.edit(abs, before, content, why, who);
  }
  append(abs: string, text: string, why: string, who?: string) {
    const before = this.on ? readOrNull(abs) : null;
    fs.appendFileSync(abs, text);
    if (this.on) this.edit(abs, before, Buffer.concat([before ?? Buffer.alloc(0), Buffer.from(text)]), why, who);
  }

  private async flush(root: string) {
    const s = this.state(root);
    return this.locked(root, async () => {
      if (!s.edits.length) return;
      const n = s.edits.length;
      try { await this.record(root, s); }
      // 写失败也不留着重试：文件本身已经写好了，下次扫描会按最后的样子补一版
      finally { s.edits.splice(0, n); }
    });
  }
  private async record(root: string, s: State) {
      // 还没记过底就先记：不然后面那次扫描会把所有老文件算成「新建」，撤销它就把人设删了
      if (!(await this.tree(root)).size && root !== "files") await this.scan(root, "", "开始记录", "");
      const tree = await this.tree(root), now = new Map<string, string | undefined>(), commits: Commit[] = [], batch = [...s.edits];
      const head = (p: string) => (now.has(p) ? now.get(p) : tree.get(p));
      const put = (e: Edit, buf: Buffer | null, meta: { who: string; why: string; session: string }) => {
        const last = commits.at(-1);
        // 一次整理写好几个文件：合成一版
        const c = last && last.who === meta.who && last.why === meta.why && last.session === meta.session && !last.changes.has(e.rel) ? last : (commits.push({ ts: e.ts, ...meta, changes: new Map() }), commits.at(-1)!);
        c.changes.set(e.rel, buf);
        now.set(e.rel, buf ? blobSha(buf) : undefined);
      };
      for (const e of batch) {
        if (e.before && blobSha(e.before) !== head(e.rel)) put(e, e.before, { who: "", why: head(e.rel) ? "直接改的文件" : "开始记录", session: "" });
        if ((e.after ? blobSha(e.after) : undefined) !== head(e.rel)) put(e, e.after, e);
      }
      await this.commit(root, commits);
  }

  /** 过一会儿扫这些范围（连着来的合成一次） */
  touch(roots: string[], who: string, why: string, session = "") {
    if (!this.on) return;
    for (const root of roots) {
      const old = this.touched.get(root);
      if (old) { if (who && !old.who.split("、").includes(who)) old.who = [old.who, who].filter(Boolean).join("、"); continue; }
      const t = { who, why, session, timer: setTimeout(() => { this.touched.delete(root); void this.sweep(root, t.who, t.why, t.session); }, TOUCH_MS) };
      this.touched.set(root, t);
    }
  }
  async sweepAll(why = "直接改的文件") {
    for (const r of this.roots()) {
      const id = r.id.replace(/^agent-/, ""), mine = r.id.startsWith("agent-") && this.busy(id);
      await this.sweep(r.id, mine ? id : "", mine ? "执行命令等" : why);
    }
  }
  /** 把没写进 git 的都写完（退出前、测试） */
  async settle() {
    const jobs: Promise<unknown>[] = [];
    for (const [root, t] of [...this.touched]) { clearTimeout(t.timer); this.touched.delete(root); jobs.push(this.sweep(root, t.who, t.why, t.session)); }
    for (const [root, s] of this.states) { if (s.timer) { clearTimeout(s.timer); s.timer = undefined; } jobs.push(this.flush(root)); }
    await Promise.all(jobs);
    await Promise.all([...this.states.values()].map((s) => s.chain));
  }

  /** 和磁盘比一遍，有变化就记一版 */
  async sweep(root: string, who: string, why: string, session = "") {
    const s = this.state(root);
    // 排着队的 edit 先落，免得同一处改动记到扫描头上
    if (s.edits.length) await this.flush(root);
    return this.locked(root, () => this.scan(root, who, why, session));
  }
  private async scan(root: string, who: string, why: string, session: string) {
    const s = this.state(root), base = this.base(root);
    if (base === null || (base && !fs.existsSync(base))) return;                 // agent 删了 / 盘没插：不能当成全删了
    const tree = await this.tree(root), changes = new Map<string, Buffer | null>();
    const seen = new Map<string, () => Promise<Buffer | null>>();
    if (root === "settings") for (const f of this.settingFiles()) seen.set(f, async () => { const b = readOrNull(path.join(this.dataDir, ...f.split("/"))); return b && stripFile(f, b); });
    else if (base) await this.walk(base, root === "global" ? GLOBAL_DIRS : null, (rel) => { seen.set(rel, () => this.load(s, root, rel)); });
    // 记过的文件即使这次没走到（目录太大、在别的 git 仓库里）也要看；files 只靠这个
    for (const rel of tree.keys()) if (!seen.has(rel)) seen.set(rel, root === "settings" ? async () => null : () => this.load(s, root, rel));
    let total = 0;
    for (const [rel, get] of seen) {
      const old = tree.get(rel);
      let b: Buffer | null;
      try { b = await get(); }
      catch (e: any) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") continue; b = null; }           // 读不了（占用、没权限）：下次再说
      if (b === SAME || (b && (!isText(b) || !nameOk(rel)))) continue;
      if (s.edits.some((x) => x.rel === rel)) continue;                             // 刚被写过、正等着记：让 edit 记
      if ((b ? blobSha(b) : undefined) === old) continue;
      if (b && (total += b.length) > MAX_TOTAL) break;                              // 剩下的下次扫
      changes.set(rel, b);
    }
    if (changes.size) await this.commit(root, [{ ts: Date.now(), who: tree.size ? who : "", why: tree.size ? why : "开始记录", session, changes }]);
    if (s.commits >= 200) { s.commits = 0; await this.git(root, ["gc", "--auto", "--quiet"]); }
  }
  /** 磁盘上的内容；和上次看时一样且已经记过就返回 SAME，不用再读 */
  private async load(s: State, root: string, rel: string): Promise<Buffer | null> {
    const abs = this.absOf(root, rel), st = await fsp.lstat(abs);
    if (!st.isFile() || st.size > MAX_BYTES) return SAME;
    const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`, c = s.stamps.get(rel);
    if (c?.stamp === stamp && c.sha === s.tree?.get(rel)) return SAME;
    const b = await fsp.readFile(abs);
    // 刚改过的不记时间戳：同一个时间刻度里可能还有下一次改动
    if (Date.now() - st.mtimeMs > 3000) s.stamps.set(rel, { stamp, sha: blobSha(b) });
    return b;
  }
  private settingFiles() {
    return ["config.json", "mcp.json", "channels.json", ...(this.agents?.list() ?? []).map((a) => `agents/${a.id}/agent.json`)].filter((f) => fs.existsSync(path.join(this.dataDir, ...f.split("/"))));
  }
  private async walk(base: string, only: string[] | null, on: (rel: string) => void) {
    let n = 0;
    const go = async (dir: string, rel: string): Promise<void> => {
      let ents: fs.Dirent[];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      if (rel && ents.some((e) => e.name === ".git")) return;                         // 别人的 git 仓库自己有历史
      const rank = (e: fs.Dirent) => (e.isFile() ? 0 : !rel && CORE_DIRS.includes(e.name) ? 1 : 2);
      for (const e of ents.sort((a, b) => rank(a) - rank(b))) {
        if (n >= MAX_FILES) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (!rel && only && !only.includes(e.name)) continue;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".persona-backup-")) await go(path.join(dir, e.name), r); }
        else if (e.isFile() && !/\.log$/i.test(e.name) && nameOk(r)) { n++; on(r); }
      }
    };
    await go(base, "");
  }

  // ── git ──

  /** 同一个范围一件一件来；出错只记日志，不影响正事 */
  private locked(root: string, fn: () => Promise<void>): Promise<void> {
    const s = this.state(root), dir = this.dataDir;
    const p = s.chain.then(async () => {
      if (!this.on || this.dataDir !== dir) return;
      try { await fn(); if (this.failed) { this.failed = ""; console.log("[history] ✅ 版本记录恢复了"); } }
      catch (e: any) {
        s.tree = undefined;
        if (this.dataDir !== dir) return;
        const msg = String(e?.message ?? e);
        if (msg !== this.failed) { console.log(`[history] ⚠️  版本没记上（${root}）: ${msg}`); health.record({ kind: "history", ok: false, detail: { root, error: msg.slice(0, 200) } }); }
        this.failed = msg;
      }
    });
    s.chain = p;
    return p;
  }

  private git(root: string, args: string[], input?: Buffer[]): Promise<Buffer> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v;
    // 不读这台电脑的 git 配置：里面的签名、换行转换、默认格式都会影响结果
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(this.home, "gitconfig"), GIT_TERMINAL_PROMPT: "0", GIT_DEFAULT_HASH: "sha1", LC_ALL: "C" });
    return new Promise((resolve, reject) => {
      const c = spawn(gitBin(), [`--git-dir=${this.gitDir(root)}`, "--literal-pathspecs", ...args], { env, cwd: this.home, windowsHide: true, timeout: 3 * 60_000 });
      const out: Buffer[] = [];
      let err = "";
      c.stdout.on("data", (b) => out.push(b)); c.stderr.on("data", (b) => { err = (err + b).slice(-1000); });
      c.on("error", (e: any) => reject(new Error(e.code === "ENOENT" ? "这台电脑上没装 git（git-scm.com），装好后重启 Kagura" : e.message)));
      c.on("close", (code) => (code ? reject(new Error(`git ${args[0]} 失败：${err.trim().slice(0, 300) || code}`)) : resolve(Buffer.concat(out))));
      c.stdin.on("error", () => { /* git 先退出了：上面会报 */ });
      for (const b of input ?? []) c.stdin.write(b);
      c.stdin.end();
    });
  }
  private async tree(root: string): Promise<Map<string, string>> {
    const s = this.state(root);
    if (s.tree) return s.tree;
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const conf = path.join(this.home, "gitconfig");
    if (!fs.existsSync(conf)) fs.writeFileSync(conf, "[gc]\n\tauto = 2000\n\tautoDetach = false\n");
    if (!fs.existsSync(path.join(this.gitDir(root), "HEAD"))) {
      await this.git(root, ["init", "--quiet", "--bare"]);
      await this.git(root, ["symbolic-ref", "HEAD", REF]);
    }
    const m = new Map<string, string>();
    if (await this.hasHead(root)) {
      for (const l of (await this.git(root, ["ls-tree", "-r", "-z", REF])).toString("utf8").split("\0")) {
        const x = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(l);
        if (x) m.set(x[2], x[1]);
      }
    }
    return (s.tree = m);
  }
  private hasHead(root: string) { return this.git(root, ["for-each-ref", REF]).then((b) => b.length > 0); }

  private async commit(root: string, commits: Commit[]) {
    const s = this.state(root), tree = s.tree!;
    if (!commits.length) return;
    const quote = (p: string) => `"${p.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`;
    const parts: Buffer[] = [], add = (x: string) => parts.push(Buffer.from(x, "utf8")), data = (b: Buffer) => { add(`data ${b.length}\n`); parts.push(b); add("\n"); };
    const has = await this.hasHead(root);
    commits.forEach((c, i) => {
      const sig = `${oneLine(c.who) || "-"} <kagura@localhost> ${Math.floor(c.ts / 1000)} +0000`;
      add(`commit ${REF}\nauthor ${sig}\ncommitter ${sig}\n`);
      data(Buffer.from(`${oneLine(c.why) || "改动"}\n${c.session ? `\nsession: ${oneLine(c.session)}\n` : ""}`));
      if (!i && has) add(`from ${REF}^0\n`);
      for (const [p, b] of c.changes) { if (b) { add(`M 100644 inline ${quote(p)}\n`); data(b); } else add(`D ${quote(p)}\n`); }
      add("\n");
    });
    await this.git(root, ["fast-import", "--quiet"], parts);
    for (const c of commits) for (const [p, b] of c.changes) { if (b) tree.set(p, blobSha(b)); else tree.delete(p); }
    s.commits += commits.length;
  }

  // ── 看 ──

  private known(root: string) { if (!this.roots().some((r) => r.id === root)) throw bad("没有这个范围", 404); }
  private commitId(c: string) { if (!/^[0-9a-f]{40}$/.test(c)) throw bad("版本号不对"); return c; }
  private exists(root: string) { return fs.existsSync(path.join(this.gitDir(root), "HEAD")); }

  /** 最近的版本，新的在前。不给 root = 所有范围合在一起；给 path 只看那个文件 */
  async log(q: { root?: string; path?: string; limit?: number }): Promise<Version[]> {
    if (q.root) this.known(q.root);
    const limit = Math.min(1000, Math.max(1, q.limit ?? 50)), out: Version[] = [];
    await Promise.all((q.root ? [q.root] : this.roots().map((r) => r.id)).filter((r) => this.exists(r)).map(async (root) => {
      if (!(await this.hasHead(root))) return;
      const raw = (await this.git(root, ["log", REF, `-n${limit}`, "--no-renames", "--name-status", "-z", "--format=%x01%H%x00%at%x00%an%x00%s%x00%b%x00", ...(q.path ? ["--", q.path] : [])])).toString("utf8");
      let newer = Infinity;      // 同一个范围里以 git 的先后为准：记底的时间可能比紧接着那次改动晚 1 秒，照时间排会颠倒
      for (const rec of raw.split("\x01").slice(1)) {
        const [commit, at, who, why, body, ...rest] = rec.split("\0");
        const t = rest.map((x) => x.replace(/^\n+/, "")).filter(Boolean), files: Version["files"] = [];
        for (let i = 0; i + 1 < t.length; i += 2) files.push({ status: t[i][0] as any, path: t[i + 1] });
        newer = Math.min(newer, Number(at));
        out.push({ root, commit, ts: newer, who: who === "-" ? "" : who, why, session: /^session: (.+)$/m.exec(body)?.[1] ?? "", files });
      }
    }));
    return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
  }
  /** 一个会话改过的文件（待办、定时任务跑完看改动用）：每个文件从它第一次改之前到最后一次改之后。since / until = 秒 */
  async bySession(session: string, since = 0, until = Infinity): Promise<{ root: string; path: string; from: string; to: string }[]> {
    const out: { root: string; path: string; from: string; to: string }[] = [];
    await Promise.all(this.roots().map((r) => r.id).filter((r) => r !== "settings" && this.exists(r)).map(async (root) => {
      if (!(await this.hasHead(root))) return;
      // 正文里就这一行；先让 git 按原文筛，再逐字比对（main:task:1 也会匹配到 main:task:12）
      const raw = (await this.git(root, ["log", REF, "-F", `--grep=session: ${session}`, "--no-renames", "--name-only", "-z", "--format=%x01%H%x00%at%x00%b%x00"])).toString("utf8");
      const files = new Map<string, { root: string; path: string; from: string; to: string }>();
      for (const rec of raw.split("\x01").slice(1)) {                               // 新的在前
        const [commit, at, body, ...rest] = rec.split("\0");
        if (/^session: (.+)$/m.exec(body)?.[1] !== session || Number(at) < since || Number(at) > until) continue;
        for (const p of rest.map((x) => x.replace(/^\n+/, "")).filter(Boolean)) { const f = files.get(p); if (f) f.from = commit; else files.set(p, { root, path: p, from: commit, to: commit }); }
      }
      out.push(...files.values());
    }));
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  }
  /** 某个版本里这个文件的内容；null = 那时没有 */
  async read(root: string, commit: string, rel: string, before = false): Promise<Buffer | null> {
    this.known(root); this.commitId(commit);
    const rev = before ? `${commit}^` : commit;
    if (before && !(await this.parent(root, commit))) return null;
    if (!(await this.git(root, ["ls-tree", "-z", rev, "--", rel])).length) return null;
    return this.git(root, ["cat-file", "blob", `${rev}:${rel}`]);
  }
  private async parent(root: string, commit: string) { return (await this.git(root, ["rev-list", "--parents", "-n1", commit])).toString().trim().split(" ")[1] ?? ""; }
  /** from = 从那一版之前比起（连着几次改动合成一份看）；不给就只看 commit 这一版 */
  async diff(root: string, commit: string, rel: string, from = commit): Promise<string> {
    this.known(root); this.commitId(commit); this.commitId(from);
    const s = (await this.git(root, ["diff", "--no-color", "--no-renames", (await this.parent(root, from)) || EMPTY_TREE, commit, "--", rel])).toString("utf8");
    return s.length > 300_000 ? `${s.slice(0, 300_000)}\n…（太长，后面的没显示）` : s;
  }

  // ── 恢复 ──

  /** 把文件恢复成某个版本（before = 那次改动之前）。现在的内容先记下来，恢复本身也是一个新版本，所以还能再退回来 */
  async restore(root: string, commit: string, rel: string, before = false, who = OWNER, why?: string): Promise<{ text: string }> {
    const want = await this.read(root, commit, rel, before);
    if (root === "settings") return this.restoreSetting(rel, want);
    const abs = root === "files" || !fs.existsSync(this.base(root) || "") ? this.absOf(root, rel) : resolveInside(this.base(root)!, rel);
    const label = why ?? `恢复到 ${new Date(await this.time(root, commit)).toLocaleString("zh-CN", { hour12: false })}${before ? " 之前" : ""}的版本`;
    // 从这里往下不 await：读现在的内容和写回之间不能插进别的写入
    const cur = readOrNull(abs);
    if (cur && !isText(cur)) throw bad("这个文件现在是二进制或者太大，没有记录它，恢复会丢掉现在的内容");
    if (want === null) { if (cur) { fs.rmSync(abs); this.edit(abs, cur, null, label, who); } return { text: cur ? "那时还没有这个文件，删掉了" : "本来就没有这个文件" }; }
    if (cur?.equals(want)) return { text: "现在就是这个版本" };
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, want);
    this.edit(abs, cur, want, label, who);
    console.log(`[history] ⏪ ${root}/${rel} ${label}（${who}）`);
    return { text: "恢复好了" };
  }
  private async time(root: string, commit: string) { return Number((await this.git(root, ["show", "-s", "--format=%at", commit])).toString().trim()) * 1000; }

  /** 设置：历史里密钥是空的，用现在的补上 */
  private restoreSetting(rel: string, want: Buffer | null): { text: string } {
    if (!want) throw bad("那时还没有这份设置");
    if (rel === "channels.json") throw bad("IM 渠道的设置只能看，不能直接恢复；照着改动到「渠道」页里改");
    const file = path.join(this.dataDir, ...rel.split("/"));
    let now: any = {};
    try { now = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 坏了 / 没有 */ }
    const next = fillSecrets(JSON.parse(want.toString("utf8")), now);
    const m = /^agents\/([^/]+)\/agent\.json$/.exec(rel);
    if (m) {
      if (!this.agents!.get(m[1])) throw bad("这个 agent 已经删了");
      this.agents!.update(m[1], next);
    } else {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2));
      fs.renameSync(`${file}.tmp`, file);
    }
    this.touch(["settings"], OWNER, "恢复设置");
    return { text: rel === "config.json" ? "恢复好了，重启后生效" : "恢复好了" };
  }

  /** 撤销一次改动：它动过的文件都退回那之前 */
  async undo(root: string, commit: string, who = OWNER): Promise<{ text: string }> {
    this.known(root); this.commitId(commit);
    if (root === "settings") throw bad("设置请一份一份恢复");
    if (!(await this.parent(root, commit))) throw bad("这是最早的一版，没有更早的可以退");
    const files = (await this.git(root, ["diff-tree", "-r", "-z", "--no-commit-id", "--name-only", "--no-renames", commit])).toString("utf8").split("\0").filter(Boolean);
    const why = `撤销：${(await this.git(root, ["show", "-s", "--format=%s", commit])).toString("utf8").trim()}`;
    for (const f of files) await this.restore(root, commit, f, true, who, why);
    return { text: `撤销了，${files.length} 个文件退回到那次改动之前` };
  }

  /** 清空所有历史，从现在的样子重新开始记 */
  async clear() {
    await this.settle();
    await Promise.all(this.roots().map((r) => this.locked(r.id, async () => {
      fs.rmSync(this.gitDir(r.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      const s = this.state(r.id); s.tree = undefined; s.stamps.clear();
    })));
    console.log("[history] 🧹 版本记录清空了，从现在重新开始记");
    await this.sweepAll();
  }
}
/** 「没变」的记号（按引用比） */
const SAME: Buffer = Buffer.alloc(0);

export const history = new FileHistory();
