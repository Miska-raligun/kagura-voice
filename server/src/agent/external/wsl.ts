// Windows 版 Kagura 把外部 agent 放到 WSL 里跑（2026-12，主人的 Claude Code 装在、登录在 WSL 里）。
//
// Kagura 这边存的、用的一律是 Windows 认得的路径（D:\… 或 \\wsl.localhost\<发行版>\…），只在交给 WSL 里的程序时换成 Linux 的，
// 它给回来的再换回来。盘符按默认的 /mnt/<盘> 算，改过 automount.root 的不支持。
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { parseWslList, wslUncPath } from "../../util/platform.ts";

const UNC = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(.*)$/i;
/** 在哪个发行版里；不是 WSL 里的路径返回 "" */
export const distroOf = (p: string) => UNC.exec(p)?.[1] ?? "";
/** Windows 的路径 → WSL 里的写法；本来就是 Linux 的原样返回 */
export function toWsl(p: string): string {
  const u = UNC.exec(p);
  if (u) return u[2].replace(/\\/g, "/") || "/";
  const d = /^([a-zA-Z]):(?:[\\/](.*))?$/s.exec(p);
  return d ? `/mnt/${d[1].toLowerCase()}/${(d[2] ?? "").replace(/\\/g, "/")}`.replace(/(.)\/$/, "$1") : p;
}
/** WSL 里的绝对路径 → Windows 认得的；别的原样返回 */
export function toHost(p: string, distro: string): string {
  const m = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/s.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${(m[2] ?? "").replace(/\//g, "\\")}`;
  return p.startsWith("/") && !p.startsWith("//") ? wslUncPath(distro, p) : p;
}

/** 环境变量经 WSLENV 带过去（只带列出的，值原样）；不放在命令行里，免得密钥被别的程序看到 */
export function wslEnv(pass: Record<string, string>, base: Record<string, string>): Record<string, string> {
  const names = Object.keys(pass);
  return { ...base, ...pass, WSL_UTF8: "1", WSLENV: [base.WSLENV, ...names.map((n) => `${n}/u`)].filter(Boolean).join(":") };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/**
 * 在 WSL 里跑一个命令。先过主人的登录 shell（nvm 之类把 node 加进 PATH 的地方在 .bashrc / .zshrc 里），再换成 sh 跑真正的命令；
 * 命令放在环境变量里带过去，命令行固定，不用操心 wsl.exe 和各种 shell 的转义
 */
export function wslCommand(distro: string, cwd: string, command: string, args: string[], env: Record<string, string>, base: Record<string, string>) {
  // Windows 的 PATH 会接到 WSL 里来：WSL 没装 Node 时找到的是 Windows 的 npx，跑起来是一堆看不懂的错
  const need = command === "npx" ? "Node.js" : command === "uvx" ? "uv" : "";
  const check = need ? `case "$(command -v ${command})" in ""|/mnt/*) echo "WSL 的 ${distro} 里没装 ${need}（要用它的 ${command} 来启动），装好再试" >&2; exit 127;; esac; ` : "";
  return {
    command: "wsl",
    args: ["-d", distro, "--cd", toWsl(cwd), "-e", "sh", "-c", "eval $KAGURA_BOOT"],
    env: wslEnv({ ...env, KAGURA_BOOT: `exec "\${SHELL:-/bin/bash}" -lic 'exec sh -c "$KAGURA_RUN"'`, KAGURA_RUN: `${check}exec ${[command, ...args].map(quote).join(" ")}` }, base),
    cwd: os.homedir(),
  };
}

export function wslRun(distro: string, args: string[], timeout = 60_000): Promise<string> {
  return new Promise((ok, no) => execFile("wsl.exe", ["-d", distro, "-e", ...args], { timeout, windowsHide: true, encoding: "utf8", env: { ...process.env, WSL_UTF8: "1" } },
    (e: any, out, err) => (e ? no(new Error(e.code === "ENOENT" ? "这台电脑上没有 WSL" : `WSL 的 ${distro} 没反应：${String(err || out || e.message).trim().slice(0, 200)}`)) : ok(String(out)))));
}
/** WSL 里的家目录。没开着的发行版会顺带启动：直接去读 \\wsl.localhost 也会启动它，但那是同步的，会把整个服务端卡住几秒 */
export const wslHome = async (distro: string) => (await wslRun(distro, ["printenv", "HOME"])).trim();

let cached: { at: number; list: string[] } | null = null;
/** 装了哪些发行版（Docker 自己用的不算）；不是 Windows 返回空 */
export async function listDistros(): Promise<string[]> {
  if (process.platform !== "win32") return [];
  if (!cached || Date.now() - cached.at > 60_000) {
    const list = await new Promise<string[]>((ok) => execFile("wsl.exe", ["-l", "-q"], { timeout: 8000, windowsHide: true, encoding: "buffer" }, (e, out) => ok(e ? [] : parseWslList(out))));
    cached = { at: Date.now(), list: list.filter((d) => !/^(docker-desktop|rancher-desktop)/i.test(d)) };
  }
  return cached.list;
}

/** 主人填的项目目录（D:\…、\\wsl.localhost\…、/home/…、~/…）→ Windows 认得的 */
export async function hostCwd(cwd: string, distro: string): Promise<string> {
  const c = String(cwd ?? "").trim(), home = await wslHome(distro);
  const p = toHost(c === "~" || c.startsWith("~/") ? home + c.slice(1) : c, distro);
  const d = distroOf(p);
  if (d && d.toLowerCase() !== distro.toLowerCase()) throw new Error(`项目在 ${d} 里，和选的 ${distro} 不是同一个`);
  return p;
}

/** 这些路径是不是都在 root 里（在 WSL 里解析：那边的符号链接 Windows 认不出来，会当成普通文件夹）。拿不准就算不在 */
export async function insideWsl(distro: string, root: string, paths: string[]): Promise<boolean> {
  const home = toWsl(root);
  try {
    const out = (await wslRun(distro, ["realpath", "-m", "--", home, ...paths.map((p) => path.posix.resolve(home, toWsl(p)))], 15_000)).replace(/\n$/, "").split("\n");
    if (out.length !== paths.length + 1) return false;
    return out.slice(1).every((p) => p.startsWith(`${out[0]}/`) && !p.slice(out[0].length + 1).split("/").some((x) => x.toLowerCase() === ".git"));
  } catch { return false; }
}
