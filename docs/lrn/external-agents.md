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
- **第一次用先单独下载、再启动**（2026-12，主人的 Claude Code「一直正在启动」）：npx 边下边启动时一点动静都没有，Claude Code 解开 300 多 MB，
  5 分钟没下完就被启动时限关掉、下次从头再来。现在 `download()` 先跑 `npx -y -p <包> node --version`（和正式启动是同一份 npx 缓存），30 分钟时限，进度写进 `info.stage`；
  下载过的记在 `external_agents/ready.json`，启动失败就划掉。下载、启动中也要能停（`starting`）：改设置会停掉重来，不停的话旧设置的进程会后来居上。
- **进程启动不挂在某一轮的取消上**：几个会话可能一起等它启动（第一次 npx 下载要一会儿），叫停的那一轮自己不等就行。
- **接回会话**：`sessions.ext` 存 ACP 会话 id 和目录，进程重启后 resume → load → 新开；load 会把历史重放一遍，那时还没挂 sink，不会混进这一轮。接不上要在会话里说一声。
- **它不占并发名额、不压缩、看门狗不管**：一轮可能一两个小时，占名额会把自己的 agent 饿死。
- **派活用 `external_task`**，省略 `when` 时沿用 `spawnSub` 即时后台执行。`sessions_send` / `sessions_spawn` 指向外部的会被拒并提示换工具。
- **定时派发**用 `external_task({agent:"codex", task:"跑测试并总结", when:"今天 22:30"})`。也可用 `+20m`、服务器本地日期时间、`22:30`（下一次）或 `今晚`（依赖静默自动执行开关）。只支持一名已授权的 ACP 执行者和新任务，不能指定会话或关闭隔离。
- `task_add(worker, when)` 与外部 Agent 页「定时派发」共用待办。一次性、固定间隔、cron 的 agentTurn 可指定 worker，到点入队，定时任务成功仅表示入队，执行结果看待办。每个执行者滚动 5 小时最多启动 3 条外部待办，预约超额会拒绝，积压时等到有额度。忙时串行，按队列轮询派发。静默期间不打扰，按待办汇报时间返回原会话或投递目标，管理端无投递目标时记到委托人的 reports 会话。
- **注册表坑**：Windows 上有的 `cmd` 混用正反斜杠；有的包是裸文件；有的没给 sha256（给了就必须对）。只收 https，解压路径不许跳出目录。
- **密钥**：`external.env` 导出时不勾密钥就清空（`backup.ts` 的 `stripFile`）。`external_agents/` 是可重新下载的程序，不进备份。

## 在 WSL 里跑（Windows 版，`wsl.ts`，`external.wsl` = 发行版名）

- Windows 版默认起的是 Windows 上的那份，和 WSL 里的登录、配置不通。选了发行版才经 `wsl.exe` 起。
- **Kagura 存的、用的一律是 Windows 认得的路径**（`D:\…`、`\\wsl.localhost\…`），只在交给 WSL 里的程序时 `toWsl`，它给回来的 `toHost`。盘符按默认的 `/mnt/<盘>` 算。
- **启动命令放环境变量（WSLENV）里带过去**，命令行固定：不用管 wsl.exe 和各种 shell 的转义，密钥也不上命令行。
  要过主人的登录 + 交互 shell（`-lic`）：nvm 写在 `.bashrc` 里，非交互的不会加载。然后查 npx 是不是 `/mnt/…` 的——WSL 里没装 Node 时找到的是 Windows 那个。
- **代理不带过去**：WSL 里的 127.0.0.1 多半不是 Windows 的。
- **先 `wslHome` 再碰 `\\wsl.localhost`**：没开着的发行版要几秒才起来，同步的 `fs` 会把整个服务端卡住。
- **git 看项目在哪**：项目在 WSL 里的用 WSL 里的 git（`gitSpawn`），副本放那边的 `~/kagura-worktrees`；Windows 的 git 碰那边会报目录所有者不对，换行、可执行位、符号链接也不对。
  项目在 Windows 盘上的用 Windows 的 git，副本里的 `.git` 改成相对路径两边才都认得，所以副本要和项目同一个盘。
- **「改的文件在不在副本里」在 WSL 里解析**（`insideWsl`）：那边的符号链接 Windows 当成普通文件夹，在这边解析会放过指到外面的。
- 没在真的 Windows + WSL 上试过：测试用的是假的 `wsl.exe`（`test/wsl.test.ts`）。

## 外部任务（git worktree，`works.ts` / `git.ts`）

- **一件活 = `works` 表一行**（system.sqlite），每个 agent 一份副本：`~/kagura-worktrees/<项目>/<编号>-<agent>`（`KAGURA_WORKTREES` 可改），会话 `<agent>:work:<编号>`。
  会话在哪个目录干活只由 `Works.place()` 说了算，会话页、派活、待办都走同一条路；合并 / 丢弃以后再聊会被拒。
- **合并只有主人能点**（界面、IM 里 `/merge`）。别给 agent 做合并工具。界面传的 `into` 必须等于主目录当前分支，中途切了分支就 409。
- **先试再合**：`git merge-tree --write-tree` 有冲突就不碰主目录；老 git（<2.38）没有这个，要求主目录干净才合，冲突了 `--abort`。主目录没提交的改动被撞上时 git 自己会拒绝。
- **所有 git 都带 `core.hooksPath` 指向不存在的目录**：外部 agent 改得到仓库的钩子，不能在替主人合并时跑起来。看改动带 `--no-ext-diff --no-textconv`，同理。
- **看改动用临时索引**（`snapshot`），不动它自己的暂存区。复制索引时**修改时间要一起带过去**：git 靠它认出「和检出同一秒、大小没变」的改动，丢了就会漏文件（偶发，测试里撞到过）。
- **丢弃前先存成一个 commit** 并记下编号，反悔找得回来；删目录前校验在 worktree 根目录下面。副本或项目被手动删了也要能丢弃，不然记录永远清不掉。
- **看改动时逐行写意见**（`admin-ui/notes.ts` 纯函数、`pages/diffnotes.tsx` 界面）：攒在浏览器 localStorage 里，拼成一条消息走原来的 `continue`，服务端没有新接口。
  - 改动按 `@@` 里的行数往下数，别看行首猜：删掉的「-- 注释」在改动里是「--- 注释」，和文件头一样。
  - 意见按**代码内容**重新定位（它改过以后行号会变），找不到就单独列出来，别钉到同一行号的别的代码上。
  - 正在写的不能丢：切文件、换一行、定时刷新、发送失败都要留着，所以 `Diff` 的 key 只用 agent，不能带 `finished`。输入框的焦点要在 `useLayoutEffect` 里给，`useEffect` 晚一拍，点完马上打的字会丢。
  - **自己的 agent 也能用**（`ResultReview`，主人「为啥限定外部任务」）：回复按行批注，改过的文件从版本记录里按会话取（`history.bySession`，从第一次改之前到最后一次改之后合成一份）。
    待办走 `tasks.revise`：接着原来的会话马上改，`feedback` 做完才清，失败了能「按意见再试」。
    定时任务每次都是全新上下文，意见发回那个会话下次就忘了，所以开一个网页对话让她改任务的指令；陌生人建的任务（`untrusted`）不给这个入口，免得把他写的内容带进主人的对话。
- **「都停下来了」看 `active` 里还有没有**，别看状态：两个几乎同时做完时会各通知一次。停下用自己的 AbortController，刚派出去时 `runtime.cancelRun` 还找不到它。
- **自动批准只在副本里**（`external.auto`，默认 `edits`）：`editsInside` 按真实路径判断，符号链接指到外面、断了的链接、`.git`、带命令的都不算。`all` 只能主人在界面里选。直接聊、直接在项目目录里派活的照旧都问。
- **夜里的待办**（`place().quiet`）：要批准的当场当没批准，不推送、不发消息，跳过了什么写在汇报开头（放开头是因为待办靠最后一行判断状态）。
- **待办交给外部 agent**：`Task.agent` 是自己的 agent（负责汇报），`Task.worker` 是干活的；会话名一律用 `sessionKeyOf(t)`，别再手拼 `<agent>:task:<id>`。git 项目开副本，不是 git 的直接在项目目录里做。

## 终端、用量、账号

- **终端**（`terminal.ts`）：伪终端是原生模块，第一次用时按平台下载，sha256 写死；换版本六个平台一起换。Windows 必须 `useConptyDll: true`，否则关终端时会 fork `process.execPath`，单文件版里就是又起一个 Kagura。
  输出走流式 GET、输入走 POST，没有 WebSocket。重放旧输出时 xterm 会自动应答里面的查询，那些不能当成输入发出去。
- 用终端接的（`external.terminal`）不能聊、不能派活；列「能派活的」时要排除它。
- **登录方式里 `type: "terminal"` 的**要在能力里声明 `auth.terminal` 才会给；参数接在它自己的启动命令后面。登录完要重启进程才认。
- **用量**：`session/prompt` 回应里的 `usage` 是这一轮的（Claude、Codex 都核对过源码）。**别声明 `session.tokenUsage`**，声明了 Codex 就不在回应里给了。
  `usage_update.cost` 是会话累计的，取差值。它报的美元是按 API 价折算，记在单独的 `usd` 列，不和人民币费用相加。
- **限额**用它的 `quota/status`，不去读登录凭据。
- **单独的账号** = 换 `CLAUDE_CONFIG_DIR` / `CODEX_HOME` 到 `<数据目录>/external_accounts/`。里面有登录凭据，不进备份。

- **测试**：`test/fixtures/fake-acp.mjs` 是假的 agent（真进程），单测和契约测试共用。
- **合并前先看主目录是不是正合到一半（LRN 2026-12-26）**：主人自己在解冲突时点了外部任务的「合并」，`git merge` 失败、`--diff-filter=U` 又列得出文件，以前就当成是这次的冲突去 `merge --abort`——撤掉的是主人的合并，解好的内容全没了。
  `merge()` 开头查 `ls-files -u` 和 `MERGE_HEAD`，有就拒绝。新写会 `abort` / `reset` 主目录的代码，先确认那个状态是自己造成的。
- **副本里另有 git 仓库（LRN 2026-12-26，`git.ts` 的 `nested`）**：外部 agent 在副本里 `git init` / `clone` 了一个目录，`git add -A` 只记一个指针（没提交过的直接报错，看改动、丢弃全失败），合并后删掉副本，内容就没了。
  合并前查到就拒绝、告诉主人删掉里面的 `.git` 再合；丢弃时存不下来，副本留着不删，只把记录标成丢弃并写清楚路径。`.gitmodules` 里登记的子模块不算。
- **项目没了、副本还在也要能丢弃（LRN 2026-12-26）**：副本里的 `.git` 指向原项目，项目被删 / 挪走后 `commitAll` 报「not a git repository」，记录清不掉、agent 也删不掉。没法存成 commit 就不删副本，只标成丢弃。
