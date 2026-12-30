import fs from "node:fs";
const bundle = fs.readFileSync("dist/kagura.cjs");
for (const label of [
  "KAGURA_REFERENCE_ONLY",
  "reference/rig2d",
  "Live2DCubismCore.Moc",
  "CubismModelSettingJson",
  "live2dcubismcore.min.js",
  ".safetensors",
]) {
  if (bundle.includes(label) || bundle.includes(Buffer.from(label).toString("base64")))
    throw Error("Unexpected component " + label);
}
for (const name of ["Kagura", "kagura-active", "kagura-sunset", "rin"]) {
  const source = fs.readFileSync("../docs/design/kagura-desktop/" + name + ".png");
  if (!bundle.includes(source.toString("base64"))) throw Error("Missing artwork " + name);
}
if (!bundle.includes("src/portrait.py")) throw Error("Missing firmware");
const presets = JSON.parse(fs.readFileSync("src/visual/preset-frames.json", "utf8"));
for (const id of ["kagura", "rin"]) {
  const { frames, slots } = presets[id];
  if (Object.keys(slots).length !== 11 || frames.some(frame => !bundle.includes(frame)))
    throw Error("Missing bundled CoreS3 frames: " + id);
}
console.log("Default portrait bundle verified", bundle.length);
