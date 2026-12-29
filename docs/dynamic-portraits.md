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
