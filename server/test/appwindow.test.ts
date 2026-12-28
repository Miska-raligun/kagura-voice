import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_WINDOW, appWindowExe } from "../src/util/appwindow.ts";
import { trayScript } from "../src/tray.ts";

describe("桌面窗口", () => {
  it("装了窗口程序才用它；老安装、别的系统照旧开浏览器", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kg-win-")), exe = path.join(dir, "kagura-tray.exe");
    expect(appWindowExe(exe, "win32")).toBe("");
    fs.writeFileSync(path.join(dir, APP_WINDOW), "");
    expect(appWindowExe(exe, "win32")).toBe(path.join(dir, APP_WINDOW));
    expect(appWindowExe(exe, "linux")).toBe("");
    fs.rmSync(dir, { recursive: true });
  });
  it("托盘：有窗口就开窗口，打不开退回网址；没有窗口时 $app 是空的", () => {
    const url = "http://127.0.0.1:5000/admin", app = "C:\\Users\\o'k\\KaguraApp.exe";
    expect(trayScript(5000, "x.exe", url, "C:\\l", app)).toContain("$app = 'C:\\Users\\o''k\\KaguraApp.exe'");
    const s = trayScript(5000, "x.exe", url, "C:\\l");
    expect(s).toContain("$app = ''\n");
    expect(s.match(/OpenAdmin \}/g)?.length).toBe(2);             // 菜单和双击都走同一个入口
  });
});
