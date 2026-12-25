// ACP（Agent Client Protocol，agentclientprotocol.com）的客户端一端：起一个外部 agent 进程，经标准输入输出按行收发 JSON-RPC 2.0。
// 这里只管协议和进程，不懂 Kagura 的会话；会话、权限、消息映射在 host.ts。
//
// 没有声明 fs / terminal 能力：读写文件、跑命令由外部 agent 自己做（它们本来就会），少一条「替它碰文件」的路要看守。
import type { ChildProcess } from "node:child_process";
import spawn from "cross-spawn";              // Windows 上 npx 是 npx.cmd，Node 不让直接 spawn .cmd；引号转义也归它管
import { killTree } from "../tools/exec.ts";

export const PROTOCOL_VERSION = 1;
/** JSON-RPC 错误码：没登录 */
export const AUTH_REQUIRED = -32000;
const STDERR_KEEP = 4000;

export class AcpError extends Error {
  constructor(message: string, public code = 0, public data?: unknown) { super(message); }
}

export interface AcpHandlers {
  /** 通知（session/update 等） */
  notify(method: string, params: any): void;
  /** 对方发来的请求；抛 AcpError 就回错误 */
  request(method: string, params: any): Promise<unknown>;
  closed(why: string): void;
}

export interface SpawnSpec { command: string; args: string[]; env: Record<string, string>; cwd: string }

export class AcpConnection {
  private child: ChildProcess;
  private nextId = 1;
  private waiting = new Map<number, { ok: (v: any) => void; no: (e: Error) => void }>();
  private buf = "";
  stderr = "";
  dead = "";

  constructor(spec: SpawnSpec, private h: AcpHandlers) {
    this.child = spawn(spec.command, spec.args, {
      cwd: spec.cwd, env: spec.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32",
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stderr!.setEncoding("utf8");
    this.child.stdout!.on("data", (s: string) => this.feed(s));
    this.child.stderr!.on("data", (s: string) => { this.stderr = (this.stderr + s).slice(-STDERR_KEEP); });
    this.child.stdin!.on("error", () => { /* 进程没了，close 里统一处理 */ });
    this.child.on("error", (e: any) => this.end(e.code === "ENOENT" ? `找不到命令 ${spec.command}` : e.message));
    this.child.on("close", (code, sig) => this.end(`进程退出了（${sig ?? code}）`));
  }

  private end(why: string) {
    if (this.dead) return;
    this.dead = why;
    for (const w of this.waiting.values()) w.no(new AcpError(why));
    this.waiting.clear();
    this.h.closed(why);
  }

  private feed(s: string) {
    this.buf += s;
    let nl: number;
    while ((nl = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { this.stderr = (this.stderr + line + "\n").slice(-STDERR_KEEP); continue; }   // 有的会往标准输出打日志
      if (m && typeof m === "object") this.onMessage(m);
    }
  }

  private onMessage(m: any) {
    if (m.method) {
      if (m.id === undefined || m.id === null) { try { this.h.notify(m.method, m.params ?? {}); } catch (e: any) { console.log(`[external] ⚠️  处理 ${m.method} 出错: ${e.message}`); } return; }
      this.h.request(m.method, m.params ?? {}).then(
        (result) => this.write({ jsonrpc: "2.0", id: m.id, result: result ?? {} }),
        (e: any) => this.write({ jsonrpc: "2.0", id: m.id, error: { code: e instanceof AcpError && e.code ? e.code : -32603, message: String(e?.message ?? e) } }),
      );
      return;
    }
    const w = this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id);
    if (m.error) {
      const d = m.error.data;
      const extra = typeof d === "string" ? d : d?.message ?? d?.details ?? "";
      const msg = String(m.error.message ?? "出错了");
      w.no(new AcpError(extra && !msg.includes(extra) ? `${msg}：${String(extra).slice(0, 500)}` : msg, m.error.code, d));
    } else w.ok(m.result ?? {});
  }

  private write(o: unknown) { if (!this.dead) this.child.stdin!.write(JSON.stringify(o) + "\n"); }

  notify(method: string, params: unknown) { this.write({ jsonrpc: "2.0", method, params }); }

  /** 发请求等结果。timeoutMs = 0 不设上限（session/prompt：时限由 host 按有没有进展来管） */
  request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.dead) return Promise.reject(new AcpError(this.dead));
    const id = this.nextId++;
    return new Promise<T>((ok, no) => {
      const timer = timeoutMs ? setTimeout(() => { this.waiting.delete(id); no(new AcpError(`${method} 超时（${Math.round(timeoutMs / 1000)} 秒没有回应）`)); }, timeoutMs) : null;
      const done = () => { if (timer) clearTimeout(timer); };
      this.waiting.set(id, { ok: (v) => { done(); ok(v); }, no: (e) => { done(); no(e); } });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** 连同它起的子进程（npx → node → …）一起结束 */
  kill() { if (!this.dead) { killTree(this.child.pid); this.end("已停止"); } }
}
