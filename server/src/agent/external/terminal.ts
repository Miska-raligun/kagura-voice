// 终端：给没有 ACP 的命令行 agent 用（管理界面里显示它的终端，只能看原始输出、往里输入），也用来做「要在终端里登录」的那种登录。
//
// 伪终端是原生模块，单文件程序里带不了：第一次用时从 npm 下载预编译好的那一个平台的包（@lydell/node-pty-<平台>，node-pty 的分发版），
// sha256 写死在这里，对不上不装。换版本要把六个平台的一起换。
// Windows 必须 useConptyDll：不然关终端时它会 fork 一个 process.execPath 去列进程，在单文件版里那是再起一个 Kagura。
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { killTree } from "../tools/exec.ts";
import { which, type Catalog } from "./catalog.ts";

const PTY_VERSION = "1.2.0-beta.19";
const PTY_SHA256: Record<string, string> = {
  "win32-x64": "3995942274303b418174d2456bedd853ed017ae411b5134120a8cf7a424414b1",
  "win32-arm64": "de3c4697bb19e46f1ff91a20d48e426eeb41dc3e38e46285ece6e528a2879bc8",
  "darwin-x64": "e6c1dd73efcf36a8d2c1e00e0fccd2a29dbce4df8adfe5aab169c86c8b06dc18",
  "darwin-arm64": "db151f7486c34fc470f823fcf6d0c2f4552f79f9fa0be49571bc453528fb44fe",
  "linux-x64": "496984a5de418b484401d919abe7ce5107508ead455698120ac305ba3b4e3d68",
  "linux-arm64": "aebe2b6e7c7d9f6e4203fbd3ebf8c9979d306bf5f30ff8a2aaa005a60c4cfcf0",
};
const BUFFER = 400_000;
const MAX_OPEN = 8;
const KEEP_MS = 10 * 60_000;

export interface TermSpec { command: string; args: string[]; env: Record<string, string>; cwd: string }
export interface TermInfo { id: string; agent: string; title: string; cwd: string; started: number; exited: number | null }
interface Term extends TermInfo { pty: any; buf: string; subs: Set<(s: string | null) => void> }

export class Terminals {
  private terms = new Map<string, Term>();
  private n = 0;
  constructor(private catalog: Catalog, private load?: () => Promise<any>) {}

  private async lib(): Promise<any> {
    if (this.load) return this.load();
    const plat = `${process.platform}-${process.arch}`, sha256 = PTY_SHA256[plat];
    if (!sha256) throw new Error(`终端不支持这个平台（${plat}）`);
    const name = `node-pty-${plat}`;
    const file = await this.catalog.install({ archive: `https://registry.npmjs.org/@lydell/${name}/-/${name}-${PTY_VERSION}.tgz`, cmd: "package/lib/index.js", args: [], sha256 });
    return createRequire(file)(file);
  }

  list(agent?: string): TermInfo[] {
    return [...this.terms.values()].filter((t) => !agent || t.agent === agent).map(({ id, agent, title, cwd, started, exited }) => ({ id, agent, title, cwd, started, exited }));
  }

  async open(agent: string, title: string, spec: TermSpec, cols = 100, rows = 30): Promise<TermInfo> {
    if ([...this.terms.values()].filter((t) => !t.exited).length >= MAX_OPEN) throw new Error(`最多同时开 ${MAX_OPEN} 个终端，先关掉几个`);
    let file = path.isAbsolute(spec.command) ? spec.command : which(spec.command) ?? "", args = spec.args;
    if (!file) throw new Error(`找不到 ${spec.command}：先装好它，或者填完整路径`);
    if (process.platform === "win32" && /\.(cmd|bat)$/i.test(file)) { args = ["/d", "/c", file, ...args]; file = process.env.ComSpec || path.join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe"); }
    const lib = await this.lib();
    const pty = lib.spawn(file, args, { name: "xterm-256color", cols, rows, cwd: spec.cwd || os.homedir(), env: { ...spec.env, TERM: "xterm-256color", COLORTERM: "truecolor" }, useConptyDll: true });
    const t: Term = { id: `t${++this.n}`, agent, title, cwd: spec.cwd, started: Date.now(), exited: null, pty, buf: "", subs: new Set() };
    this.terms.set(t.id, t);
    pty.onData((s: string) => { t.buf = (t.buf + s).slice(-BUFFER); for (const f of [...t.subs]) f(s); });
    pty.onExit((e: any) => {
      const s = `\r\n\x1b[2m（程序结束了，退出码 ${e.exitCode}）\x1b[0m\r\n`;
      t.exited = Date.now(); t.buf += s;
      for (const f of [...t.subs]) { f(s); f(null); }
      setTimeout(() => this.terms.delete(t.id), KEEP_MS).unref?.();
      console.log(`[external] ⌨️  终端 ${t.id}（${title}）结束了：${e.exitCode}`);
    });
    console.log(`[external] ⌨️  打开终端 ${t.id}：${title}（${spec.cwd}）`);
    return this.list().find((x) => x.id === t.id)!;
  }

  private need(id: string) { const t = this.terms.get(id); if (!t) throw Object.assign(new Error("这个终端已经关了"), { status: 404 }); return t; }
  /** 先给已有的输出，再给新的；null = 结束。返回取消订阅 */
  watch(id: string, f: (s: string | null) => void): () => void {
    const t = this.need(id);
    if (t.buf) f(t.buf);
    if (t.exited) { f(null); return () => {}; }
    t.subs.add(f);
    return () => { t.subs.delete(f); };
  }
  write(id: string, data: string) { const t = this.need(id); if (!t.exited) t.pty.write(data); }
  resize(id: string, cols: number, rows: number) {
    const t = this.need(id), ok = (n: number, max: number) => Number.isInteger(n) && n >= 2 && n <= max;
    if (!t.exited && ok(cols, 500) && ok(rows, 200)) t.pty.resize(cols, rows);
  }
  close(id: string) {
    const t = this.need(id);
    this.terms.delete(id);
    if (t.exited) return;
    if (process.platform === "win32") t.pty.kill(); else killTree(t.pty.pid);
  }
  closeAll(agent?: string) { for (const t of this.list(agent)) try { this.close(t.id); } catch { /* 已经没了 */ } }
}
