# Kagura Voice

**她住在你桌上的小设备里，记得你说过的话——而你的数据一步都不出家门。**

[![Release](https://img.shields.io/github/v/release/Miska-raligun/kagura-voice?include_prereleases)](https://github.com/Miska-raligun/kagura-voice/releases)
[![Self-hosted](https://img.shields.io/badge/self--hosted-数据不出家门-green)](https://github.com/Miska-raligun/kagura-voice)
[![Stars](https://img.shields.io/github/stars/Miska-raligun/kagura-voice?style=social)](https://github.com/Miska-raligun/kagura-voice)

[English](README.en.md)

![管理界面](docs/screenshots/kagura-admin.jpg)

![演示：网页发消息，设备端语音回复](docs/screenshots/kagura-demo.gif)

一个中文 AI 伙伴：电脑上的服务端负责思考、记事、按时提醒；你可以在网页、手机、飞书 / QQ 上和她聊天、说话。
有 M5Stack CoreS3 的话，她还能住在桌上的小设备里听、说、看、被摸——硬件是可选的，没有也能用。

- **装上就能用**：Windows / macOS / Linux 安装包，一个程序包含全部服务（不用装 Python、Node、mosquitto、OpenClaw）
- **自带 agent 系统**：人设文件、长期记忆、定时任务、heartbeat 主动关心、多个角色互相协作
- **能指挥外部编程 agent**（1.0.0-rc.61 起）：Claude Code、Codex、Gemini CLI 等从列表里选、填项目目录就能接进来（Windows 版也可以用装在 WSL 里的）；对她说「让 Codex 修一下这个 bug」，它执行命令、改文件前先问你批准；还能把一件活分给 1～4 个外部 agent 在各自副本里并行做、挑一份合并。注：发布说明注明真实外部 agent 完整干一次活、以及 WSL 方式，都还没在真实环境完整验证过
- **模型自己选**：DeepSeek、通义、Kimi、智谱、Claude、GPT、Gemini、本机 Ollama……都由你自己填，不预设
- **本机管理界面**：浏览器打开就能改人设、看对话、管定时任务、接 IM，不用碰配置文件
- **1.0.0-rc.78**：状态与主动行为（在「设备 → 状态与主动行为」查看有效状态、关联事件、投影失败和提醒判断；新配置默认仅观察，确认阈值、静音时段与投递条件后再开启；设备和 MCP 通过统一的能力接口接入）；中断进度（在内置 Agent 的「会话 → 进度与记忆」查看工具回执，重启后可整理最近中断的可信对话，整理会调用模型但不执行工具；「继续这一轮」会复用同一续做链中同名同参数的已有回执，结果未知时请先核对实际操作）；会话记忆（可保存阶段目标和已核实的经历，分别有效 30 天和 90 天，支持停用和恢复；运行记录可能包含问题和工具回执片段，保存在本地；清空上下文会同时清除该会话的进度与这两类记忆）；CoreS3 任务调度（新增任务耗时和异常统计，可选任务失败后退避；升级服务端后，可在「设备 → 图片与代码」更新设备代码，旧固件仍可连接；新版已通过模拟测试，尚未完成真机长时间验证）。rc.77 带来了 CoreS3 充电保护（在「设备 → 图片与代码」更新设备代码后，选中硬件设备即可设置；默认由芯片自动管理，可选电池保护 80%–90%、桌面常驻 60%–80% 或自定义双阈值；策略随心跳下发，设备收到后本地保存、离线继续执行；临时充满在检测到满电、断开 USB 或重启时结束）；供电状态与趋势（查看 USB、电池电压和最近 60 次心跳的变化，只记录供电来源和充电控制变化，减少满电时的重复日志；缺少控制接口的 UIFlow 固件仅展示读数，不会改写充电设置）。使用过 SD1 的设备请更新整套设备代码，正常自动息屏时间为 5 分钟；控制开关只允许或暂停充电，实际电流、终止条件和温度保护仍由电源芯片决定。rc.76 带来了回看 MCP 唤醒（即使模型没有回复，也能从运行状况进入本轮记录，查看工具执行、静默原因和投递状态；静默记录不会进入下一轮模型上下文，升级前缺失的记录无法补回）；静默时可采用工具提供的回复（支持此功能的 MCP 服务可为本次唤醒提供候选回复，模型有正文时优先使用正文，否则只取同一服务、同一事件的首条有效候选，走一次原有通知流程；是否提供候选由对应服务控制）。rc.75 带来了中断后可回看与继续——原生对话因纯思考超限、工具次数或 Token 预算耗尽、执行超时或手动停止而中断时，会话页保留原问题、已生成的正文、配对的工具调用和结果以及中断原因，可在详情中查看上下文和服务商已上报的用量；会话末尾可点「继续这一轮」，从最近一次中断的主人对话接着做（若有工具已开始执行但结果未确认，请先核对实际进度再发消息；会话已变化时，旧按钮不会重复发起续做；升级前未保存的中断记录无法补回）。rc.74 带来了 CoreS3 环境采集（Port A 接 SCD40，GPIO2 SDA、GPIO1 SCL、I2C 0x62，设备端约每 5 秒采样 CO2、温度与湿度，随心跳约一分钟上报一次；CRC 错误或传感器缺失时清空数据并在一分钟后重试；该端口须专用于此传感器，更新服务端后还需从管理界面更新设备代码）与本机只读环境 MCP（`http://127.0.0.1:5000/mcp/environment`，端口随服务端调整，提供只读工具 `get_environment` 查最近样本与上报年龄，仅接受本机原生客户端、拒绝浏览器 Origin、无写入工具；数据仅保存在内存中，重启后清空，仅供日常参考，不会自动调用模型或播报）。rc.73 新增纯思考保护（原生模型持续思考却没有正文或工具调用时，尝试中止本次推理、保留已完成的工具结果，并尝试关闭思考继续一次；待办和高思考等级等待更久，可在系统设置中关闭），会话统计会显示触发保护的记录并计入补救过程中服务商已返回的调用用量；没有可用语音服务或播放目标时走纯文字聊天，跳过自动朗读和额外的语音摘要，手机未配置语音合成时也可接收文字回复；首次设置先验证模型能否返回正文、成功后再保存，语音、硬件设备和消息渠道均为可选项。rc.72 还修复了默认对话角色的完整跟随绑定，动态神乐与动态凛的人物和背景分离、动作有调整（桌面 WebGL 网格形变、前台最高 60 FPS，实际帧率取决于设备性能），CoreS3 两套 JPEG 动作重新烘焙；rc.71 带来了避免闪回旧图、CoreS3 实机试用入口、流式口型与桌面立绘视线引导。测试提示：请先备份数据；升级桌面端后，在「设备 → 图片与代码」单独更新设备代码并在板上确认，更新通知会发给所有在线且需要更新的兼容设备；发布说明注明设备端已通过模拟测试、实际流畅度仍待真机验证。从 rc.67 之前升级的，还请到监控页检查有没有不认识的定时拍照计划（rc.67 堵住了没设口令时借监控页越权操作，旧计划仍按本人算）

## 下载安装

最新版 [1.0.0-rc.78](https://github.com/Miska-raligun/kagura-voice/releases/tag/v1.0.0-rc.78)（预发布），到 [Releases](https://github.com/Miska-raligun/kagura-voice/releases) 下载：

| 系统 | 文件 | 怎么装 |
|---|---|---|
| Windows 10/11（64 位） | `Kagura-Setup-x.y.z.exe` | 双击安装。会自动放行防火墙、可选开机自启，装完打开管理界面 |
| Debian / Ubuntu | `kagura_x.y.z_amd64.deb` | `sudo apt install ./kagura_*.deb`，再 `systemctl --user enable --now kagura` |
| 其它 Linux | `Kagura-x.y.z-x86_64.AppImage` | `chmod +x` 后运行 |
| macOS（Apple 芯片 / Intel） | `Kagura-x.y.z-macOS-arm64.zip` / `Kagura-x.y.z-macOS-x86_64.zip` | 解压后拖到「应用程序」 |
| CoreS3 固件（可选） | `kagura-device-x.y.z.zip` | 有 CoreS3 才需要：按包里的「烧录说明.md」上传到设备 |

> 安装包暂未签名，Windows 可能提示「未知发布者」：点「更多信息 → 仍要运行」。
> macOS 版仅临时签名、未经 Apple 公证，系统可能阻止首次打开。`SHA256SUMS` 是校验和。

## 第一次用

1. **打开管理界面**：装好后会自动打开；也可以手动访问 <http://127.0.0.1:5000/admin>（只限这台电脑）。
2. **照「设置 → 首次设置」走**：填模型服务商、模型名和 API Key，先验证模型能否返回正文，成功后再保存。
   只打字聊天的话到这里就能用了：「会话」里直接聊；语音、硬件设备和消息渠道都是可选项，可稍后按需配置。
3. **选怎么和她说话**（有一样就行，清单里每样都会自己打勾）：
   - **手机 / 平板**：「设备 → ＋ 添加手机」扫码，打字、说话、收通知；
   - **飞书 / QQ**：「渠道」里接入；
   - **硬件设备（可选）**：M5Burner 烧好 UIFlow2 固件，在管理界面「设备 → ＋ 添加硬件设备」下载一个 `main.py` 传到设备上，开机它自己连上这台电脑、把代码装好（不用一个个传文件）。
     以后换角色图片、升级设备代码都在管理界面「设备 → 图片与代码」里点一下，不用再连 USB。
4. **要说话就填语音 Key**：「设置 → 语音」填语音识别、合成的 Key（百度、OpenAI 兼容或 MiniMax）。只打字用不着。
5. 想改她的性格，去「Agents → 人设文件」改 `SOUL.md`。

**旧版用户（WSL + OpenClaw）**：看 [docs/migrate-from-wsl.md](docs/migrate-from-wsl.md)——换 Windows 安装版、
继续在 WSL 里跑、或者 Windows 版调用 WSL 里的 OpenClaw，三种做法的步骤和差异都在里面。
最要紧的一条：先运行 `openclaw-startup.ps1 -Stop` 删掉旧的端口转发，否则新服务端占不到端口。

## 能做什么

**设备上**（详见 [docs/device.md](docs/device.md)）

- 点一下说话；连续对话、声控唤醒两种免手模式，说「不聊了」就退出
- 长回复**边生成边播**：第一句合成好就出声
- 拍照问「这是什么」；取景模式手动拍；远程拍照、网页直播、每日定时拍照并播报
- 「三分钟后提醒我关火」「小声一点」「现在几点」本地秒回，不花模型的钱
- 摸摸她、拿起来、摇一摇都会有反应；蓝牙感知你在不在家
- 多个角色（不同性格、声音和形象）一键切换；每个角色的背景图在管理界面直接传
- 设备代码在管理界面在线升级：屏幕上点一下确认，起不来自动回滚

**大脑**（内置 agent 系统，也可以继续接 OpenClaw）

| 能力 | 说明 |
|---|---|
| 人设 | 每个 agent 一套 `SOUL.md` / `IDENTITY.md` / `USER.md` / `AGENTS.md` 等，和 OpenClaw 同名同义，直接拷过来就能用 |
| 记忆 | `MEMORY.md` 加每日笔记；关键词 + 向量混合检索；对话太长时先把要紧的事记下来再压缩 |
| 定时任务 | 一次性 / 间隔 / cron，投递到设备或 IM；活跃时段、失败重试；她自己也能建（「每天八点给我讲新闻」） |
| Heartbeat | 定期按清单检查有没有该告诉你的事，没事就不打扰 |
| 多 agent | 角色之间可以互相发消息、派子任务，有权限矩阵和防失控限制 |
| 外部 agent | 接 Claude Code / Codex / Gemini CLI / OpenCode 等 ACP 编程 agent（不支持 ACP 的走终端方式，Windows 版可用 WSL 里的）；命令与改文件需主人批准（管理界面 / 手机弹窗，飞书 / QQ 回「批准 / 拒绝」）；外部任务可并行分给多个 agent 在独立副本里做；人设、记忆等文件每次改动自动留版本，可看 diff、恢复、撤销 |
| 技能 | 兼容 `SKILL.md` 文件夹格式（OpenClaw / ClawHub 的技能拿来就能用），管理界面里新建、编辑、上传 .zip 技能包；脚本由 agent 直接执行 |
| 执行命令 | 在这台电脑上跑命令和脚本（Windows 用 PowerShell，也可以交给 WSL）；只有主人能触发，IM 里的陌生人拿不到 |
| 联网 | 搜索 + 读网页，问新闻天气价格先查再答。不配也能用（抓必应网页），也可以接博查 / Tavily / Brave / SearXNG，支持代理 |
| 扩展 | pi 格式的扩展：她能自己给自己写工具；可以从 pi 的扩展商店（pi.dev/packages）搜索安装扩展包；支持 MCP 服务器 |
| IM | 飞书、QQ 官方机器人（都不需要公网），陌生人配对制，群里只回 @；记忆跨渠道共享。主人可以在 IM 里发命令：`/status` 看状态、`/model` 换模型、`/agent` 换 agent、`/jobs` 看定时任务、`/restart` 重启服务端（`/help` 看全部） |

## 管理界面

<http://127.0.0.1:5000/admin>：总览 · Agents · 会话 / 聊天 · 记忆 · 技能 · 扩展 / MCP · 定时任务 · Agent 通信 · 渠道 · 设备 · 用量 · 设置。
有新版本时总览页会提示；在线更新通常只下载有变化的代码（约 2MB 以内，rc.64 起），下完自动重启，新版启动出错会自动退回更新前的版本（Node 运行时或安装包本身变了的版本仍要下完整安装包，更新页会写明）。
「会话 / 聊天」里能开新对话，也能在任何已有会话（包括设备上的语音对话）里接着聊；回复边生成边显示、Markdown 渲染，
可以发图片和文件。
设备监控页（拍照、直播）在「设备 → 监控页」里，也可以在手机上打开 `http://<电脑IP>:5000/monitor`（局域网可访问，可设访问密钥）。
**新设备要在「设备」页批准**（第一台自动批准）：没批准的设备照常能聊天，但不能让她执行命令、装扩展——防止同一 WiFi 下有人冒充设备。

## 数据与隐私

所有数据都在你自己的电脑上：Windows `%APPDATA%\Kagura`，Linux `~/.local/share/kagura`。
人设、记忆是普通 markdown 文件，对话与任务在 SQLite 里。备份就拷这个目录；卸载不会删除它。
对外只连你自己配置的模型服务商、百度语音和 IM 平台。

## 端口

| 端口 | 用途 |
|---|---|
| 5000/tcp | 设备接口、监控页、管理界面（管理界面只限本机） |
| 1883/tcp | 内置 MQTT（主动播报、远程拍照） |
| 5001/udp | 设备自动发现服务端 |
| 5002/tcp | 摄像头直播 |

Windows 安装包会自动放行；Linux 如果开了防火墙需要手动放行这四个端口。

## 仓库结构

| 路径 | 内容 |
|---|---|
| [`server/`](server/README.md) | 服务端（TypeScript，打成单文件可执行）：设备接口、agent 系统、IM 渠道、管理界面 |
| [`device/`](docs/device.md) | CoreS3 固件（MicroPython） |
| `contract-tests/` | 黑盒契约测试：只走 HTTP/MQTT/UDP/TCP，对打包好的服务端跑 |
| `docs/` | [开发计划](docs/plan-kagura-agent.md)、[设备使用指南](docs/device.md)、[从旧版迁移](docs/migrate-from-wsl.md) |
| `openclaw-startup.ps1`、`discovery_relay.ps1` | 只给「服务端跑在 WSL 里」的用法：Windows 侧端口转发与 UDP 发现中继 |
| `CLAUDE.md`、`docs/lrn/` | 架构总览 + 按子系统分的踩坑记录（开发必读：动哪块先读哪份） |

## 开发

```bash
cd server && npm ci
npx tsc --noEmit -p . && npx tsc --noEmit -p admin-ui && npx vitest run   # 类型检查 + 单测
node scripts/build.mjs && node dist/kagura.cjs                              # 构建并运行
cd ../contract-tests && KAGURA_SERVER_CMD="node server/dist/kagura.cjs" python -m pytest -q
python3 tools/check_split.py && python3 tools/import_sim.py                # 固件静态检查
KAGURA_SERVER_CMD="node server/dist/kagura.cjs" python3 tools/device_e2e.py   # 固件代码（硬件打桩）对着真服务端跑对话
```

发布：打 `v*` tag，或者改 `server/packaging/release-version.txt` 里的版本号并推送（工作流会在该提交上建 tag）。
GitHub Actions 会构建安装包、在 Windows / Linux 上真装一遍并跑完整契约测试，通过后才发 Release。
带 `-` 的版本（如 `0.1.0-beta.1`）发成预发布。
