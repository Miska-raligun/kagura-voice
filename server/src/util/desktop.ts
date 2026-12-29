import { spawn } from "node:child_process";
import { isSea } from "node:sea";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../config.ts";
import { fetchHealth } from "../startup/preflight.ts";

// 桌面入口是一次性命令，和后台服务分开。AppImage 的临时挂载会随入口退出而消失，
// 所以子进程必须从原始镜像启动。
export async function desktopUrl(): Promise<string> {
  const cfg = loadConfig();
  const port = cfg.adminPort || cfg.port;
  const origin = `http://127.0.0.1:${port}`;
  const ready = async () => (await fetchHealth(port))?.app === "kagura";
  if (!(await ready())) {
    const args = isSea() ? [] : [process.argv[1]];
    // 桌面快捷方式可能继承 systemd 的标记，但这里启动的服务不受 kagura.service 管理。
    const env: NodeJS.ProcessEnv = { ...process.env, KAGURA_NO_PROMPT: "1" };
    delete env.INVOCATION_ID;
    const child = spawn(process.env.APPIMAGE || process.execPath, [...args, "--no-browser"], {
      detached: true, stdio: "ignore", env,
    });
    let failure: Error | undefined;
    child.on("error", e => { failure = e; });
    child.unref();
    const deadline = Date.now() + 30000;
    while (!(await ready())) {
      if (failure) throw failure;
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline)
        throw new Error(`Kagura 启动失败，请检查端口 ${port} 和 ${cfg.dataDir}/logs`);
      await delay(250);
    }
  }

  let page = "";
  try {
    const res = await fetch(origin + "/api/admin/overview", { redirect: "error", signal: AbortSignal.timeout(3000) });
    if (res.ok && (await res.json() as { setup_needed?: boolean }).setup_needed) page = "#/settings/wizard";
  } catch { /* 旧服务没有 overview 也能打开首页 */ }
  return origin + "/admin" + page;
}

export async function linuxWindow(url: string) {
  for (const bin of ["google-chrome", "chromium", "chromium-browser", "microsoft-edge", "xdg-open"]) {
    const args = bin === "xdg-open" ? [url] : ["--app=" + url];
    const opened = await new Promise<boolean>(resolve => {
      const p = spawn(bin, args, { detached: true, stdio: "ignore" });
      p.once("error", () => resolve(false));
      p.once("spawn", () => {
        p.unref();
        const timer = setTimeout(() => resolve(true), 1000);
        p.once("exit", code => { clearTimeout(timer); resolve(code === 0); });
      });
    });
    if (opened) return;
  }
  throw new Error("无法打开窗口，请在浏览器访问 " + url);
}
