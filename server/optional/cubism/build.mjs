// Explicit local-only build with a licensed Cubism SDK for Web. No network.
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
const [, , sdk, out] = process.argv;
if (!sdk || !out) throw Error("node optional/cubism/build.mjs SDK_ROOT OUTPUT.js");
const core = readFileSync(resolve(sdk, "Core/live2dcubismcore.min.js"));
const bundle = await build({
  entryPoints: [fileURLToPath(new URL("./bridge.js", import.meta.url))],
  bundle: true,
  minify: true,
  platform: "browser",
  format: "iife",
  write: false,
  alias: { "@framework": resolve(sdk, "Framework/src") },
});
const bytes = Buffer.concat([core, Buffer.from("\n;"), bundle.outputFiles[0].contents]);
writeFileSync(out, bytes, { flag: "wx" });
console.log(resolve(out), bytes.length, createHash("sha256").update(bytes).digest("hex"));
