// 托盘版起子进程一律不弹窗口（LRN 2026-12-25，主人：「每次执行一些命令都会弹窗 cmd.exe 和 wsl.exe」）。要在别的模块之前加载（main.ts 第一行）。
//
// 托盘版（图形界面子系统）自己没有控制台，它起的控制台程序只要没带 windowsHide，Windows 就给开一个新窗口。
// 我们自己的调用（和连 MCP 服务器的库）都带了，漏的是扩展、扩展包里直接用的 child_process：exec / execSync 在 Windows 上就是起 cmd.exe，
// 直接 spawn wsl 的就弹 wsl.exe。
// 挨个补不完，所以在这里把 child_process 的几个入口包一层：没说要不要窗口的，都当成不要。明写了 windowsHide: false 的照旧。
// 带了 windowsHide 的子进程有一个看不见的控制台，它再起的命令会用同一个，也不弹。
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import { isGuiProcess } from "./wingui.ts";

const STD = (x: unknown) => x === "inherit" || x === 0 || x === 1 || x === 2 || x === process.stdin || x === process.stdout || x === process.stderr;

/** 补上 windowsHide。继承标准输入输出时 Node 不会真的隐藏，托盘版的标准输入输出又本来就是空的，所以换成 ignore */
export function hideOpts(o: any, fork = false): any {
  if (o?.windowsHide !== undefined) return o;
  const r = { ...(o ?? {}), windowsHide: true };
  if (fork && r.stdio === undefined && !r.silent) r.stdio = ["ignore", "ignore", "ignore", "ipc"];
  else if (r.stdio === "inherit") r.stdio = "ignore";
  else if (Array.isArray(r.stdio)) r.stdio = r.stdio.map((x: unknown) => (STD(x) ? "ignore" : x));
  return r;
}

/** 找到参数里的 options 换掉（没有就补一个）。hasArgs：第二个参数可以是命令参数数组 */
export function hideArgs(a: any[], hasArgs: boolean, fork = false): any[] {
  const out = [...a];
  const i = hasArgs && (Array.isArray(out[1]) || (out[1] == null && out.length > 2)) ? 2 : 1;
  if (typeof out[i] === "function") out.splice(i, 0, hideOpts(undefined, fork));
  else if (out[i] == null || typeof out[i] === "object") out[i] = hideOpts(out[i], fork);
  return out;
}

export function patchChildProcess(mod: any): void {
  for (const [name, hasArgs] of [["spawn", true], ["spawnSync", true], ["execFile", true], ["execFileSync", true], ["fork", true], ["exec", false], ["execSync", false]] as const) {
    const orig = mod[name];
    const f: any = function (this: unknown, ...a: any[]) { return orig.apply(this, hideArgs(a, hasArgs, name === "fork")); };
    // util.promisify(exec / execFile) 走的是这个单独的实现，不包就绕过去了
    const custom = orig[promisify.custom];
    if (custom) Object.defineProperty(f, promisify.custom, { value: (...a: any[]) => custom(...hideArgs(a, hasArgs)) });
    mod[name] = f;
  }
}

// KAGURA_SHOW_WINDOWS=1：不隐藏（排障，CI 也用它确认「不包就真的会弹」）
if (isGuiProcess() && process.env.KAGURA_SHOW_WINDOWS !== "1") { patchChildProcess(cp); syncBuiltinESMExports(); }
