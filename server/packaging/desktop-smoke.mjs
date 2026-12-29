// 对实际安装包验证冷启动、管理端口、重复打开和退出。仅在隔离的 CI / 测试机运行。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = mkdtempSync(join(tmpdir(), "kagura-desktop-"));
const env = { ...process.env, KAGURA_DATA_DIR: dir, KAGURA_FAKE_PROVIDERS: "1",
  KAGURA_PORT: "15380", KAGURA_ADMIN_PORT: "15381", KAGURA_MQTT_PORT: "15382",
  KAGURA_STREAM_PORT: "15383", KAGURA_DISC_PORT: "15384" };
const origin = "http://127.0.0.1:15381";
const run = async (exe, ...args) => (await promisify(execFile)(exe, args, { env, timeout: 60000 })).stdout.trim();
const health = async () => fetch(origin + "/health", { signal: AbortSignal.timeout(1500) }).then(r => r.json()).catch(() => null);
const exe = process.argv[2];
assert(exe);
assert.equal(await health(), null);
try {
  const url = await run(exe, "desktop-url");
  assert.equal(url.split("#")[0], origin + "/admin");
  const h = await health();
  assert.equal(h.app, "kagura");
  assert.equal((await fetch(url)).status, 200);
  assert.equal(await run(exe, "desktop-url"), url);
  if (process.platform === "linux") {
    // 记录应用窗口的实参，CI 不需要图形会话。
    writeFileSync(join(dir, "google-chrome"), '#!/bin/sh\necho "$1" > "$KAGURA_DATA_DIR/window"\n', { mode: 0o755 });
    env.PATH = dir + ":" + env.PATH;
    await run(exe, "desktop");
    assert.equal(readFileSync(join(dir, "window"), "utf8").trim(), "--app=" + url);
    for (const name of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]) {
      writeFileSync(join(dir, name), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    }
    writeFileSync(join(dir, "xdg-open"), '#!/bin/sh\necho "$1" > "$KAGURA_DATA_DIR/window"\n', { mode: 0o755 });
    await run(exe, "desktop");
    assert.equal(readFileSync(join(dir, "window"), "utf8").trim(), url);
  } else if (process.argv[3]) {
    await run(process.argv[3], "--smoke");
  }
  assert.equal((await health()).pid, h.pid);
  console.log("Desktop OK", url);
} finally {
  if ((await health())?.app === "kagura") {
    await fetch(origin + "/api/admin/quit", { method: "POST" });
    for (let i = 0; i < 40 && await health(); i++) await delay(250);
    assert.equal(await health(), null);
  }
  rmSync(dir, { recursive: true, force: true });
}
