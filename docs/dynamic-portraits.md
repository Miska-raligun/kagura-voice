# 动态角色实施记录

基于 main f59d2f428d0a130a151aaf233fa1aa474348aca2，v1.0.0-rc.68 指向 d0db241。原 work 干净，仓库无 AGENTS.md。独立分支 feat/dynamic-portraits。开发参考只从 6ec9a16 的 reference/rig2d/kagura 临时提取，sha256sum -c SHA256SUMS 四项通过。未合并设计分支。

## 1 · 基础

server/src/appearance.ts、skins.ts、visual/driver.ts、admin-ui/portrait/Stage.tsx 与会话和工坊，沿用 Skin 与乐观版本号。旧皮肤没有 motion 时保留原四态。动态插画可上传对齐闭眼帧。旧编辑器覆盖动态皮肤返回 409。构建改用四图白名单。
在 server 执行 npm ci、npm run build、node scripts/sea.mjs dist/kagura.cjs /tmp/base-kagura、gzip -9nc。Linux x64 Node 24.22.3，原 CJS 27847366、SEA 154864832、gzip 55264371 字节。tsc -p admin-ui --noEmit 和 vitest run test/{skins,visual,admin-ui}.test.ts 通过 18 项。此阶段无模型播放。

## 2 · 自研立绘

src/visual/rig.ts、admin-ui/portrait、skins、agents、sessions。浏览器检测 320×480 分析图上的成对眼区与口部，在原图坐标系分离旋转局部层，用肤色样本修复，固定拓扑 WebGL2 网格。无网络、无推理权重。可校准锚点、关闭局部、调幅度、撤销、压力预览。语音试听走同一播放源，纯文本无语音嘴形。Core 预览读取实际离屏 JPEG。

Linux Chromium SwiftShader 隔离假服务，上传 neutral.png、自动绑定、六姿态截图、设备预览和应用，估计贴图 2.2 MiB。初测闭眼残留虹膜，改用区域肤色分位数后复测消除。三输入 node 检测，神乐眼心 (.422,.271)/(.578,.271)，凛 (.303,.354)/(.447,.317)，活泼版大倾角保守关嘴需校准。后两者未做逐帧验收。vitest run test/{skins,visual,admin-ui}.test.ts 19 通过，admin-ui tsc、npm run build 通过。无 WebGL 降至帧组或单图。局限为固定局部模板，未实现任意分层包、画笔、发束独立分割、全套骨骼编辑和差异热图。
