// 能接哪些外部 agent：读 ACP 官方注册表（Claude Code、Codex、Gemini CLI、OpenCode、Cursor、Muse Code……几十个），不在代码里写死某一家。
//
// 加进来时把「怎么启动」（带版本号）抄一份存进 agent.json：注册表以后更新不会悄悄换掉正在用的版本，要更新由主人点。
// 三种来源：npx（npm 包）、uvx（Python 包）、binary（下载可执行文件，注册表给了 sha256 就校验）。也可以自己填命令。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { toWsl } from "./wsl.ts";
import { unzip } from "../../util/zip.ts";

export const REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const CACHE_MS = 24 * 3600_000;
const DOWNLOAD_MS = 20 * 60_000;

export interface PkgLaunch { package: string; args?: string[]; env?: Record<string, string> }
export interface BinLaunch { archive: string; cmd: string; args?: string[]; env?: Record<string, string>; sha256?: string }
/** 这台电脑上能用的启动方式（从注册表抄来的，binary 只留本平台那份） */
export interface Launch { npx?: PkgLaunch; uvx?: PkgLaunch; binary?: BinLaunch; /** Windows 上：放到 WSL 里跑时用的 Linux 版 */ linux?: BinLaunch }
export interface Resolved { command: string; args: string[]; env: Record<string, string>; /** 先跑这个把程序下载好（npx） */ prepare?: string[]; /** 第一次用要下载的包 */ pkg?: string }
export interface CatalogEntry { id: string; name: string; version: string; description: string; website: string; launch: Launch; popular: boolean }

/** 排在前面的（用的人多）；其余按名字排 */
const POPULAR = ["claude-acp", "codex-acp", "gemini", "opencode", "cursor", "github-copilot-cli", "muse-code", "qwen-code", "kimi-code", "pi-acp", "goose", "cline"];
/** 第一次就连不上注册表时的备用（npm 包，不带版本 = 装最新） */
const FALLBACK = [
  ["claude-acp", "Claude Agent", "@agentclientprotocol/claude-agent-acp"], ["codex-acp", "Codex", "@agentclientprotocol/codex-acp"],
  ["gemini", "Gemini CLI", "@google/gemini-cli", "--acp"], ["github-copilot-cli", "GitHub Copilot", "@github/copilot", "--acp"],
  ["qwen-code", "Qwen Code", "@qwen-code/qwen-code", "--acp"], ["kimi-code", "Kimi Code", "@moonshot-ai/kimi-code", "acp"], ["pi-acp", "pi", "pi-acp"],
].map(([id, name, pkg, ...args]) => ({ id, name, version: "", distribution: { npx: { package: pkg, args } } }));

export function platformKey(platform = process.platform as string, arch = process.arch as string): string {
  const os = platform === "win32" ? "windows" : platform;
  return `${os}-${arch === "x64" ? "x86_64" : arch === "arm64" ? "aarch64" : arch}`;
}

const strs = (v: any): string[] => (Array.isArray(v) ? v.map(String) : []);
const envOf = (v: any): Record<string, string> => (v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, String(x)])) : {});

/** agent.json 里 / 注册表里的启动方式整理干净（只留认识的字段） */
export function normLaunch(d: any): Launch {
  const out: Launch = {};
  for (const k of ["npx", "uvx"] as const) if (d?.[k]?.package) out[k] = { package: String(d[k].package), args: strs(d[k].args), env: envOf(d[k].env) };
  for (const k of ["binary", "linux"] as const) {
    const b = d?.[k];
    if (b?.archive && b?.cmd) out[k] = { archive: String(b.archive), cmd: String(b.cmd), args: strs(b.args), env: envOf(b.env), ...(b.sha256 ? { sha256: String(b.sha256).toLowerCase() } : {}) };
  }
  return out;
}

export function parseRegistry(raw: any, platform = platformKey()): CatalogEntry[] {
  const out: CatalogEntry[] = [];
  for (const a of Array.isArray(raw?.agents) ? raw.agents : []) {
    if (!a?.id || !/^[\w.-]{1,64}$/.test(a.id)) continue;
    const d = a.distribution ?? {};
    const launch = normLaunch({ npx: d.npx, uvx: d.uvx, binary: d.binary?.[platform] });
    if (!Object.keys(launch).length) continue;       // 没有这个平台的版本
    if (platform.startsWith("windows-")) Object.assign(launch, normLaunch({ linux: d.binary?.[platform.replace("windows", "linux")] }));
    out.push({ id: a.id, name: String(a.name ?? a.id), version: String(a.version ?? ""), description: String(a.description ?? ""),
      website: String(a.website ?? a.repository ?? ""), launch, popular: POPULAR.includes(a.id) });
  }
  const rank = (e: CatalogEntry) => { const i = POPULAR.indexOf(e.id); return i < 0 ? 999 : i; };
  return out.sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name));
}

/** 在 PATH 里找一个命令（Windows 带上 PATHEXT） */
export function which(cmd: string, env: NodeJS.ProcessEnv = process.env): string {
  const exts = process.platform === "win32" ? (env.PATHEXT || ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of String(env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const e of exts) { const f = path.join(dir, cmd + e.toLowerCase()); try { if (fs.statSync(f).isFile()) return f; } catch { /* 下一个 */ } }
  }
  return "";
}

export class Catalog {
  private cache: { at: number; raw: any } | null = null;
  private installing = new Map<string, Promise<string>>();
  constructor(private dir: string, private fetcher: typeof fetch, private url = REGISTRY_URL) {}

  private get file() { return path.join(this.dir, "registry.json"); }

  /** 注册表：缓存一天；拉不到用上次的，再没有用内置的几个 */
  async list(refresh = false): Promise<{ agents: CatalogEntry[]; stale: string }> {
    if (!this.cache) { try { this.cache = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { /* 还没拉过 */ } }
    let stale = "";
    if (refresh || !this.cache || Date.now() - this.cache.at > CACHE_MS) {
      try {
        const r = await this.fetcher(this.url, { signal: AbortSignal.timeout(20_000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const raw: any = await r.json();
        if (!Array.isArray(raw?.agents)) throw new Error("格式不对");
        this.cache = { at: Date.now(), raw };
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify(this.cache));
      } catch (e: any) {
        stale = this.cache ? `连不上 ACP 注册表（${e.message}），下面是上次的列表` : `连不上 ACP 注册表（${e.message}），先列出几个常见的`;
        console.log(`[external] ⚠️  ${stale}`);
      }
    }
    return { agents: parseRegistry(this.cache?.raw ?? { agents: FALLBACK }), stale };
  }

  /**
   * 启动方式 → 真正要跑的命令。有 Node 就用 npx（装得小、npm 国内镜像好找），没有就下载可执行文件。
   * env 是注册表要求带的环境变量
   */
  async resolve(launch: Launch, stage: (s: string) => void, wsl = ""): Promise<Resolved> {
    // WSL 里装没装 npx 从这边看不出来，启动时在那边查（wsl.ts）
    if (launch.npx && (wsl || which("npx"))) return { command: "npx", args: ["-y", launch.npx.package, ...(launch.npx.args ?? [])], env: launch.npx.env ?? {}, pkg: launch.npx.package, prepare: ["-y", "-p", launch.npx.package, "node", "--version"] };
    if (launch.uvx && (wsl || which("uvx"))) return { command: "uvx", args: [launch.uvx.package, ...(launch.uvx.args ?? [])], env: launch.uvx.env ?? {}, pkg: launch.uvx.package };
    if (wsl) {
      if (!launch.linux) throw new Error("它没有能在 WSL 里跑的版本（刚从 Windows 改过来的，点一下「更新」再试）");
      return { command: toWsl(await this.install(launch.linux, stage)), args: launch.linux.args ?? [], env: launch.linux.env ?? {} };
    }
    if (launch.binary) return { command: await this.install(launch.binary, stage), args: launch.binary.args ?? [], env: launch.binary.env ?? {} };
    if (launch.npx) throw new Error("这台电脑没装 Node.js（要用它的 npx 来启动）：到 nodejs.org 装好、重启 Kagura 再试");
    if (launch.uvx) throw new Error("这台电脑没装 uv（要用它的 uvx 来启动）：到 docs.astral.sh/uv 装好、重启 Kagura 再试");
    throw new Error("没有可用的启动方式");
  }

  // 哪些 npx / uvx 的包下载过了：没下载过的启动前单独下载，不算在启动的时限里
  private get readyFile() { return path.join(this.dir, "ready.json"); }
  private readyList(): string[] { try { const v = JSON.parse(fs.readFileSync(this.readyFile, "utf8")); return Array.isArray(v) ? v : []; } catch { return []; } }
  isReady(key: string) { return this.readyList().includes(key); }
  setReady(key: string, on: boolean) {
    const l = this.readyList();
    if (l.includes(key) === on) return;
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(this.readyFile, JSON.stringify(on ? [...l, key].slice(-50) : l.filter((k) => k !== key)));
  }

  /** 下载并解开可执行文件，返回它的路径；装过就直接用。同一份同时只装一次 */
  install(b: BinLaunch, stage: (s: string) => void = () => {}): Promise<string> {
    const key = crypto.createHash("sha256").update(b.archive + (b.sha256 ?? "")).digest("hex").slice(0, 16);
    const home = path.join(this.dir, "bin", key);
    const exe = path.resolve(home, b.cmd.replace(/\\/g, "/"));
    const rel = path.relative(home, exe);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return Promise.reject(new Error(`注册表给的路径不对：${b.cmd}`));
    if (fs.existsSync(exe)) return Promise.resolve(exe);
    let p = this.installing.get(key);
    if (!p) {
      p = this.download(b, home, rel, stage).then(() => exe).finally(() => this.installing.delete(key));
      this.installing.set(key, p);
    }
    return p;
  }

  private async download(b: BinLaunch, home: string, rel: string, stage: (s: string) => void) {
    if (!/^https:\/\//.test(b.archive)) throw new Error("只从 https 地址下载");
    const tmp = `${home}.tmp-${process.pid}`;
    fs.rmSync(tmp, { recursive: true, force: true });
    const out = path.join(tmp, "out");
    fs.mkdirSync(out, { recursive: true });
    try {
      stage("第一次用，正在下载");
      console.log(`[external] ⬇️  下载 ${b.archive}`);
      const r = await this.fetcher(b.archive, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
      if (!r.ok || !r.body) throw new Error(`下载失败：HTTP ${r.status}`);
      const total = Number(r.headers.get("content-length")) || 0;
      const file = path.join(tmp, "download");
      const hash = crypto.createHash("sha256");
      let got = 0;
      const src = Readable.fromWeb(r.body as any);
      src.on("data", (c: Buffer) => { hash.update(c); got += c.length; stage(`第一次用，正在下载 ${(got / 1048576).toFixed(0)}${total ? `/${(total / 1048576).toFixed(0)}` : ""}MB`); });
      await pipeline(src, fs.createWriteStream(file));
      if (b.sha256 && hash.digest("hex") !== b.sha256) throw new Error("下载的文件校验不对（sha256 不一致），没有安装");
      stage("正在解压");
      const fd = fs.openSync(file, "r");
      const head = Buffer.alloc(4);
      try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
      if (head.toString("latin1", 0, 2) === "PK") {
        for (const e of unzip(fs.readFileSync(file), { maxEntries: 60_000, maxTotal: 2 * 1024 ** 3 })) {
          const t = path.resolve(out, e.name);
          if (path.relative(out, t).startsWith("..") || path.isAbsolute(path.relative(out, t))) throw new Error(`压缩包里有不安全的路径：${e.name}`);
          if (/[\\/]$/.test(e.name)) { fs.mkdirSync(t, { recursive: true }); continue; }
          fs.mkdirSync(path.dirname(t), { recursive: true });
          fs.writeFileSync(t, e.data, { mode: 0o755 });
        }
      } else if (head.readUInt16BE(0) === 0x1f8b || head.toString("latin1", 0, 3) === "BZh") {
        // Windows 10 起自带 tar（bsdtar），gz / bz2 都认；tar 自己会挡掉跳出目录的路径
        await new Promise<void>((ok, no) => {
          const c = spawn("tar", ["-xf", file, "-C", out], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
          let err = "";
          c.stderr!.on("data", (d) => { err += d; });
          c.on("error", (e) => no(new Error(`解压失败：${e.message}`)));
          c.on("close", (code) => (code === 0 ? ok() : no(new Error(`解压失败：${err.slice(0, 200)}`))));
        });
      } else {
        fs.mkdirSync(path.dirname(path.join(out, rel)), { recursive: true });
        fs.copyFileSync(file, path.join(out, rel));      // 直接就是可执行文件
      }
      const exe = path.join(out, rel);
      if (!fs.existsSync(exe)) throw new Error(`解压后没找到 ${rel}`);
      if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
      fs.rmSync(home, { recursive: true, force: true });
      fs.renameSync(out, home);
      console.log(`[external] ✅ 装好了 ${rel}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
}
