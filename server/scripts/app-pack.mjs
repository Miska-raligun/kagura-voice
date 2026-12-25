// 打「只更新代码」用的包：node scripts/app-pack.mjs dist/kagura.cjs <版本> <输出目录>
// 文件名里带平台、Node 版本和启动器的 SHELL，三样都对得上的安装才会下它（src/util/appupdate.ts 的 appAssetName）
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
const [src, ver, dir] = process.argv.slice(2);
if (!src || !ver || !dir) { console.error("usage: node scripts/app-pack.mjs <kagura.cjs> <版本> <输出目录>"); process.exit(2); }
const launcher = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "launcher.ts"), "utf8");
const shell = /export const SHELL = (\d+);/.exec(launcher)[1];
const out = path.join(dir, `kagura-app-${ver}-${process.platform}-${process.arch}-node${process.versions.node}-s${shell}.cjs.br`);
fs.mkdirSync(dir, { recursive: true });
const buf = fs.readFileSync(src);
fs.writeFileSync(out, zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }));
console.log(`${out}（${(fs.statSync(out).size / 1048576).toFixed(2)} MB）`);
