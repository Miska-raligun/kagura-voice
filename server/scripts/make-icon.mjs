// 设计稿的 ICO 第一帧是 256px PNG，三个平台共用，不随会话更换。
import fs from "node:fs";
const source = (name) => new URL("../../docs/design/kagura-desktop/" + name, import.meta.url);
const ico = fs.readFileSync(source("Kagura.ico"));
const offset = ico.readUInt32LE(18);
const png = ico.subarray(offset, offset + ico.readUInt32LE(14));
if (png.toString("ascii", 1, 4) !== "PNG" || png.readUInt32BE(16) !== 256) throw Error("需要 256px 的 PNG 图标帧");
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/icon.png", png);
fs.writeFileSync("dist/icon.ico", ico);
fs.copyFileSync(source("Tray.ico"), "dist/tray.ico");
