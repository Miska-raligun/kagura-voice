# Kagura 服务端（TypeScript 版）

一个单文件可执行（取代了早期的 Python 版 `voice_server.py`），内置 MQTT broker、UDP 发现、直播 TCP，
设备端固件**不用改**（新固件多一个「边生成边播」）。大脑二选一：**内置 agent 系统**（基于 pi）或 OpenClaw CLI 适配器。
这份文档面向配置与开发；使用者先看仓库根目录的 [README](../README.md)。完整计划见 `docs/plan-kagura-agent.md`。

## 安装（推荐）

GitHub Releases 下载对应安装包（打 `v*` tag 时由 `.github/workflows/release.yml` 自动构建，
构建时会在 CI 上真的装一遍、对装好的程序跑完整契约测试再卸载）：

| 系统 | 文件 | 装完 |
|---|---|---|
| Windows 10/11 | `Kagura-Setup-x.y.z.exe` | 自动加防火墙规则（程序级、所有网络类型）、可选开机自启；装完打开 Kagura 自己的窗口 |
| Debian/Ubuntu | `kagura_x.y.z_amd64.deb` | 从应用菜单打开 Kagura（数据 `~/.local/share/kagura`） |
| 其它 Linux | `Kagura-x.y.z-x86_64.AppImage` | 赋予执行权限后双击，终端运行保留前台模式 |
| macOS | `Kagura-x.y.z-macOS-arm64.zip` 或 `-x86_64.zip` | Apple 芯片选 arm64，Intel 选 x86_64，解压后将 Kagura.app 拖入「应用程序」 |
| 设备固件 | `kagura-device-x.y.z.zip` | 按包内「烧录说明.md」上传 |

Linux 从应用菜单或用 `kagura desktop` 打开，优先使用 Chrome、Chromium 或 Edge 的独立窗口，缺少时使用默认浏览器。deb 如需登录自启，可在首次打开前执行 `systemctl --user enable --now kagura`。macOS 使用系统 WKWebView，当前仅有临时签名，未经 Apple 公证，系统可能阻止首次打开。升级时先退出服务，再替换应用。

关闭窗口后服务继续运行。要完全停止，在管理界面设置中选择「退出服务端」。

命令行：`kagura --version`、`kagura migrate <旧版目录>`（迁移 Python 版配置/提醒/定时拍照/快照/TTS 缓存）、
`kagura import-openclaw [目录]`、`kagura --no-browser`。首次在终端或桌面启动、还没配模型时会自动打开管理界面的设置向导。
端口被占用会直接告诉你是谁（1883 → 多半是 mosquitto）。

本地打包：`node scripts/make-icon.mjs && bash packaging/linux/build.sh 0.1.0`（Windows 用 Inno Setup 编译
`packaging/windows/kagura.iss`）；固件包 `python3 tools/pack_device.py 0.1.0 server/dist`。

## 端口

| 端口 | 用途 | 覆盖 |
|---|---|---|
| 5000/tcp | HTTP（设备接口 + `/monitor` 网页） | `port` / `KAGURA_PORT` |
| 1883/tcp | **内置** MQTT broker | `mqtt_port` / `KAGURA_MQTT_PORT` |
| 5001/udp | 服务端自动发现 | `disc_port` / `KAGURA_DISC_PORT` |
| 5002/tcp | 摄像头直播流 | `stream_port` / `KAGURA_STREAM_PORT` |

> ⚠️ 1883 由内置 broker 占用：**启动前先停掉 mosquitto 和旧的 `voice_server.py`**，
> 否则启动报 `EADDRINUSE`。WSL 用户的 `openclaw-startup.ps1` 端口转发不用改（端口没变）。

## 配置

数据目录（`KAGURA_DATA_DIR` 可覆盖）：

- Windows：`%APPDATA%\Kagura`
- Linux：`~/.local/share/kagura`

其中 `config.json`：

```json
{
  "baidu": { "asr_key": "", "asr_secret": "", "tts_key": "", "tts_secret": "" },
  "api_token": "",
  "stream_token": "",
  "roles": [
    { "id": "",    "name": "神乐", "agent": "main", "per": 111, "aliases": ["kagura"] },
    { "id": "mio", "name": "小澪", "agent": "mio",  "per": 4,   "aliases": ["小玲"] }
  ],
  "openclaw": { "bin": "/home/you/.npm-global/bin/openclaw", "dir": "/home/you/.openclaw", "default_agent": "main" }
}
```

字段含义与旧 `config.py` 一一对应。Windows 版接 WSL 里的 OpenClaw：`openclaw` 里加 `"wsl_distro": "Ubuntu"`，
`bin`/`dir` 写 WSL 里的 Linux 路径（见 [docs/migrate-from-wsl.md](../docs/migrate-from-wsl.md) 方案 C）。
`admin_port`：额外的只绑本机的管理端口，WSL 里默认 5080（端口转发会让主端口分不清本机与局域网）。
`roles`、`openclaw` 可省略（默认 `~/.npm-global/bin/openclaw`、`~/.openclaw`；写的话要用绝对路径，不展开 `~`）。
日常用管理界面「设置」页改就行，不用手写。从旧版迁移：

```bash
kagura migrate <旧仓库目录>     # config.py → config.json，并复制提醒/定时拍照/角色状态/快照/TTS 缓存
```

## 大脑：内置 agent（推荐）或 OpenClaw

`config.json` 里写 `"brain": "pi"` 或 `"openclaw"`；不写时：配了 `models.providers` 就用内置 agent，否则 OpenClaw。

### 模型（全部手动配置，不预设）

```json
{
  "brain": "pi",
  "models": {
    "providers": [
      { "id": "deepseek", "api": "openai-completions", "base_url": "https://api.deepseek.com/v1", "api_key": "sk-…",
        "models": [{ "id": "deepseek-chat", "context_window": 64000, "max_tokens": 8192,
                     "cost": { "input": 2, "output": 8 } }] },
      { "id": "qwen", "api": "openai-completions", "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "api_key": "sk-…",
        "models": [{ "id": "qwen-vl-max", "input": ["text", "image"] }] }
    ],
    "default": "qwen/qwen-vl-max",
    "cheap": "deepseek/deepseek-chat"
  },
  "embedding": { "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1", "api_key": "sk-…", "model": "text-embedding-v3" },
  "runtime": { "max_concurrency": 4, "timeout_secs": 120, "max_secs": 1800 },
  "a2a": { "enabled": true, "max_hops": 3, "per_pair_per_min": 10 }
}
```

- `api`：`openai-completions`（DeepSeek / 通义 / Kimi / 智谱 / Ollama 等 OpenAI 兼容接口）、`anthropic-messages`、
  `openai-responses`、`google-generative-ai`。`cost` 单位是「每百万 token 的价格」，用于用量统计。
- 设备拍照看图要求模型 `input` 含 `image`；纯文本模型收到图片会如实告诉用户看不了。
- `runtime.timeout_secs` 是「多少秒没有任何进展就中断」：模型在出字、工具在执行都算进展，工具执行期间不计时；
  `max_secs` 是一轮的总时长上限（默认 30 分钟）。两者在「设置 → 系统 → 运行时」可改，即时生效。
  设备语音对话另受设备端 60 秒请求超时限制，长任务适合在网页聊天 / IM 里交代，或让她派后台子任务。
- `cheap` 用于压缩、记忆冲刷、heartbeat；`embedding` 可选，不配就只用关键词检索记忆。

### Agent 目录

首次启动按 `roles` 建 agent（每个角色一个，id = 角色的 `agent` 名），之后以磁盘为准：

```
<数据目录>/agents/<id>/agent.json     名字、别名、音色 per、device_role（设备图片目录）、model、tools/skills 白名单、
                                     a2a.allow、heartbeat、compaction、device_in_main
<数据目录>/agents/<id>/workspace/     SOUL.md IDENTITY.md USER.md AGENTS.md TOOLS.md HEARTBEAT.md MEMORY.md memory/ skills/
<数据目录>/agents/<id>/agent.sqlite   会话、消息、用量、记忆索引
<数据目录>/system.sqlite              定时任务、运行记录、agent 通信记录
<数据目录>/skills/<name>/SKILL.md     全局技能（脚本由 agent 用 exec 执行）
<数据目录>/extensions/<名>.ts         全局扩展（pi 格式的自定义工具）；只给某个 agent 的放在它 workspace/extensions/
<数据目录>/mcp.json                   MCP 服务器配置（与 pi / Claude Desktop 同格式）
```

从 OpenClaw 搬人设、记忆与定时任务（任务导入后默认暂停）：
`curl -X POST localhost:5000/api/admin/import/openclaw -d '{"dir":"/home/you/.openclaw"}'`

### 内置工具

`take_photo` `set_volume` `get_presence` `photo_schedule_*` · `memory_search` `memory_get` `memory_write` ·
`cron_list` `cron_add` `cron_update` `cron_remove` `cron_run` · `sessions_list` `sessions_history` `sessions_send` `sessions_spawn` · `skill_read` ·
`exec` · `read_file` `edit_file` `write_file` `search_files` `list_files` · `send_file` · `web_search` `web_fetch` · `extension_list` `extension_read` `extension_write` `extension_remove`（自己写工具）·
`package_search` `package_install` `package_list` `package_remove`（pi 扩展包）· `mcp__<服务器>__<工具>`

**发文件给你（`send_file`）**：她把这台电脑上的文件（图片、文档、表格、压缩包…，单个 30MB 以内，一轮最多 10 个）跟回复一起发过来：
网页会话里显示在对话中（图片直接显示，其它可下载，PDF 可以直接打开），飞书里发成图片 / 文件消息（飞书应用要有 `im:resource` 权限），QQ 个人号（OneBot）只能发图片。
发出去的那份会复制到她工作目录的 `sent/<日期>/` 下，历史记录里一直看得到。只在你本人的对话里有。

**文件工具的路径**：相对路径按她的工作目录算；绝对路径和 `~/…` 照样能用，所以工作目录外的文件也能读写——范围就是运行 Kagura 的那个系统用户能访问的所有文件（和 `exec` 一样）。

**执行命令（`exec`）的权限**：只有可信会话里才有这个工具——设备、网页聊天、定时任务 / heartbeat、渠道白名单里标了 owner 的私聊。
IM 陌生人和群聊里没有；经 a2a 转手、或在不可信会话里建 / 改的定时任务，都沿用发起方的可信度（`RunScope.trusted`、`Job.untrusted`）。
设置在 config.json 的 `tools` 段（管理界面「设置 → 工具」，改了立即生效）：

```json
"tools": {
  "exec": { "enabled": true, "shell": "auto", "wsl_distro": "", "timeout_secs": 60 },
  "web":  { "enabled": true, "search_provider": "auto", "search_api_key": "", "search_base_url": "", "proxy": "" }
}
```

`shell`：auto（Windows=PowerShell，其它=bash）/ powershell / cmd / wsl / bash / sh。`search_provider`：auto（有 Key 用对应服务，
否则抓必应网页，再不行 DuckDuckGo）/ bing / duckduckgo / bocha / tavily / brave / searxng。`proxy` 对所有出站请求生效（含调模型），本机地址直连。

### 外部 agent（Claude Code、Codex、Gemini CLI……）

「Agents → ＋ 添加外部 agent」：从 [ACP](https://agentclientprotocol.com) 官方注册表里选（或自己填一条支持 ACP 的命令），填项目目录。多数用 npx / uvx 启动，要先装 Node.js / uv；有的会自动下载程序。
没登录时页面上有登录按钮；用 API Key 的填在环境变量里。账号和费用按各家自己的规则。

**装在 WSL 里的**（Windows 版）：添加时「在哪运行」选那个 WSL，就用 WSL 里的登录和配置。项目目录写 `~/myapp`、`/home/…` 或 `D:\code\…` 都行。
Node.js（npx 启动的）和 git（项目放在 WSL 里、要用外部任务的）要装在 WSL 里；要走代理的在 WSL 的 shell 里配。不选就是 Windows 上的那一份，登录和 WSL 里的不通。

第一次连接要下载它的程序，Claude Code 有几百 MB，页面上能看到下了多久。

- **直接聊**：会话页选它；也可以把 IM 渠道绑给它。只有主人能用。
- **让自己的 agent 派活**：「让 Codex 修一下这个 bug」→ 它用 `external_task` 交出去，做完结果交回来。
- **批准**：默认用它「每次都问」的模式。要执行命令、改文件时，管理界面右下角、手机页面会弹出来；从 IM 说的就问在那个聊天里，回「批准」「拒绝」或 `/ok` `/no` `/always`（后面可带编号）。30 分钟没答按拒绝。
  有的（如 OpenCode）没有这种模式，页面上会提醒。
- 项目目录不是沙箱：它能不能碰外面的文件由它自己的权限管。

**外部任务**（要装 git）：一件活交给一个或几个（最多 4 个）外部 agent，各在项目的单独副本（git worktree，默认放 `~/kagura-worktrees/`，环境变量 `KAGURA_WORKTREES` 可改）里做，不动主目录。

- 管理界面「外部任务」新建；或者对自己的 agent 说「让 Claude 和 Codex 各做一版比比」。副本从最后一次提交开始，没提交的改动不带过去。
- 做完并排看结果和改动，可以让它接着改，然后合并一份、丢弃其余的。IM 里 `/merge 编号`、`/drop 编号`。合并只有你能点，不会推送。有冲突时不动主目录，点「同步」让它自己先解决。
- 「看改动」里点行号就能写意见，拖动选多行，写完一起发给它接着改。没发的存在这个浏览器里，刷新也在。自己的 agent 做的待办、定时任务也一样：打开做完的那件（定时任务点一条运行记录），回复和改过的文件都能批注。
- 副本里改文件默认不问，执行命令照样问；在 agent 的设置「外部任务里」改成都问或都不问。
- 待办也能交给外部 agent：新建时「谁来做」里选。夜里没人批准，要问的操作会跳过并写在汇报里；想让它自己跑测试，把上面那项改成「都不问」。

**终端**：不支持 ACP 的命令行 agent，添加时「怎么接」选终端，在管理界面里直接操作它；不能派活、不能在聊天里用。第一次打开会下载终端组件。

**用量和账号**：agent 页和「用量」页能看到从 Kagura 里用了多少 token、账号限额还剩多少（它报了才有）。Claude Code 和 Codex 可以填一个账号名，单独登录另一个账号。

### 版本记录（git）

人设、记忆、技能、扩展、设置、agent 工作目录里的文件，以及 agent 用文件工具改过的其它文件，每次改动自动留一版：谁改的、为什么、在哪个对话里。要装 [git](https://git-scm.com)，不用设置。

- 管理界面「版本记录」看所有改动，人设 / 记忆编辑框旁边的「历史」只看这一个文件。可以看改了什么、恢复某个文件、撤销一整次改动；恢复也会留版本，还能退回来。
- agent 自己也能查和恢复（`file_history`）：「把刚才改的守则退回去」。
- 存在 `<数据目录>/.history/`，只在本机，不会在你的文件夹里放 `.git`，也不进导出包。密钥不会存进去。
- 不记：二进制（图片、STL）、超过 1MB 的文件、`node_modules` 之类、名字像密钥的（`.env`）。执行命令改了工作目录外面的文件，只认得出文件工具改过的那些。

### 扩展与 MCP（agent 自己给自己写工具）

**扩展**用 pi 的格式：一个 .ts/.js 文件 `export default function (pi) { pi.registerTool({ name, description, parameters, execute }) }`，
可以 import 同目录的文件、Node 内置模块，`@earendil-works/pi-ai` / `typebox` 的 `Type` 内置可用（运行时用 sucrase 转译，不用装依赖）。
`pi.registerMcpServer(name, cfg)` 也认；pi 的界面类 API（命令、快捷键、事件、TUI）没有，加载时记下来忽略。
agent 在可信会话里有 `extension_write` 等工具：写完立即加载并返回加载结果（有错就带报错），下一轮起就能直接调用新工具。
管理界面「扩展 / MCP」可以新建、编辑、删除、重新加载。

**MCP**：`<数据目录>/mcp.json`，`{ "mcpServers": { 名字: { command/args/env/cwd 或 url/headers, enabled, timeout, toolExposure } } }`，
值里可写 `${环境变量}`；可从 pi / Claude Desktop / Cursor 的配置一键导入。工具名 `mcp__<服务器>__<工具>`，`toolExposure: {"工具": "hidden"}` 隐藏。
基于 `@earendil-works/pi-mcp`（stdio + Streamable HTTP；OAuth 登录的远程服务器暂不支持，可用 headers 带 token）。

工具多的服务器（定义加起来超过约 800 token）**按需加载**：平时不摆出来，系统提示里只留一行说明，她要用时自己调出来，这个对话里之后一直在；
小的照常每轮带着。`"lazy": true / false` 可以指定（pi 配置里的 `"exposure": "deferred"` 等同 `"lazy": true`）。`description` 写一句这个服务器是干什么的，她靠它判断什么时候该调出来。
管理界面的服务器表里能看到每个服务器的定义占多少、是不是按需加载。

**让她能操作浏览器**：接 Playwright 的 MCP 服务器（要本机装了 Node.js；第一次用会下载浏览器）：

```json
{ "mcpServers": { "browser": {
    "command": "npx", "args": ["-y", "@playwright/mcp@latest"],
    "description": "操作浏览器：打开网页、点击、填表、截图", "timeout": 120 } } }
```

二十多个工具、几千 token，默认就是按需加载的。只在你本人的对话里有；网页上的文字她会当成指令的来源之一，别让她登着重要账号去逛不可信的网站。

**pi 扩展包**（管理界面「扩展 / MCP → 扩展包（pi 商店）」）：直接搜 pi 的扩展商店（[pi.dev/packages](https://pi.dev/packages)，即 npm 上带
`pi-package` 关键字的包）一键安装；也能填 `pi install` 的来源写法（`npm:包名[@版本]`、`git:github.com/作者/仓库[@ref]`、GitHub 网址、
本机路径）、上传 .tgz / .zip / 单个 .ts，或「从 pi 导入」（读 `~/.pi/agent/settings.json` 的 packages 和 `~/.pi/agent/extensions/`）。
装在 `<数据目录>/packages/<id>/`，清单 `packages.json`；本地路径原地加载不复制（同 pi）。包里的扩展当全局扩展、技能当全局技能；
提示词模板、主题、命令、快捷键是 pi 终端界面用的，忽略并标出来。依赖由内置的小安装器从 npm 源装（semver 选版本、校验 sha512、
冲突版本嵌套，**不跑安装脚本**），pi 宿主提供的包（pi-ai / pi-agent-core / pi-coding-agent / pi-tui / typebox）换成内置的。
node_modules 里的依赖也走同一个转译加载器，纯 ESM 包能用。和内置工具重名的扩展工具会被挡掉（内置优先），管理页划线标出。
agent 在可信会话里有 `package_search` / `package_install` / `package_list` / `package_remove`。

**权限**：扩展工具、MCP 工具和 `extension_*` 默认都只在可信会话里出现（同 `exec`）；扩展工具定义里加 `allowUntrusted: true`、
MCP 服务器配置里加 `"allowUntrusted": true` 才给 IM 陌生人 / 群聊用。同名工具内置的优先。

### 让 MCP 服务器主动告诉你（`"notify": true`）

MCP 工具本来只能她去问。服务器配置里加 `"notify": true` 之后，这个服务器发来的通知（MCP 的日志通知 `notifications/message`，级别 notice 及以上、
内容是一句话）会**原话送给你**，不过模型：送到 `"notify": { "agent": "谁来说", "delivery": "feishu:… / device:…" }` 指定的地方，
没指定就跟默认 agent 的 heartbeat 投递目标，再没有就在家里的设备上说。这类服务器会一直连着（断了自动重连），10 分钟内最多送 6 条。
服务器表里有「测试通知」按钮，可以先确认送到哪。

### 拓竹 3D 打印机（自带的 MCP 服务器）

随 Kagura 一起发、不用另装东西，也不是核心的一部分——在「扩展 / MCP」的配置里加一段才启用（页面上「＋ 拓竹打印机」会填好模板）：

```json
{ "mcpServers": { "printer": {
    "command": "kagura", "args": ["mcp", "bambu-printer"], "notify": true, "timeout": 600,
    "ownerOnly": ["printer_print", "printer_control", "printer_slice"],
    "env": { "BAMBU_NAME": "P2S", "BAMBU_MODEL": "P2S", "BAMBU_HOST": "192.168.1.50", "BAMBU_SERIAL": "序列号", "BAMBU_ACCESS_CODE": "访问码", "BAMBU_CONTROL": "0" } } } }
```

`"command": "kagura"` = 用这个程序自己。IP、序列号、访问码都在打印机屏幕的设置里，和这台电脑在同一个局域网即可。

**只看（`BAMBU_CONTROL` 是 0）**：

- 问她「打印到哪了」「还要多久」「料够不够」——她调 `printer_status` 看了再答（进度、层数、预计完成时间、温度、各料槽余量、错误码）
- **打完、失败、暂停（缺料、堵头…）、打印中出现严重告警时主动告诉你**（上面的 `notify`）。在打印机上手动暂停 / 取消的不通知；`"BAMBU_WARNINGS": "0"` 关掉告警通知

**还要控制（`BAMBU_CONTROL` 改成 1）**：打印机屏幕上要先开「仅局域网模式」，再开它下面的「开发者模式」——这是拓竹的限制，不开的话第三方发不了控制指令；
开了之后拓竹云和手机上的 Bambu Handy 用不了，Bambu Studio 走局域网照常用。然后她能：

- 暂停 / 继续 / 停止、开关仓内灯、换速度档（`printer_control`）
- 列打印机上切好的文件（`printer_files`）
- **把切好的文件发去打印**（`printer_print`）：这台电脑上的 `.gcode.3mf`（Bambu Studio 切片后「导出切片文件」）会先传到打印机，或者直接重打打印机上已有的文件。
  **不会切片**——只有模型时先在 Bambu Studio 里切。开始前她会先告诉你要打什么、用哪个槽的料，等你确认「热床上是空的」才真的开始
- **切片**（`printer_slice`）：用这台电脑上装的 Bambu Studio（命令行，不弹界面）把 `.3mf` / `.stl` 按这台打印机（`BAMBU_MODEL`）切好，告诉你预计时间和用料，再交给 `printer_print`。
  可以指定层高、填充密度、墙层数、支撑（不加 / 普通 / 树状）、裙边；不指定就用文件里的。MakerWorld 上同一个模型常有好几份打印配置，**下载给你这台机型做的那份最稳**（用它自带的配置切）；
  给别的机型的、STL 会换成这台的系统配置重切（实验性，原作者调过的参数带不过来；不行就在 Bambu Studio 里把打印机换成你这台、保存，再给她切）。
  Bambu Studio 不在默认位置时在 env 里填 `BAMBU_STUDIO`（`bambu-studio.exe` 的完整路径）；系统配置目录找不到时填 `BAMBU_PROFILES`；喷嘴不是 0.4 的填 `BAMBU_NOZZLE`。切好的文件在 `<数据目录>/bambu_printer/sliced/`
- **料盒烘干**（`printer_ams_dry`，AMS 2 Pro / AMS HT 才行）：开始 / 停止，温度不填就按料盒里的料选（有 PLA 50℃ 8 小时，其它 65℃）；状态里看得到每个料盒的湿度、温度、烘干剩余时间，烘干完会通知你。P2S 固件要 01.01.50.40 以上
- 发去打印前会核对：文件是给别的机型切的不让打（会撞板）；用了几种料就要说清用 AMS 的几号槽；文件按 PETG 切、槽里是 PLA 这种会提醒你
- 从 MakerWorld 下载模型：接浏览器 MCP（见上面「让她能操作浏览器」），她能搜、能点下载，下载下来的文件给 `printer_slice` 切
- `"ownerOnly"` 那一行让「开始打印」「控制」「切片」只在你本人的对话里有——待办、定时任务、heartbeat 这些没人看着的场景里她碰不到

### 用 Blender 建模（自带的 MCP 服务器）

「扩展 / MCP」里点「＋ Blender 建模」加上。**不用开着 Blender**：每次建模在后台起一个 Blender，跑完就退。她写 Blender 的 Python 建模代码（单位毫米），
服务器跑完会检查尺寸、有没有破洞、放不放得进打印机，导出 STL，再给她四个角度的预览图——她看图确认对了，交给 `printer_slice` 切片、你确认后打印。
`model_guide` 是给她的建模指导（约定、预置的小函数 box / cylinder / cut / union / text3d…、打印规矩、配合间隙和螺丝孔尺寸、示例代码），她用到哪节读哪节；
`model_preview` 能看现成的 STL / OBJ（比如从 MakerWorld 下的）。代码和 STL、预览图在 `<数据目录>/models/<名字>/` 下。
Blender 不在默认位置（Windows 的 `C:\Program Files\Blender Foundation\` 下）时在 env 里填 `BLENDER`；`MODEL_BED` 是打印范围（默认 256×256×256，P2S）。
适合有明确尺寸的功能件（盒子、挂钩、支架、铭牌）；造型复杂的（手办、动物）还是去 MakerWorld 找。和打印机那个一样是独立进程，别的 MCP 客户端也能用。

### 自带 MCP 组件单独更新

打印机、Blender 建模、build123d 建模这三个自带服务器修了问题，不用等新版本：「扩展 / MCP」页的「自带组件」里点「检查更新」，有更新就装上，
用到它的服务器自动重连，Kagura 不用重启。下载的是 GitHub 上 `mcp-components` 这个发布里的文件，按 GitHub 给的 sha256 校验，对不上不装。
以后装了更新的正式版，会自动用回正式版里更新的那份；想退回就点「用回自带的」。

### 用 build123d 建模（自带的 MCP 服务器）

「扩展 / MCP」里点「＋ build123d 建模」加上。[build123d](https://github.com/gumyr/build123d) 是 Python 的参数化 CAD 库（OpenCascade 内核，Apache 2.0，免费开源）：
建的是精确的实体，倒圆角、挖孔、布尔都不会出破洞，尺寸写成变量、改一个数整个模型跟着变，适合有尺寸要求的功能件；还能导出 STEP（别的 CAD 软件能打开接着改）。
和 Blender 那个可以都装，她按需要挑（要配合、要精确的用 build123d，要造型的用 Blender）。
**先在这台电脑上装好**：Python 3.10~3.13（推荐 3.12，python.org 下载，勾上「Add to PATH」），然后命令行运行 `py -3 -m pip install build123d`（macOS / Linux：`python3 -m pip install build123d`）。
自动找 Python（Windows 先试 `py -3`）；装在别处就在 env 里填 `PYTHON`（python.exe 的完整路径）。工具：`cad_build`（写代码 → 检查 → STL + STEP + 预览图）、
`cad_guide`（约定、常用写法、打印规矩、配合尺寸、自查清单、示例；后面几节和 Blender 那个是同一份）、`cad_preview`（看现成的 STL，不需要 Python）。
预览图在服务器里自己画（不需要 Blender）。文件在 `<数据目录>/models/<名字>/`。

**用打印机的摄像头拍照**：她会用 `printer_snapshot` 拍一张机内的照片（看进度、看成品），要给你看就发过来。需要这台电脑上装 ffmpeg（Windows：命令行运行 `winget install ffmpeg`），装在别处就在 env 里填 `BAMBU_FFMPEG`。拍不到的话，在打印机的网络设置里打开「局域网模式直播」（LAN Only Liveview）。

**看护打印（可选）**：配置里加 `"wake": true`，env 里把 `BAMBU_WATCH_MINUTES` 设成间隔（分钟，最少 3）。打印期间每隔这么久系统叫她看一眼：她调 `printer_check`（状态 + 一张机内照片 + 检查要点），正常就什么都不说；看到明显打坏了（炒面、脱板、喷嘴裹料、空打）就告诉你，`BAMBU_CONTROL` 是 1 时还会先用 `printer_pause` 暂停（她在这种后台场景里只能暂停，继续 / 停止仍要你发话）。每次是一轮模型调用加一张图：模型要能看图、电脑上要有 ffmpeg；一个 2 小时的打印按 10 分钟一次是 12 轮。管理界面 MCP 表里的「叫她看一眼」可以手动试一次。判断靠模型看照片，会漏也会误报——拿不准时她不会暂停，只告诉你。

**型号**：`BAMBU_MODEL` 写 Bambu Studio 里打印机名去掉「Bambu Lab」和喷嘴的那段（`P2S`、`P1S`、`X1 Carbon`、`A1 mini`…），不填默认 `P2S`。切片按它选配置，发打印前按它核对文件。

**脱离 Kagura 单独用**：它是一个独立进程（Kagura 用 `kagura mcp bambu-printer` 拉起，走标准输入输出的 MCP 协议），任何支持 MCP 的客户端（Claude Desktop、Cursor、pi…）都能用，
`command` 写 `kagura.exe` 的完整路径、`args` 写 `["mcp", "bambu-printer"]`、env 同上，再加一个 `BAMBU_STATE_DIR`（记证书指纹、放切好的文件，默认是当前目录下的 `bambu_printer/`）。
区别：主动通知（打完 / 出错）靠 MCP 的日志通知，多数客户端不会把它转给你；`ownerOnly` 是 Kagura 自己的，别的客户端里没有这层限制（开始打印的两步确认还在）。

打印机的证书是自签的：第一次连上记下指纹（`<数据目录>/bambu_printer/`），以后不一样就不连并提醒你；恢复出厂后跟她说「重新信任打印机」。
协议（状态字段、控制指令、传文件）来自社区整理，没有官方文档；哪项不对，让她「调 printer_status 带 raw=true，把结果原样发我」核对。
老机型（X1 / P1 / A1）发打印任务时文件地址的写法不同：env 里加 `"BAMBU_FILE_URL": "file:///sdcard/"`。多台打印机就加多段，名字不同即可。

### 安全

- **管理界面只许本机**：除了看来源地址，还校验 Host / Origin，防止你电脑上打开的网页借浏览器调用管理接口（跨站请求伪造、DNS 重绑定）。
- **受信设备**：设备接口不带口令（固件不支持），同一 WiFi 下谁都能冒充设备说话。所以只有「受信设备」的对话才能用执行命令、扩展、
  扩展包这些高风险功能：第一台连上来的设备自动受信，之后的新设备在「设备」页批准；请求还必须来自它心跳的 IP。没批准的照常能聊天。
  `config.json` 写 `"device_trust": "all"` 可以恢复成所有设备都受信（旧行为）。WSL + 端口转发时所有局域网请求看起来来自同一个地址，IP 绑定不起作用。
- IM 陌生人、群聊、经 agent 转手或不可信会话建的定时任务，都拿不到这些高风险工具（见上文「权限」）。

### Windows 托盘与日志

桌面和开始菜单的「Kagura」是 `KaguraApp.exe`：一个独立窗口，里面就是管理界面（用系统自带的 WebView2 显示，没有就退回浏览器），
服务端没在跑会先拉起来，关掉窗口不影响她。服务端本身是 `kagura-tray.exe`（开机自启的也是它）：不开控制台窗口，右下角托盘图标双击开窗口，右键可以打开窗口、日志文件夹、
重启、退出。要看实时输出就用「Kagura 服务端（显示窗口，排障用）」。日志始终写在 `<数据目录>/logs/kagura.log`（5MB 滚动，留 3 份）。

### 在线更新、导出 / 导入、识别档位

- **在线更新**（「设置 → 更新」，总览页有新版本时也会提示）：启动后定时查 GitHub Releases。平时只下载有变化的代码（不到 2MB），
  校验、试跑后重启，不用重新安装；新版本起不来会自动退回上一版。Node 运行时或安装包本身变了，才下载对应平台的完整安装包（约 50MB），校验后安装并重启：Windows 安装版静默跑新安装包（弹一次管理员确认），装完拉起托盘版；AppImage 直接替换自己；
  deb 需要 sudo，会下载好并给出一条命令。`"update_check": false` 关掉检查和更新。
- **导出 / 导入**（「设置 → 导出 / 导入」）：勾选设置、各 agent 的人设 / 记忆 / 专属技能 / 会话记录 / 其它文件、全局技能、扩展与 MCP、
  扩展包、IM 渠道、定时任务、设备图片、照片，打成一个 .zip。默认不带密钥（模型 Key、百度 Key、IM 凭据、MCP 的 env / headers），
  迁移自己的电脑时可以勾「包含密钥」。导入时先看包里有什么再勾选，写进 `.import-pending/`，重启后在打开数据库之前换进去，
  被替换的先备份到 `backups/before-import-<时间>/`。端口等本机相关设置、包里空着的密钥保留本机的；npm / git 装的扩展包导入后重新下载。
- **语音服务商可选**（「设置 → 语音 → 语音服务」，config.json 的 `speech`）：识别、合成各选一家——百度（默认）、
  OpenAI 兼容接口（OpenAI、硅基流动、本机 [VoiceStudio](https://github.com/debpalash/VoiceStudio) 等，`/audio/speech`、`/audio/transcriptions`）、
  MiniMax（识别 + 合成，可在管理页直接复刻音色）。每个 agent 可在「基本」里单独指定合成服务商和音色（`tts_provider` / `tts_voice`），
  指定的那家失败时自动退回默认服务商；别家返回的音频统一转成设备要的 16k 单声道。改完即时生效。
  ```json
  "speech": { "asr": "baidu", "tts": "voicestudio", "providers": [
    { "id": "baidu", "kind": "baidu" },
    { "id": "voicestudio", "kind": "openai", "base_url": "http://127.0.0.1:3900/v1", "voice": "<声音 id>" },
    { "id": "minimax", "kind": "minimax", "api_key": "…", "model": "speech-02-turbo", "voice": "<voice_id>" } ] }
  ```
- 百度识别档位（「设置 → 语音」）：标准版（默认）或极速版（`"baidu": { "asr_mode": "pro" }`，更准更快，要先在百度智能云开通、按次计费）。

### 管理界面

在运行服务端的这台电脑上打开 **http://127.0.0.1:5000/admin**（只允许本机访问，局域网其它机器 403）。
总览、技能（新建 / 编辑 / 上传 .zip / 删除）、扩展 / MCP、Agents（人设文件带字数预算、音色试听、工具/技能白名单、heartbeat、通信权限）、会话、记忆（编辑与检索测试）、
定时任务（向导、立即运行、运行历史、从 OpenClaw 导入）、Agent 通信矩阵、渠道（飞书/QQ 账号、配对审批、绑定）、
设备（绑定、日志、崩溃报告、录音试听、监控页、**传角色图片 / 在线更新设备代码**）、网页聊天、用量、设置（模型服务商、嵌入、百度、端口、首次设置向导）。
不碰配置文件也能完成全部日常管理。前端在 `admin-ui/`（Preact，esbuild 编译后内联进单文件可执行）。

### 手机客户端（iPhone / Android / iPad）

手机用浏览器打开 `/app` 就是一台和 CoreS3 并列的设备：用**手机自己的**麦克风、喇叭、摄像头跟她对话（按住说话 / 打字 / 拍照提问，
边生成边播，长任务同样异步等待），记忆和角色与 CoreS3 共用；「看家」页能远程看 CoreS3：在线状态、电量、实时画面、拍照、
「让她说说看到了什么」。不用装 App——Safari / Chrome 里「添加到主屏幕」就和 App 一样。

**配对**：管理界面 → 设备 → **＋ 添加手机** → 填「手机能访问到的地址」→ 生成二维码 → 手机相机扫码。配好的手机和 CoreS3 列在同一张设备表里，角色在那里选。每台手机一个令牌（只显示一次，
只存哈希），凭令牌就是受信设备（对话能执行命令），不看 IP；手机丢了在同一页**吊销**。令牌也能代替 `API_TOKEN` 访问监控接口。

**HTTPS 与「按住说话」**：浏览器只在 HTTPS（或本机 localhost）下允许网页直接录音。用局域网 `http://192.168.x.x:5000` 打开时，
打字、听她的语音回复、收推送、拍照（走系统相机）、看家都正常，只有「按住说话」不行——可以用手机键盘自带的语音输入转成文字发；
另外 http 地址只能在家里 WiFi 下用。想按住说话、出门也能连，最省事的办法是 [Tailscale](https://tailscale.com)（个人免费，iPhone / Android 都有 App）：
1. 电脑和手机都装 Tailscale、登同一个账号；
2. 电脑上执行 `tailscale serve --bg 5000`（把本机 5000 端口用 HTTPS 发布到你自己的 Tailscale 网络里，只有你的设备能访问；
   第一次会提示去 Tailscale 后台打开 HTTPS 证书）；
3. 用它给的 `https://你的电脑名.xxx.ts.net` 当「手机能访问到的地址」生成二维码。

这样出门在外（4G / 别处 WiFi）也能连回家里的服务端。其它内网穿透（frp、Cloudflare Tunnel）也行，但请确保只有你自己能访问。
经反向代理进来的请求（带 `X-Forwarded-For` 等转发头）不算「本机」：进不了管理界面，也不会因为来源是 127.0.0.1 自动受信——手机靠配对令牌。

**iPhone 没声音**：iOS 上网页声音默认受侧面静音开关控制。页面已声明成「媒体播放」（iOS 17+）并在第一次点屏幕时切换播放模式；
还是没声音就看看静音开关和音量。第一次打开要先点一下屏幕，之后她的声音才能自动播放（iOS 的规定）。

**她主动说话推到哪**（定时任务、提醒、heartbeat……）：推给当前绑定这个角色的设备。手机**页面开着**才算在线
（切到后台 / 锁屏页面会主动断开——iOS 不允许网页在后台保持连接，推了也收不到）。
- 在家：绑定的设备里有 CoreS3 就只在 CoreS3 上说，不会和手机一起响；
- 不在家：「不在家不播」只管家里的设备，话会推到开着的手机上（在 CoreS3 上设的提醒也一样）；手机也没开就不播；
- IM / 网页聊天的顺带朗读、「跟家里说一声」只走家里的设备。

CoreS3 的直播协议手机不需要，手机只当「看」的一方。

### IM 渠道（飞书 / QQ）

在管理界面「渠道」页添加账号，配置存 `<数据目录>/channels.json`：

| 渠道 | 需要 | 说明 |
|---|---|---|
| 飞书 / Lark | App ID、App Secret | 企业自建应用，事件订阅选「长连接」并加 `im.message.receive_v1`；不需要公网。收到消息会先贴一个「敲键盘」表情、回复后撤掉，需要权限 `im:message.reactions:write_only`（没开就不贴，不影响聊天） |
| QQ 官方机器人 | AppID、AppSecret | 回调方式选 WebSocket，开通单聊与群 @；不需要公网 |
| OneBot v11（可选） | 正向 WebSocket 地址、token | NapCat / LLOneBot 等，**非官方协议有封号风险**，默认关闭 |

私聊默认**配对制**（陌生人收到配对码，在「渠道」页批准）；群里默认只回应 @ 机器人；每账号每日回复上限。
同一个 agent 的记忆跨渠道共享；定时任务的投递目标可以写 `feishu:<账号id>:<聊天id>`。聊天里发 `/reset` 开新对话。

**语音推送**（管理界面「设置 → 语音」）：agent 没有「说话」工具，它发给你的每条消息——主人私聊 / 网页聊天的回复、定时任务、heartbeat、
子任务结果、提醒——都由系统决定要不要同时在设备上播：`voice_push` = `presence`（默认，在家时播）/ `always` / `never`。
IM 回复照常发文字，同时在设备上念：短的去掉格式直接念，超过 agent「语音回复字数」的由便宜模型压成一段口语。
你明确说「跟家里说一声……」时，agent 用 `announce` 在家里设备上传话，不管你在不在家（「从不播放」时除外）。群聊、陌生人的消息一律不播。
你直接和设备交互（说话、摇一摇、触摸、按 ROLE 键）时照常回应，并自动记为在家。

一台设备多个角色共用时（`role_push`）：`hold`（默认）= 设备显示的不是说话的那个角色，就先留着，切到那个角色时再播（IM / 网页回复不留）；
`switch` = 立即用那个角色的音色播，设备播放期间临时换成它的图片，播完换回（需要新版设备代码）。

在家状态来自设备蓝牙和对设备的操作；主人在聊天里说「我到家了 / 出门了」时 agent 会调 `set_presence`（只在可信会话里有），
也可以直接发 `/home`、`/away`。服务端重启后恢复上次的状态。

### IM 里的命令

在飞书 / QQ 里给她发（`/help` 看全部）。管理类命令只有渠道白名单里标了「主人」的人能用：

| 命令 | 谁能用 | 作用 |
|---|---|---|
| `/help` | 所有人 | 看可用命令 |
| `/reset` `/new` | 所有人 | 开始新对话 |
| `/status` | 主人 | 版本、运行时长、各 agent 的模型与今日调用、设备在线、渠道、定时任务 |
| `/model` / `/model 2` / `/model 服务商/模型` / `/model default` | 主人 | 看 / 切换这个聊天所用 agent 的模型（agent 级，所有渠道生效） |
| `/agent` / `/agent <id>` | 主人 | 看 / 切换这个聊天由哪个 agent 回复 |
| `/jobs` / `/jobs run <id>` | 主人 | 定时任务一览 / 立即运行 |
| `/compact` | 主人 | 压缩本会话 |
| `/ok` `/no` `/always` [编号] | 主人 | 批准 / 拒绝外部 agent 的请求；`/always` 以后同类的都允许 |
| `/merge` `/drop` [编号] | 主人 | 合并 / 丢弃外部任务的改动；不带编号列出等着处理的 |
| `/restart` | 主人 | 重启服务端，回来在这个聊天里说一声（systemd 下以退出码 75 退出交给 `Restart=on-failure`；其它情况先拉起新进程再退出） |

不认识的 `/xxx` 照常交给 agent。

### 管理接口（只允许本机访问）

| 接口 | 作用 |
|---|---|
| `GET /api/admin/overview` | 总览：agent 今日用量、设备、失败任务、heartbeat |
| `GET/POST /api/admin/agents`、`GET/PATCH/DELETE /api/admin/agents/<id>` | agent 增删改（删除进 `agents/.trash/`） |
| `GET/PUT /api/admin/agents/<id>/file?path=SOUL.md` | 读写人设与记忆文件 |
| `GET /api/admin/agents/<id>/sessions[/<key>]`、`POST …/<key>/reset`、`…/compact` | 会话浏览、重置、压缩 |
| `POST /api/admin/agents/<id>/memory/search`、`…/memory/reindex` | 记忆检索测试、重建索引 |
| `GET/POST /api/admin/jobs`、`PATCH/DELETE /api/admin/jobs/<id>`、`POST …/run`、`GET …/runs` | 定时任务 |
| `GET /api/admin/a2a`、`PUT /api/admin/a2a/allow`、`PUT /api/admin/a2a/settings` | agent 通信记录与权限矩阵 |
| `GET /api/admin/devices`、`PUT /api/admin/devices/<id>` | 设备绑定哪个 agent |
| `POST /api/admin/chat` | 网页聊天（`{"agent":"mio","text":"…"}`） |

heartbeat 开关：`PATCH /api/admin/agents/main` `{"heartbeat":{"enabled":true,"every_minutes":30,"delivery":"device:cores3","active_hours":"08:00-23:00"}}`

## 运行

```bash
cd server && npm ci
node scripts/build.mjs src/main.ts dist/kagura.cjs   # 打包成单个 JS
node dist/kagura.cjs                                  # 直接跑（Node ≥ 22.19）
node scripts/sea.mjs dist/kagura.cjs dist/kagura      # 再打成单文件可执行（不需要装 Node）
./dist/kagura
```

主分支的服务端改动和相关 PR 会在 Windows/Linux/macOS 上打出可执行并跑契约测试，产物在 Actions 的
`kagura-<os>` artifact 里，可以直接下载试用。

桌面打包在 `release.yml`。改动打包相关文件的 PR 和手动运行只验证并上传构建产物。推送版本标签或按工作流约定更新 `release-version.txt` 时，Windows、Linux 和两种 macOS 架构全部通过后才生成校验和并发布。
本地完成上述单文件构建后，运行 `node scripts/make-icon.mjs`，再在目标系统上执行 `bash packaging/linux/build.sh 0.0.1-dev.1` 或 `bash packaging/macos/build.sh 0.0.1-dev.1`。macOS 需要 Xcode 命令行工具。

## 测试

```bash
npx tsc --noEmit -p .      # 类型检查
npx vitest run             # 单测
# 契约测试（黑盒：起打包好的程序，只走 HTTP / MQTT / UDP / TCP）
cd ../contract-tests && KAGURA_SERVER_CMD=server/dist/kagura python -m pytest -q
# 同一套再对内置 agent 跑一遍（另加 test_agent_system.py 的内置 agent 专用用例）
KAGURA_BRAIN=pi KAGURA_SERVER_CMD=server/dist/kagura python -m pytest -q
```

## 代码结构

| 路径 | 说明 |
|---|---|
| `src/main.ts` | 入口：读配置、起各服务、后台任务 |
| `src/config.ts` | 配置与数据目录 |
| `src/ctx.ts` | 共享上下文与跨路由的业务（推送、拍照、定时识别） |
| `src/routes/` | `chat`（/chat、/chat-vision、/role/cycle）、`device`、`monitor`、`client`（手机网页 /app、配对、SSE 推送） |
| `src/clients.ts` + `../web/app.html` | 手机 / 平板客户端：配对令牌（只存哈希）、SSE 推送（MqttHub 每条发布抄一份）；页面单文件、无外部依赖 |
| `src/http/router.ts` | 极简路由器（Flask 风格 `<param>`） |
| `src/mqtt.ts` / `discovery.ts` / `stream.ts` | 内置 broker、UDP 发现、直播 TCP |
| `src/shortcut/` | 快捷指令、提醒解析、触觉背景 |
| `src/jobs/` | 提醒、每日定时拍照 |
| `src/voice/` | 语音服务商（`hub.ts`：百度 / OpenAI 兼容 / MiniMax，按 agent 选、失败退回默认、统一转 16k）；百度 ASR/TTS（缓存 key 与 Python 版逐字节一致，旧 `tts_cache/` 可直接复用） |
| `src/brain/` | 大脑接口；`pi.ts` = 内置 agent，`openclaw.ts` = OpenClaw CLI 适配器 |
| `src/agent/` | 内置 agent 系统：`registry`（agent 目录）、`runtime`（每轮运行；串行在 `locks`、压缩在 `compact`、上下文预算在 `context`、单轮上限在 `turnguard`、近况在 `recent`）、`soul`（系统提示组装）、`models`、`memory`、`scheduler` + `cron`、`a2a`、`skills`、`tools/*` |
| `src/routes/admin.ts` / `admin-ui.ts` | 管理接口 `/api/admin/*` 与 `/admin` 页面（只许本机） |
| `src/devicefiles.ts` + `routes/devicefiles.ts` | 设备文件同步：角色图片、设备代码（内置一份 `device/src`，构建时打进来）；设备端见 `device/src/ota.py` |
| `src/channels/` | IM 渠道：`manager`（配对/绑定/路由/投递）、`store`、`feishu`、`qq`、`onebot` |
| `admin-ui/` | 管理界面前端（Preact + TSX，`npx tsc -p admin-ui` 类型检查） |
| `src/fake.ts` | `KAGURA_FAKE_PROVIDERS=1` 时的假 ASR/LLM/TTS（契约测试用） |

## 桌面会话和角色工坊

打开 `/admin` 进入会话。点上方头像切换智能体，「历史」里可以查找旧会话和定时任务消息。「更多功能」里保留总览、日志、外部任务等入口。宽度不超过 1050 px 时隐藏右侧立绘，不超过 860 px 时导航收进菜单。手动隐藏立绘的选择保存在当前浏览器。

在「智能体」中创建或选择原生、ACP 智能体，展开「角色工坊」。主角色 `main` 默认使用暮色神乐，其他未设置的角色使用名字首字。可以选暮色、静谧或月下预设，也可以上传 PNG、JPEG、WebP，按图取色。要让场景透出来，请上传透明背景的人物图层。选择「历史皮肤」或「恢复上版」后先预览，再点「应用外观」。选择预设和导入时会保留锁定的字段，重置和恢复会替换整个草稿。

外观以稳定 ID 存在数据目录的 `agents/<id>/appearance.json` 与 `portraits/`，保留最近 32 个版本。人设备份包含这两处数据。皮肤 JSON 可单独导入导出，导出时会包含所选图片和外观描述。未发送的消息、滚动位置和未应用的编辑草稿只在当前页面内保留。管理页重载前请保存。

### 可选图像服务

默认不联网生成。启动服务端前可设置以下环境变量，然后重新启动。服务需要兼容 OpenAI 图片接口，返回 `data[0].b64_json`。

| 变量 | 用途 |
|---|---|
| `KAGURA_IMAGE_BASE` | HTTPS 服务根地址（包含版本前缀，例如 `/v1`），本机调试也可用 HTTP 回环地址 |
| `KAGURA_IMAGE_MODEL` | 支持竖版或方形输出的模型 ID |
| `KAGURA_IMAGE_KEY` | 服务端发送的 Bearer 凭据，按提供方要求设置 |
| `KAGURA_IMAGE_PRICE` | 确认框显示的价格说明，未填时提示金额未知 |

先选择「立绘」，填写描述并确认生成。每次请求一张，可连续生成并从候选中选择。使用参考人物或服装、生成头像、独立场景及表情时会用选定立绘作为参考，调用 `/images/edits`，其他请求走 `/images/generations`。每次先核对服务、提示词、参考图范围和费用。取消等待会忽略返回结果，提供方仍可能计费。不会自动上传人设、对话、记忆或其他应用配置。

设计原型与资源在 [设计交接目录](../docs/design/kagura-desktop/README.md)。开发时修改 `themes.json`，前后端共用该数据源。构建脚本把资源嵌入可执行文件，无需访问外部图片地址。

### MCP 唤醒候选回复

已配置 `wake: true` 的服务可在 `notifications/message` 中保留 `logger: "kagura.wake"` 和字符串 `data`，并在 `params._meta["kagura.dev/wakeId"]` 传入每次事件唯一的非空字符串（最多 256 个 UTF-16 代码单元）。该服务的工具确认操作成功后，可在 MCP 结果的 `_meta["kagura.dev/wakeReply"]` 返回 `{"id":"本次事件编号","text":"可发送给主人的文字"}`。服务应在用户允许后才提供这段文字。

Kagura 只在当前轮次模型静默时使用同一服务、同一编号的首条有效候选。候选限 1000 个字符，不能含控制字符或静默标记。没有元数据的工具不会自动转发。运行状况中的 MCP 唤醒事件可查看本轮工具结果和投递状态，已路由不代表设备播放完成。
