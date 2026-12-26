import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { tmpdir } from "./helpers.ts";
import { slice } from "../src/printer/slice.ts";
import { takeSnapshot } from "../src/printer/camera.ts";
import { runBlender } from "../src/blender/mcp-server.ts";
import { runCad } from "../src/cad/mcp-server.ts";
import { zip } from "../src/util/zip.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 包一层的启动脚本（发行版的 bambu-studio、AppImage、snap 常这样）：真正干活的是它的子进程 */
function wrapper(): string {
  const f = path.join(tmpdir("wrap"), "prog");
  fs.writeFileSync(f, "#!/bin/bash\nsleep 9\necho done\n"); fs.chmodSync(f, 0o755);
  return f;
}
const outcome = (p: Promise<any>) => Promise.race([p.then((r) => String(r?.error ?? "成功"), (e) => String(e.message)), sleep(5000).then(() => "一直没返回")]);

describe.skipIf(process.platform === "win32")("外部程序超时", () => {
  it("程序包了一层启动脚本时，切片 / Blender / build123d / 拍照到时间都会返回", async () => {
    const src = path.join(tmpdir("s"), "a.3mf");
    fs.writeFileSync(src, zip([{ name: "Metadata/project_settings.config", data: Buffer.from(JSON.stringify({ printer_model: "Bambu Lab P2S" })) }]));
    const r = await Promise.all([
      outcome(slice(src, {}, { studio: wrapper(), model: "P2S", outDir: tmpdir("o"), timeoutMs: 300, isOpen: async () => false })),
      outcome(runBlender(wrapper(), { mode: "build" }, 300)),
      outcome(runCad({ cmd: wrapper(), pre: [] }, {}, 300)),
      outcome(takeSnapshot({ ffmpeg: wrapper(), host: "h", code: "c", dir: tmpdir("c"), name: "x", timeoutMs: 300 })),
    ]);
    for (const x of r) expect(x).not.toBe("一直没返回");
  }, 15_000);
});

it.skipIf(process.platform === "win32")("建模跑到一半组件退出：Blender 一起结束，临时目录也清掉", async () => {
  const dir = tmpdir("orph"), pidFile = path.join(dir, "pid"), bin = path.join(dir, "blender"), tmp = path.join(dir, "tmp"); fs.mkdirSync(tmp);
  fs.writeFileSync(bin, `#!/bin/bash\necho $$ > ${pidFile}.x; mv ${pidFile}.x ${pidFile}\nexec sleep 40\n`); fs.chmodSync(bin, 0o755);
  const c = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e",
    `import { runBlenderMcp } from ${JSON.stringify(new URL("../src/blender/mcp-server.ts", import.meta.url).href)}; runBlenderMcp("t");`],
    { cwd: dir, env: { ...process.env, BLENDER: bin, MODEL_DIR: dir, TMPDIR: tmp }, stdio: ["pipe", "pipe", "inherit"] });
  const gone = new Promise((r) => c.once("exit", r));
  c.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "model_build", arguments: { name: "a", code: "x" } } }) + "\n");
  await expect.poll(() => fs.existsSync(pidFile), { timeout: 10_000 }).toBe(true);
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  c.stdin.end(); await gone;
  const alive = () => { try { process.kill(pid, 0); return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
  await expect.poll(alive).toBe(false);
  expect(fs.readdirSync(tmp).filter((n) => n.startsWith("kagura-"))).toEqual([]);
}, 20_000);
