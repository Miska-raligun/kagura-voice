// 命令行子命令：kagura --version / migrate / import-openclaw / help。没有子命令 = 启动服务端。
import os from "node:os";
import path from "node:path";
import { loadConfig, dirs as makeDirs } from "./config.ts";
import { migratePython } from "./migrate.ts";

declare const __KAGURA_VERSION__: string | undefined;
export const VERSION = typeof __KAGURA_VERSION__ === "string" ? __KAGURA_VERSION__ : "dev";

const HELP = `Kagura 语音服务端 ${VERSION}

用法：
  kagura                         启动服务端（管理界面 http://127.0.0.1:5000/admin）
  kagura desktop                 Linux 桌面窗口（自动启动或复用服务）
  kagura --no-browser            启动但首次运行不自动打开浏览器
  kagura migrate <旧版目录>       从 Python 版（voice_server.py 所在目录）迁移配置、提醒、定时拍照、快照、TTS 缓存
  kagura import-openclaw [目录]   从 OpenClaw 导入人设、记忆与定时任务（默认 ~/.openclaw；任务导入后默认暂停）
  kagura mcp bambu-printer       自带的 MCP 服务器：拓竹打印机。不用手动运行：在「扩展 / MCP」的配置里写 "command": "kagura" 即可
  kagura mcp blender             自带的 MCP 服务器：用 Blender 建模（后台运行，不用开着 Blender）
  kagura mcp build123d           自带的 MCP 服务器：用 build123d（Python 参数化 CAD）建模，要先 pip install build123d
  kagura --version               显示版本
  加 --force 覆盖已存在的文件。数据目录可用环境变量 KAGURA_DATA_DIR 指定。
`;

/** 返回 true = 已经处理完（不要再启动服务端） */
export async function runCli(argv: string[]): Promise<boolean> {
  const [cmd, ...rest] = argv.filter((a) => !a.startsWith("--") || ["--version", "-v", "--help", "-h"].includes(a));
  const force = argv.includes("--force");
  if (cmd === "--version" || cmd === "-v") { console.log(VERSION); return true; }
  if (cmd === "--help" || cmd === "-h" || cmd === "help") { console.log(HELP); return true; }
  if (cmd === "desktop-url" || (cmd === "desktop" && process.platform === "linux")) {
    const { desktopUrl, linuxWindow } = await import("./util/desktop.ts");
    const url = await desktopUrl();
    if (cmd === "desktop-url") console.log(url);
    else await linuxWindow(url);
    return true;
  }
  if (cmd === "migrate") {
    if (!rest[0]) throw new Error("用法：kagura migrate <旧版目录>");
    const cfg = loadConfig();
    for (const l of migratePython(path.resolve(rest[0]), cfg.dataDir, force)) console.log("  " + l);
    console.log(`完成。数据目录：${cfg.dataDir}\n启动前先停掉旧的 voice_server.py 和 mosquitto（1883 端口由新服务端内置 broker 占用）。`);
    return true;
  }
  if (cmd === "mcp") {
    // 自带的 MCP 服务器：标准输入输出上跑协议，别往标准输出打别的
    // 管理界面单独更新过、比自带的新，就用更新版（src/components.ts）
    if (rest[0] && (await import("./components.ts")).runUpdatedComponent(rest[0], VERSION)) return true;
    if (rest[0] === "bambu-printer") { (await import("./printer/mcp-server.ts")).runBambuMcp(VERSION); return true; }
    if (rest[0] === "blender") { (await import("./blender/mcp-server.ts")).runBlenderMcp(VERSION); return true; }
    if (rest[0] === "build123d") { (await import("./cad/mcp-server.ts")).runCadMcp(VERSION); return true; }
    throw new Error(`不认识的 MCP 服务器 ${rest[0] ?? ""}（自带的有：bambu-printer、blender、build123d）`);
  }
  if (cmd === "import-openclaw") {
    const cfg = loadConfig();
    const dirs = makeDirs(cfg);
    const { createAgentSystem } = await import("./agent/system.ts");
    const { Scheduler } = await import("./agent/scheduler.ts");
    const { importOpenClaw, findOpenClawDirs, describeImport } = await import("./agent/import-openclaw.ts");
    let dir = rest[0] ? path.resolve(rest[0]) : "";
    if (!dir) {
      const found = findOpenClawDirs(cfg.openclaw.dir, os.homedir());
      if (!found.length) throw new Error("没找到 OpenClaw 目录（本机 ~/.openclaw 和 WSL 里都找过了）。请写明路径，例如：\n"
        + "  kagura import-openclaw \"\\\\wsl.localhost\\Ubuntu\\home\\你\\.openclaw\"");
      dir = found[0];
      if (found.length > 1) console.log(`找到多个 OpenClaw 目录，用第一个；要用别的请写明路径：\n${found.map((f) => "  " + f).join("\n")}`);
    }
    const sys = createAgentSystem(cfg, dirs, null);
    const sched = new Scheduler(dirs.systemDb, sys.runtime, sys.registry, { deliver: async () => "", busy: () => false });
    const rep = importOpenClaw(dir, sys.registry, sched, { overwrite: force, skillsDir: dirs.skills });
    for (const l of describeImport(rep)) console.log(l);
    if (rep.agents.some((a) => a.created)) console.log("\n新建的 agent 要重启服务端才会加载（开着的话先关掉再开）。");
    console.log("提示：人设里写着 cores3-speak / cores3-camera 的地方，可以删掉（播报由系统自动处理），拍照改用内置的 take_photo 工具。");
    sys.runtime.close();
    return true;
  }
  if (cmd && !cmd.startsWith("-")) throw new Error(`不认识的命令 ${cmd}\n\n${HELP}`);
  return false;
}
