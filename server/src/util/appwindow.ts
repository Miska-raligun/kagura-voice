// 打开管理界面：Windows 安装版有自己的窗口程序（KaguraApp.exe，packaging/windows/app），有就用它，没有才开浏览器。
// 小更新只换代码、不带新 exe，所以每次都看文件在不在，别假定装了
import fs from "node:fs";
import path from "node:path";

export const APP_WINDOW = "KaguraApp.exe";

/** 窗口程序的完整路径；没有（别的系统、老安装、单独一个 exe）返回空串 */
export function appWindowExe(exe = process.execPath, platform: string = process.platform): string {
  if (platform !== "win32") return "";
  const f = path.join(path.dirname(exe), APP_WINDOW);
  return fs.existsSync(f) ? f : "";
}
