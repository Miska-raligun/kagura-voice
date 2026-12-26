// 日志落盘：会接管整个进程的 console 和信号，所以每次在子进程里跑
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "./helpers.ts";

const MOD = pathToFileURL(path.join(__dirname, "../src/util/logfile.ts")).href;
function run(dir: string, body: string) {
  const code = `import { initLogFile, installCrashLogging, setExitReason, uncleanLastRun, logFilePath } from ${JSON.stringify(MOD)}; const dir = ${JSON.stringify(dir)};\n${body}`;
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000 });
  return { ...r, all: r.stdout + r.stderr };
}
const log = (d: string, f = "kagura.log") => fs.readFileSync(path.join(d, "logs", f), "utf8");
const START = "initLogFile(dir); installCrashLogging();";

describe("滚动", () => {
  it("运行中写满就滚：最近的几份都在、行不断不丢，总数不超过上限", () => {
    const d = tmpdir("log");
    const r = run(d, `initLogFile(dir, { maxBytes: 500, keep: 2 }); for (let i = 0; i < 60; i++) console.log("第" + i + "行");`);
    expect(r.status, r.all).toBe(0);
    expect(fs.readdirSync(path.join(d, "logs")).sort()).toEqual(["kagura.1.log", "kagura.2.log", "kagura.log"]);
    const nums = (log(d, "kagura.2.log") + log(d, "kagura.1.log") + log(d)).trim().split("\n").map((l) => Number(/ 第(\d+)行$/.exec(l)![1]));
    expect(nums.at(-1)).toBe(59);
    expect(nums).toEqual(nums.map((_, i) => nums[0] + i));          // 连着的，中间没丢
    expect(r.stdout).toContain("第0行");                            // 控制台照常
  });
  it("启动时发现旧日志已经超了就先滚，旧内容留在 .1 里", () => {
    const d = tmpdir("log");
    fs.mkdirSync(path.join(d, "logs"));
    fs.writeFileSync(path.join(d, "logs", "kagura.log"), "旧".repeat(500));
    run(d, `initLogFile(dir, { maxBytes: 500 }); console.error("新的");`);
    expect(log(d, "kagura.1.log")).toBe("旧".repeat(500));
    expect(log(d)).toMatch(/ ERROR 新的\n$/);
  });
});

describe("死因留痕", () => {
  it("未捕获的异常：堆栈和退出原因都写进日志，退出码 1", () => {
    const d = tmpdir("log");
    const r = run(d, `${START} setTimeout(() => { throw new Error("炸了"); }, 1);`);
    expect(r.status).toBe(1);
    expect(log(d)).toMatch(/\[crash\].*Error: 炸了/);
    expect(log(d)).toMatch(/\[exit\] 进程退出 code=1（未捕获的异常）/);
  });
  it("没人接的 Promise 拒绝只记下来，服务继续跑", () => {
    const d = tmpdir("log");
    const r = run(d, `${START} Promise.reject(new Error("没人接")); setTimeout(() => console.log("还活着"), 20);`);
    expect(r.status).toBe(0);
    expect(log(d)).toMatch(/没人接[\s\S]*还活着/);
  });
  it("被强行结束过：下次启动认得出来；正常退出过就不误报", () => {
    const d = tmpdir("log");
    run(d, `${START} process.kill(process.pid, "SIGKILL"); setInterval(() => {}, 1000);`);
    const probe = `${START} console.log("上次=" + (uncleanLastRun ? "异常" : "正常"));`;
    expect(run(d, probe).stdout).toContain("上次=异常");
    expect(run(d, probe).stdout).toContain("上次=正常");
  });
});

it("运行中 logs 目录没了、滚动时重开失败：日志不写进后来打开的别的文件，之后接着记", () => {
  const d = tmpdir("log");
  const r = run(d, `const fs = await import("node:fs"); initLogFile(dir, { maxBytes: 200 });
    fs.rmSync(dir + "/logs", { recursive: true }); fs.writeFileSync(dir + "/logs", "占着");
    console.log("x".repeat(300));
    const fd = fs.openSync(dir + "/other.db", "w"); console.log("别写到那里去"); fs.closeSync(fd);
    fs.rmSync(dir + "/logs"); console.log("好了之后");`);
  expect(r.status, r.all).toBe(0);
  expect(fs.readFileSync(path.join(d, "other.db"), "utf8")).toBe("");
  expect(log(d)).toContain("好了之后");
});
