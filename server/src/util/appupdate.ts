// 小更新：只换我们自己的代码（kagura-app-*.cjs.br），不动安装的程序。加载、退回见 launcher.ts。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { SHELL, launched, readMeta, writeMeta, type Launched } from "../launcher.ts";

/** 代码包的文件名：平台、Node 版本、SHELL 有一样对不上就不是给这个安装用的 */
export const appAssetName = (version: string, shell = SHELL, node = process.versions.node, platform: string = process.platform, arch: string = process.arch) =>
  `kagura-app-${version}-${platform}-${arch}-node${node}-s${shell}.cjs.br`;

/** 用当前的程序试跑一下新代码（--version）：加载得了、版本对得上才换 */
function tryRun(file: string, version: string): Promise<string> {
  return new Promise((ok) => {
    execFile(process.execPath, ["--version"], { env: { ...process.env, KAGURA_APP_CHECK: file }, timeout: 60_000, windowsHide: true }, (e, out, err) => {
      const got = String(out).trim();
      ok(got === version ? "" : `试跑没通过（${got ? `版本是 ${got.slice(0, 60)}` : String(err).trim().split("\n").slice(-1)[0]?.slice(0, 200) || e?.message || "没有输出"}）`);
    });
  });
}

/** 更新了但没起来、退回了的那一版（装了新的一版就清掉） */
export function appFallback(st: Launched | undefined = launched()): { version: string; why: string } | null {
  const m = st && readMeta(st.dir);
  if (!m || m.base !== st!.base) return null;
  return m.bad ?? (m.failed ? { version: m.version, why: m.failed } : null);
}
/** 这一版是不是试过、没起来（那就别再下小的，直接下完整安装包） */
export const appFailed = (version: string, st: Launched | undefined = launched()): string => { const b = appFallback(st); return b?.version === version ? b.why : ""; };

/** 校验过的代码包 → 解压 → 试跑 → 设成下次启动用的。不行就抛错，原来的不受影响 */
export async function installApp(packed: string, version: string, st: Launched | undefined = launched(), check = tryRun): Promise<void> {
  if (!st) throw new Error("这个安装包还不支持只更新代码");
  const code = zlib.brotliDecompressSync(fs.readFileSync(packed), { maxOutputLength: 200 * 1024 * 1024 });
  fs.mkdirSync(st.dir, { recursive: true });
  const sha256 = crypto.createHash("sha256").update(code).digest("hex");
  const name = `kagura-${sha256.slice(0, 16)}.cjs`;
  const file = path.join(st.dir, name);
  fs.writeFileSync(file + ".part", code);
  fs.renameSync(file + ".part", file);
  const why = await check(file, version);
  if (why) { if (file !== st.running) fs.rmSync(file, { force: true }); throw new Error(why); }
  const old = readMeta(st.dir);
  const prev = old && old.base === st.base && old.node === process.versions.node && !old.failed ? (old.ok ? old : old.prev) : undefined;
  writeMeta(st.dir, { version, base: st.base, node: process.versions.node, file: name, sha256, ...(prev ? { prev: { version: prev.version, file: prev.file, sha256: prev.sha256 } } : {}) });
}

/** 服务端正常跑起来了：以后不再计次数，旧的代码文件删掉 */
export function confirmApp(st: Launched | undefined = launched()): void {
  if (!st?.running) return;
  try {
    const m = readMeta(st.dir);
    if (!m || path.join(st.dir, m.file) !== st.running) return;        // 已经装了更新的一份、等着重启
    if (!m.ok) writeMeta(st.dir, { ...m, ok: true, tries: 0, prev: undefined });
    for (const f of fs.readdirSync(st.dir)) if (/^kagura-[0-9a-f]{16}\.cjs(\.part)?$/.test(f) && f !== m.file) fs.rmSync(path.join(st.dir, f), { force: true });
  } catch (e: any) { console.log(`[update] ⚠️  记不下新版本已经跑起来了：${e?.message ?? e}`); }
}
