# 动态角色实施记录

基于 main f59d2f428d0a130a151aaf233fa1aa474348aca2，v1.0.0-rc.68 指向 d0db241。原 work 干净，仓库无 AGENTS.md。独立分支 feat/dynamic-portraits。开发参考只从 6ec9a16 的 reference/rig2d/kagura 临时提取，sha256sum -c SHA256SUMS 四项通过。未合并设计分支。

## 1 · 基础

server/src/appearance.ts、skins.ts、visual/driver.ts、admin-ui/portrait/Stage.tsx 与会话和工坊，沿用 Skin 与乐观版本号。旧皮肤没有 motion 时保留原四态。动态插画可上传对齐闭眼帧。旧编辑器覆盖动态皮肤返回 409。构建改用四图白名单。
在 server 执行 npm ci、npm run build、node scripts/sea.mjs dist/kagura.cjs /tmp/base-kagura、gzip -9nc。Linux x64 Node 24.22.3，原 CJS 27847366、SEA 154864832、gzip 55264371 字节。tsc -p admin-ui --noEmit 和 vitest run test/{skins,visual,admin-ui}.test.ts 通过 18 项。此阶段无模型播放。
