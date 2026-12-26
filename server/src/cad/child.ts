// 起一次外部程序（Bambu Studio / Blender / Python / ffmpeg）：限时，到时间连它起的子进程一起结束，一定会返回。几个独立组件共用
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";

const running = new Set<ChildProcess>();
let hooked = false;
/** 我们退出时把还在跑的一起带走（它们在自己的进程组里，不会跟着退） */
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on("exit", () => { for (const c of running) killTree(c); for (const d of works) dropWork(d); });
  for (const [sig, n] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]] as const) process.once(sig, () => process.exit(128 + n));
}

const works = new Set<string>();
/** 一次任务的临时目录（切片的有几百 MB）：做完用 dropWork 删，没做完就退出的由退出钩子删 */
export function makeWork(prefix: string): string {
  hookExit();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  works.add(d);
  return d;
}
export function dropWork(d: string) {
  works.delete(d);
  try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows 上刚杀掉的程序可能还占着一会儿，不影响结果 */ }
}

/** 连子进程一起结束：程序外面常包着一层启动脚本（发行版的 bambu-studio、AppImage、snap），只杀外面那层，里面的还占着输出管道和配置目录 */
function killTree(c: ChildProcess) {
  if (!c.pid) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
  else try { process.kill(-c.pid, "SIGKILL"); } catch { c.kill("SIGKILL"); }
}

/** log = 输出的结尾一段（stdout + stderr） */
export function runProgram(cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs: number }): Promise<{ code: number | null; log: string; timedOut: boolean }> {
  hookExit();
  return new Promise((resolve) => {
    let log = "", timedOut = false;
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    running.add(child);
    for (const s of [child.stdout, child.stderr]) s.setEncoding("utf8").on("data", (d: string) => { log = (log + d).slice(-20_000); });
    const done = (code: number | null) => { clearTimeout(t); running.delete(child); resolve({ code, log, timedOut }); };
    const t = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // 正常马上就 close；有漏网的还握着管道时 close 一直不来，不能跟着等
      setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); done(null); }, 2000).unref();
    }, o.timeoutMs);
    child.once("error", (e) => { log = e.message; done(null); });
    child.once("close", done);
  });
}
