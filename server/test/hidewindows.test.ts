import cp from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { hideArgs, hideOpts, patchChildProcess } from "../src/util/hidewindows.ts";

describe("托盘版起子进程不弹窗口", () => {
  it("各种写法都补上 windowsHide；明写了的不动", () => {
    const H = { windowsHide: true }, cb = () => {};
    expect(hideArgs(["npx"], true)).toEqual(["npx", H]);
    expect(hideArgs(["npx", ["-y"]], true)).toEqual(["npx", ["-y"], H]);
    expect(hideArgs(["npx", { cwd: "x" }], true)).toEqual(["npx", { cwd: "x", ...H }]);
    expect(hideArgs(["npx", undefined, { cwd: "x" }], true)).toEqual(["npx", undefined, { cwd: "x", ...H }]);
    expect(hideArgs(["npx", ["a"], cb], true)).toEqual(["npx", ["a"], H, cb]);
    expect(hideArgs(["npx", cb], true)).toEqual(["npx", H, cb]);
    expect(hideArgs(["dir", { timeout: 1 }, cb], false)).toEqual(["dir", { timeout: 1, ...H }, cb]);
    expect(hideOpts({ windowsHide: false, stdio: "inherit" })).toEqual({ windowsHide: false, stdio: "inherit" });
  });
  it("继承标准输入输出的换成 ignore，不然隐藏不生效；管道不动", () => {
    expect(hideOpts({ stdio: "inherit" }).stdio).toBe("ignore");
    expect(hideOpts({ stdio: ["pipe", "pipe", "inherit"] }).stdio).toEqual(["pipe", "pipe", "ignore"]);
    expect(hideOpts({ stdio: ["pipe", 1, process.stderr, 5] }).stdio).toEqual(["pipe", "ignore", "ignore", 5]);
    expect(hideOpts({}, true).stdio).toEqual(["ignore", "ignore", "ignore", "ipc"]);
  });
  it("包过以后照常能用：同步、异步、回调、promisify", async () => {
    const m: any = { ...cp };
    patchChildProcess(m);
    const node = process.execPath, a = ["-e", "console.log('ok')"];
    expect(String(m.execFileSync(node, a)).trim()).toBe("ok");
    expect(String(m.spawnSync(node, a).stdout).trim()).toBe("ok");
    expect(String(m.execSync("echo ok")).trim()).toBe("ok");
    expect((await promisify(m.execFile)(node, a) as any).stdout.trim()).toBe("ok");
    expect((await promisify(m.exec)("echo ok") as any).stdout.trim()).toBe("ok");
    expect(await new Promise((r) => m.execFile(node, a, (_e: any, out: string) => r(out.trim())))).toBe("ok");
    expect(await new Promise((r) => { let o = ""; const c = m.spawn(node, a); c.stdout.on("data", (d: any) => { o += d; }); c.on("close", () => r(o.trim())); })).toBe("ok");
  });
});
