# 动态角色实施记录

基于 main f59d2f428d0a130a151aaf233fa1aa474348aca2，v1.0.0-rc.68 指向 d0db241。原 work 干净，仓库无 AGENTS.md。独立分支 feat/dynamic-portraits。开发参考只从 6ec9a16 的 reference/rig2d/kagura 临时提取，sha256sum -c SHA256SUMS 四项通过。未合并设计分支。

## 1 · 基础

server/src/appearance.ts、skins.ts、visual/driver.ts、admin-ui/portrait/Stage.tsx 与会话和工坊，沿用 Skin 与乐观版本号。旧皮肤没有 motion 时保留原四态。动态插画可上传对齐闭眼帧。旧编辑器覆盖动态皮肤返回 409。构建改用四图白名单。
在 server 执行 npm ci、npm run build、node scripts/sea.mjs dist/kagura.cjs /tmp/base-kagura、gzip -9nc。Linux x64 Node 24.22.3，原 CJS 27847366、SEA 154864832、gzip 55264371 字节。tsc -p admin-ui --noEmit 和 vitest run test/{skins,visual,admin-ui}.test.ts 通过 18 项。此阶段无模型播放。

## 2 · 自研立绘

src/visual/rig.ts、admin-ui/portrait、skins、agents、sessions。浏览器检测 320×480 分析图上的成对眼区与口部，在原图坐标系分离旋转局部层，用肤色样本修复，固定拓扑 WebGL2 网格。无网络、无推理权重。可校准锚点、关闭局部、调幅度、撤销、压力预览。语音试听走同一播放源，纯文本无语音嘴形。Core 预览读取实际离屏 JPEG。

Linux Chromium SwiftShader 隔离假服务，上传 neutral.png、自动绑定、六姿态截图、设备预览和应用，估计贴图 2.2 MiB。初测闭眼残留虹膜，改用区域肤色分位数后复测消除。三输入 node 检测，神乐眼心 (.422,.271)/(.578,.271)，凛 (.303,.354)/(.447,.317)，活泼版大倾角保守关嘴需校准。后两者未做逐帧验收。vitest run test/{skins,visual,admin-ui}.test.ts 19 通过，admin-ui tsc、npm run build 通过。无 WebGL 降至帧组或单图。局限为固定局部模板，未实现任意分层包、画笔、发束独立分割、全套骨骼编辑和差异热图。

## 3 · 工坊与生成

src/visual/jobs.ts、routes/admin.ts、admin-ui/skins.tsx、portrait/drafts.ts、pages/external.tsx。原生与 ACP 复用 Workshop，终端隐藏。原图留本机 IndexedDB，草稿在工坊恢复。选好人物后可本地裁切、取色、绑定。可选原有 KAGURA_IMAGE_BASE、KAGURA_IMAGE_MODEL、KAGURA_IMAGE_PRICE、KAGURA_IMAGE_KEY，确认逐项描述、参考图和次数后提交。服务端 appearance-jobs 记录任务与结果，重启中断不自动重试。草稿与历史皮肤分别管理，v2 JSON 校验图片摘要。取消无法退还在途费用。无外部调用实测。

server 运行 npm run typecheck、tsc -p admin-ui --noEmit、vitest run test/{jobs,skins,visual,admin-ui}.test.ts 通过 20 项，模拟重复、部分失败、取消迟到。限制为原图与草稿仅在同源浏览器保留，任务清理需人工处理，未接供应商账单或任务查询。生成的独立全图仅作状态图，需人工审核对齐。历史最多 32 版。

## 4 · CoreS3

src/visual/core.ts、skins、portrait/Core、device/src/portrait.py 与 app、ui、snd、ota、diag、netsvc。应用时保存离屏 JPEG 清单，服务端限尺寸、解码与去重。只改颜色复用包。固件沿用主循环，独立于音量环，屏幕失效停止；空闲主动拉取，分离代码升级与外观通知。文件哈希校验、首帧离屏试绘和校验双槽。只对声明 visual=1 的新固件开放。

vitest run test/visual-core.test.ts 2 通过。python tools/test_portrait.py 模拟 LCD，A→B→A 三个独立资源下载 3 次，测试息屏、相机、音量、断电和空间不足。python -m compileall -q device/src、python tools/pack_device.py local /tmp 成功。无真机，未部署。RGB565 仅编码和边界测试，未启用裸像素或混合播放，未验证 UIFlow2 批量接口、字节序、音频、内存及 p50/p95。JPEG 约 120 ms 限帧，实机性能未知。未做自动缓存回收。

## 5 · 设备联动

src/visual/follow.ts、routes/admin、device、monitor、chat，admin-ui/pages/devices、sessions，device/src/diag.py。关闭为默认。窗口显式控制 5 分钟，选择续租。仅设备页授权、点击前台角色或应用触发。只跟外观不写 role。完整跟随按 Agent 显式绑定，verified 时复核，失败尝试补偿。按目标设备发送 visual，心跳对账，不触发 sync 代码更新。只有当前代次 active 回执才显示已同步。沿用局域网设备接口的信任边界，无额外设备认证，限可信网络。

vitest run test/visual-follow.test.ts 通过。模拟 A→B→A、离线、重复与过期回执、控制冲突、角色不变、失败补偿、手动暂停。npm run typecheck、admin-ui tsc、python tools/import_sim.py 通过。设备与服务器不能原子提交，verified 后掉电存在恢复窗口。实机并发、延迟及失联长测未做。

## 6 · 标准 Live2D（实验性，未验证播放）

src/visual/model.ts、appearance、routes/admin、util/zip、http/router、admin-ui/portrait/model、Stage、optional/cubism。仅编辑已有 Agent 时导入授权 ZIP。模型保存在独立 models 目录，皮肤只携带摘要和映射。文件名、链接、类型、尺寸和相对路径检查，限制压缩 32 MiB、展开 64 MiB、180 项。拒绝音频等额外文件。模型包不执行代码。手动填参数 ID、选动作组首项与表情。未安装回到同角色绑定或静态图。校验通过不代表 MOC 可用。

官方 https://www.live2d.com/en/sdk/download/web/ 与 https://www.live2d.com/en/sdk/license/ 在此环境返回 403，未核实版本、Core/Framework 分发条款或 Expandable Application 授权。不得随产品发行该 SDK。仅供已自行取得适用授权的本机构建者验证。在 server 下用 node optional/cubism/build.mjs SDK_ROOT /absolute/path/bridge.js，独立输出，不覆盖旧版。检查本地源码和构建产物，管理员在服务进程环境设置 KAGURA_CUBISM_RUNTIME 指向绝对路径，KAGURA_CUBISM_SHA256 固定核准产物摘要，重启。接口版本 1。取消两个变量并重启服务、刷新窗口可卸载，不动模型。不要信任皮肤附带的运行时或摘要。

vitest run test/visual-model.test.ts、两端 tsc、npm run build、node --check optional/cubism/{bridge.js,build.mjs}（逐个文件）通过。只有损坏输入拒绝、语法和默认构建验证。无授权 SDK 和真实模型，桥接代码未编译联调，SDK API 兼容性、参数、遮罩、动作、物理、释放均待验证。无自动 Cubism 制模、模型设备导出或官方再分发。

## 7 · 集成与轻量构建

构建入口 scripts/build.mjs 对两端 esbuild 输入图检查，显式列出四张既有 PNG 和七个导航图标。.github/workflows/server.yml 在单文件构建步骤中运行 scripts/check-visual-bundle.mjs 和模拟播放器。不会读取设计分支的高清参考。默认不下载、初始化或再分发 Cubism。可选组件本地构建方法见第六批。

本批补齐局部画笔、擦除、羽化、锁定与全幅后发、刘海、发饰 PNG 层；v2 JSON 引用这些层的摘要。补充本地母版取回、工具状态、低帧率降采样、插画直接烘焙和 RGB565 固定区域的编译测试。缓存空间紧张时清理非当前、非双槽、非本次目标的 JPEG。未实现任意骨骼图、语义分割、遮罩反转、差异热图、通用 PSD/分层工程或精确多帧校准，不应将模板绑定描述为通用制模。人物 ZIP 和高清母版不随 JSON 转移。未实现跨 Agent 引用授权、所有资源的自动回收与按口型增量重烘。

### 本机测量

同一 Linux x64、锁文件、Node 24.22.3、SEA 与 gzip -9nc。独立临时数据目录，假服务商，Chromium 1440×900，计时从启动进程到首次可见输入框。仅一次冷进程采样，未清 OS 页缓存。峰值是服务进程 VmHWM，不含浏览器，app.js 是解码后大小，不等同于完整首屏网络流量。

|指标|main|默认开发版|安装 Cubism|开发版再加神乐|
|---|---:|---:|---:|---:|
|CJS 字节|27847366|27929563|未测|同默认|
|单文件字节|154864832|154995904|未测|同默认|
|gzip 字节|55264371|55292370|未测|同默认|
|portraits 字节|0|0|未测|1163525|
|app.js 字节|709653|751513|未测|同默认|
|启动 ms|1481|1171|未测|未测|
|RSS 字节|220942336|241332224|未测|254550016|
|峰值 KiB|215764|235676|未测|248584|
|SDK 请求|0|0|未测|0|

压缩增量 27999 字节。导入神乐后本地生成头像、主题与动作，设备资源去重 189353 字节；只做自动绑定的独立流程为 189308 字节。SwiftShader 4 秒采样得到 35 个绘制间隔，p50 103.1 ms、p95 318.7 ms，未达到 30 FPS。降分辨率前同口径 105.1/157 ms，无证据证明吞吐提升。注入 context lost 后出现静态回退。未运行 Windows WebView2、macOS WKWebView 或实体 GPU、CoreS3。

### 复测和维护

- 在 server 下执行 npm ci --no-audit --no-fund、npm run typecheck、./node_modules/.bin/tsc -p admin-ui --noEmit、npm test -- --maxWorkers=3（87 文件 934 项通过）。最后调整纹理更新与降采样后复跑 vitest run test/{visual*,appearance-jobs,skins,admin-ui}.test.ts，25 项通过。
- npm run build、node scripts/check-visual-bundle.mjs、node scripts/sea.mjs dist/kagura.cjs dist/kagura、node packaging/desktop-smoke.mjs ./dist/kagura 通过。actionlint .github/workflows/server.yml 通过。仅本地检查，未触发远端 CI。
- 在仓库根目录执行 python tools/import_sim.py、python tools/test_portrait.py、python tools/pack_device.py local /tmp 通过。模拟设备测试包含下载、口型、休眠、丢帧回退相关逻辑，未测真实时延与吞吐。测试包未部署。
- 可选开发环境安装 Playwright 和 Chromium 后，运行 python tools/portrait_smoke.py /path/neutral.png /tmp/frames。脚本截取压力预览、点击后连续帧、桌面和设备预览，检查下载摘要、模拟回执及对话角色不变。神乐 100 次切换后草稿保留，每 20 次检查活跃画布均为 1，JS 堆采样 12770258、12722359、12317852、10138738、12745847 字节。未证明 GPU 纹理和监听器无泄漏。最后版本用 SWITCHES=2 分别复测 rin.png 和 kagura-active.png，两个流程通过，设备包 323412、258983 字节。凛未手工校准，活泼版检测到大倾角，禁用口型，需手工确认嘴角后启用。连续帧保留在开发工作区，未入发行包。
- 关闭动效选静态；退出跟随在设备页解除。回滚在历史皮肤选旧版后应用，得到新版本号。要清除本机母版与草稿可清理该来源 IndexedDB，先导出需要的原图；服务端任务目录含提示词及结果，停服并确认没有待恢复任务后再清理。勿直接删除当前或历史皮肤、设备目标和回退槽引用的文件。同步失败核对设备心跳 visual、visual_seq、visual_hash、剩余空间及设备页错误，排障后重新选择。

### 第七批复查

七批提交依次涉及基础、Rig2D、工坊、设备、跟随、Cubism 和集成验证，使用 git log --reverse --stat f59d2f4..HEAD 查看每批文件。额外复跑完整测试，87 文件 934 项全部通过。随后修复纯模型角色的会话入口、单个图层缺图时的处理，补充实际模型参数 ID 列表。admin-ui tsc、npm run build、node scripts/check-visual-bundle.mjs、Linux SEA 桌面冒烟及 SWITCHES=2 python tools/portrait_smoke.py /tmp/rigdev/neutral.png /workspace/rig-results/final 通过。最后一项模拟只有模型引用且 SDK 缺失，核实姓名占位、原因和隐藏画布，不代表真实模型加载。

最终 CJS 27930656 字节，app.js 752447 字节，SEA 154995904 字节，gzip -9nc 为 55292383 字节，比原版增加 28012 字节。上表为入口修正前同轮性能对照。最终神乐设备包 189353 字节。未运行真实供应商生成、真机下载、真机 RGB565 对比、标准模型播放及自动标准模型导出。

### 内置动态神乐和动态凛

未保存外观的默认 Agent 打开会话时使用动态神乐。已保存的旧外观继续按原配置加载。会话左上角的抽屉可直接选择「动态神乐」或「动态凛」，更换当前 Agent 的外观并保存版本，保持对话身份和输入草稿。自定义外观会先要求确认。有未保存的工坊草稿时，回到工坊选预设并应用。没有 WebGL2 或启用减少动态时回退静态图。

在设备页选择报告动画能力的 CoreS3，指定 Agent 并点「只跟随外观」。两个预设已附带 320×240 JPEG 动作，设备主动按摘要拉取。应用预设不升级固件。仅预览可展开工坊的动态立绘选项和 CoreS3 小节，打开时才请求对应的设备预览帧。修改绑定、画面构图或背景后需重新烘焙。

资源维护使用 server/src/appearance.ts 中手工校准的锚点和现有 kagura-sunset.png、rin.png。开发机在 server 下 npm ci 后回仓库根运行 python tools/bake_presets.py，需 Chromium 和 Python Playwright。脚本调用工坊的 bake 函数，生成 server/src/visual/preset-frames.json，重复 JPEG 只存一份。普通构建不运行这个脚本。在 server 下执行 npm run build、node scripts/check-visual-bundle.mjs 和 npx vitest run test/bundled-portraits.test.ts 校验资源完整性。显卡后端和浏览器版本可能影响 JPEG 字节，改动前后应检查眼角、嘴部与构图。

### rc.71 实机排查

工坊展示本地预览，设备页展示目标包。JPEG 支持多个独立动作，RGB565 仍待实机测试。选择目标板，在「外观跟随」试用动态神乐或动态凛，确认目标包有 11 张不同画面，并等待「已同步」。试用会开启仅外观跟随，保留桌面草稿与对话身份。旧版本保存的包不会自动重烘焙。切换无包角色会保留上次目标。「解除并恢复原图」可退出。

待机每约 4 秒眨眼。用板上语音测试倾听、思考、播放，桌面输入不会驱动板上的录音状态。流式口型需另行更新设备代码，音频缓冲不足时允许跳帧。验收时记录固件版本、播放是否断续、触摸中断和闭口复原。未做真机吞吐测试。

构建后运行 `REACTION_SMOKE=1 python tools/portrait_smoke.py /path/neutral.png /tmp/poses`。用模拟心跳和对话事件验证无包提示、定向试用、窗口跟随和会话活动，在输出目录保存连续状态截图。`python tools/import_sim.py` 验证模拟扬声器与口型。`python tools/test_portrait.py` 验证本地播放器。以上均不连接真实设备。

### rc.71 后的完整跟随与姿态校准

默认角色允许使用空字符串 ID。设备页用单独的选择值区分未选和默认，只有一个匹配时预选，仍要明确确认。服务端仅在完整跟随校验通过后下发 `switchRole: true` 和真实角色 ID。设备端保留旧服务的非空角色指令，忽略旧服务仅外观模式的空 ID。建议两端一起升级。外部 ACP 默认没有设备对话角色。预设试用不会创建角色映射或保存设备包。

桌面与工坊使用相同的 WebGL 顶点权重。两个随附预设有独立的手工轮廓与局部背景补绘，坐标只对应原始构图。更换预设原画时需重新校准轮廓并运行 `python tools/bake_presets.py`。自定义整图仍用保守的边缘约束，不能据此推断已自动分离所有部件。内置预设额外使用一张固定背景纹理。60 FPS 是桌面调度上限，设备 JPEG 口型仍按本机音频电平分三档。可用堆充足时最多缓存 3 张不超过 32 KiB 的压缩口型图，退出播放释放。离线采样帧只能用于检查姿态和局部差异，不能代表真机帧率。
