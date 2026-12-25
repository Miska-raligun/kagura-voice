// 启动最前面的一小段：数据目录里有更新过的代码就跑它，没有就跑程序里自带的（LRN 2026-12-25，主人：「更新下载还是很慢，能不能减少体积」）。
//
// 安装包 50MB，几乎全是 Node 本身（还是两份：普通版、托盘版），每版都不变；变的只有我们自己的代码，压缩后不到 2MB。
// 所以平时在线更新只下代码（kagura-app-*.cjs.br，util/appupdate.ts），放进 <数据目录>/app/，重启后由这里加载，不用重装、不用管理员权限。
// scripts/build.mjs 把这个文件编译后放在产物最前面：launch() 返回 true 就不再执行自带的那份。
//
// 这段代码跟着安装包走，小更新改不到它：要动它、动 Node 版本、动安装包里的东西（kagura.iss、托盘 exe 头、deb 的服务文件），把 SHELL 加一，
// 老安装就认不出新的代码包，自动改下完整安装包。
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

export const SHELL = 1;
/** 还没确认能用的新代码最多试几次；到了就退回自带的 */
export const MAX_TRIES = 2;
const KEY = Symbol.for("kagura.app");

export interface AppMeta {
  version: string;
  /** 装它时安装包的版本：换过安装包（升级、装回老版本）就不再用它 */
  base: string;
  node: string; file: string; sha256: string;
  /** 正常跑起来过 */
  ok?: boolean;
  tries?: number;
  /** 起不来，又没有上一份能退，用自带的 */
  failed?: string;
  /** 更新前在用的那份（确认过能用）。新的起不来先退回它：安装包自带的可能老得多，不一定认得新的数据 */
  prev?: { version: string; file: string; sha256: string };
  /** 刚才没起来、退回之前的那一版 */
  bad?: { version: string; why: string };
}
export interface Launched { base: string; dir: string; running: string }
/** 启动器在不在（老安装包没有）、安装包自带的是哪版 */
export const launched = (): Launched | undefined => (globalThis as any)[KEY];

/** 和 config.ts 的 defaultDataDir 是同一套规则（这里不能把 config.ts 整个带进来） */
export function appDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.KAGURA_APP_DIR) return env.KAGURA_APP_DIR;
  const home = os.homedir();
  const data = env.KAGURA_DATA_DIR
    || (process.platform === "win32" ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Kagura")
      : process.platform === "darwin" ? path.join(home, "Library", "Application Support", "Kagura")
        : path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "kagura"));
  return path.join(data, "app");
}

const metaFile = (dir: string) => path.join(dir, "current.json");
export function readMeta(dir: string): AppMeta | null {
  try {
    const m = JSON.parse(fs.readFileSync(metaFile(dir), "utf8"));
    return m && typeof m.version === "string" && typeof m.file === "string" && path.basename(m.file) === m.file && typeof m.sha256 === "string" ? m : null;
  } catch { return null; }
}
export function writeMeta(dir: string, m: AppMeta) {
  const f = metaFile(dir);
  fs.writeFileSync(f + ".tmp", JSON.stringify(m));
  fs.renameSync(f + ".tmp", f);
}

/** 这份起不来：退回更新前那份，没有就用安装包自带的 */
export function markBad(dir: string, m: AppMeta, why: string) {
  writeMeta(dir, m.prev ? { ...m.prev, base: m.base, node: m.node, ok: true, bad: { version: m.version, why } } : { ...m, failed: why });
}

/** 该用更新过的那份吗。server = 这次是起服务端（不是 --version、mcp 这类子命令）：只有起服务端才计次数 */
export function pickApp(dir: string, base: string, server: boolean, node = process.versions.node): string | null {
  const m = readMeta(dir);
  if (!m || m.base !== base || m.node !== node || m.failed) return null;
  const file = path.join(dir, m.file);
  try { if (crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== m.sha256) return null; } catch { return null; }
  if (!m.ok) {
    if (!server) return (m.tries ?? 0) < MAX_TRIES ? file : null;
    const tries = (m.tries ?? 0) + 1;
    // 次数写不进去就别冒险：起不来的话没法自己退回
    try { if (tries > MAX_TRIES) markBad(dir, m, "启动后没能正常运行"); else writeMeta(dir, { ...m, tries }); } catch { return null; }
    if (tries > MAX_TRIES) return m.prev ? pickApp(dir, base, server, node) : null;
  }
  return file;
}

/**
 * 新代码还没确认能用就出错退出（启动报错、未捕获异常）：标成没起来，用更新前那份重新拉起，免得更新一下服务就没了。
 * systemd 管着的由它重启（75 是我们自己要求的重启）。被强行结束、原生崩溃走不到这里，靠 tries 计次
 */
function guardStart(dir: string, file: string) {
  process.on("exit", (code) => {
    if (code === 0 || code === 75) return;
    const m = readMeta(dir);
    if (!m || m.ok || path.join(dir, m.file) !== file) return;
    try { markBad(dir, m, `启动后出错退出（退出码 ${code}）`); } catch { return; }
    if (process.env.INVOCATION_ID) return;
    try {
      spawn(process.env.APPIMAGE || process.execPath, process.argv.slice(2), { detached: true, stdio: process.platform === "win32" ? "ignore" : "inherit",
        env: { ...process.env, KAGURA_RESTART_WAIT_PID: String(process.pid) } }).unref();
    } catch { /* 拉不起来：下次手动启动就是自带的那份 */ }
  });
}

/** 返回 true = 已经交给更新过的代码，自带的不用再跑 */
export function launch(base: string, sea: boolean): boolean {
  if (!sea || launched()) return false;             // 用 node 直接跑脚本的不管；更新过的代码自己开头也有这一段
  const dir = appDir();
  const st: Launched = { base, dir, running: "" };
  (globalThis as any)[KEY] = st;
  // 更新前的试跑（appupdate.ts）：直接加载指定的那个文件，加载不了就报错退出
  const check = process.env.KAGURA_APP_CHECK;
  if (check) { delete process.env.KAGURA_APP_CHECK; st.running = check; createRequire(check)(check); return true; }
  const server = !process.argv.slice(2).some((a) => !a.startsWith("-") || ["--version", "-v", "--help", "-h"].includes(a));
  for (let i = 0; i < 2; i++) {                      // 新的加载不了 → 再试更新前那份 → 自带的
    const file = pickApp(dir, base, server);
    if (!file) break;
    st.running = file;
    try { createRequire(file)(file); if (server) guardStart(dir, file); return true; }
    catch (e: any) {
      st.running = "";
      process.stderr.write(`[update] 更新过的代码加载失败，退回之前的：${e?.stack ?? e}\n`);
      try { const m = readMeta(dir); if (m) markBad(dir, { ...m, prev: m.ok ? undefined : m.prev }, `加载失败：${e?.message ?? e}`); } catch { break; }
    }
  }
  return false;
}
