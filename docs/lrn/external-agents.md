# 外部 agent：Claude Code、Codex、Gemini CLI……（ACP）

> 踩坑记录（LRN）。改 `server/src/agent/external/`、`routes/admin-external.ts`、`admin-ui/pages/external.tsx` 之前先读这份。

- **整体（2026-12）**：外部 agent = `agents/<id>/agent.json` 多一节 `external`，和自己的 agent 同一张注册表、同一套会话库和实时页，
  只在 `Runtime.execute` 开头分叉（`executeExternal` → `ExternalAgents.turn`），走 ACP（按行 JSON-RPC，标准输入输出）。
  `acp.ts` 连接；`catalog.ts` 官方注册表 + 下载安装；`host.ts` 进程、会话、一轮；`messages.ts` 更新 → 会话消息；`approvals.ts` 批准请求。
  发给它的只有主人那句话：没有人设、记忆、我们的工具，上下文它自己管。
- **「自己的 agent」一律用 `registry.native()`**：人设整理、heartbeat、近况、设备角色、默认 agent、技能 / 扩展归属都跟外部的无关。新写遍历 agent 的地方先想用 `list()` 还是 `native()`。
- **权限模式要自己切，别信默认**：Claude 新会话默认是 `auto`（不问）、Codex 是 `agent`。每次新开、接回会话都切到 `ASK_MODES` 里第一个有的；
  **切不过去就不跑**，别改成「记条日志继续」。Codex 的 `read-only` 就是「改文件、联网都要问」。
  OpenCode 只有 build / plan，没有要问的模式——界面上明说，别替它保证。
- **cwd 不是沙箱**：它能碰哪些文件由它自己的权限管。所以：不可信来源（陌生人）的那一轮直接拒绝；目录不能和数据目录重叠（里面有密钥）；没有给 agent「批准」的工具。
  但有 exec 的 agent（自己的或外部的）理论上能访问本机管理接口去批准，这点挡不住，别对外说成隔离。
- **批准请求**：内容用 `approvalDetail`（完整命令 / 改动），不能只显示对方起的标题。30 分钟没人答按拒绝；等批准的时间不算超时；叫停这一轮时一起撤掉。
  聊天里回「批准」要在排队之前截住（`channels/manager.ts`）——那一轮正占着会话，进了队列就死等；而且只认问过的那个聊天。
- **超时按「有没有动静」算**：没用工具 10 分钟、用着工具 30 分钟、总共 2 小时。叫停先 `session/cancel`，5 秒不理才关进程（还有别的会话在用就只丢这个会话）。
- **进程启动不挂在某一轮的取消上**：几个会话可能一起等它启动（第一次 npx 下载要一会儿），叫停的那一轮自己不等就行。
- **接回会话**：`sessions.ext` 存 ACP 会话 id 和目录，进程重启后 resume → load → 新开；load 会把历史重放一遍，那时还没挂 sink，不会混进这一轮。接不上要在会话里说一声。
- **它不占并发名额、不压缩、看门狗不管**：一轮可能一两个小时，占名额会把自己的 agent 饿死。
- **派活用 `external_task`**（和 `sessions_spawn` 共用 `spawnSub`），一律后台；`sessions_send` / `sessions_spawn` 指向外部的会被拒并提示换工具。
- **注册表坑**：Windows 上有的 `cmd` 混用正反斜杠；有的包是裸文件；有的没给 sha256（给了就必须对）。只收 https，解压路径不许跳出目录。
- **密钥**：`external.env` 导出时不勾密钥就清空（`backup.ts` 的 `stripFile`）。`external_agents/` 是可重新下载的程序，不进备份。
- **测试**：`test/fixtures/fake-acp.mjs` 是假的 agent（真进程），单测和契约测试共用。
