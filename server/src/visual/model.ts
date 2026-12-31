import fs from "node:fs";
import path from "node:path";
import { unzip } from "../util/zip.ts";
import { sha } from "./core.ts";
function safe(name: string) {
  if (
    typeof name !== "string" ||
    name.length > 192 ||
    name.split("/").some((p) => !p || p === "." || p === ".." || !/^[\p{L}\p{N}_. ()-]+$/u.test(p))
  )
    throw Error("模型路径无效");
  return name;
}
export function inspectModel(zip: Buffer) {
  if (zip.length > 32 * 1024 * 1024) throw Error("模型包超过 32 MiB");
  const files = new Map<string, Buffer>();
  let pixels = 0;
  for (const { name, data } of unzip(zip, { maxEntries: 180, maxTotal: 64 * 1024 * 1024, strict: true })) {
    safe(name);
    if (
      files.has(name) ||
      data.length > 16 * 1024 * 1024 ||
      !/[.](?:moc3|png|(?:model3|motion3|physics3|pose3|exp3|cdi3|userdata3)\.json)$/.test(name)
    )
      throw Error("模型包含不允许的文件");
    if (name.endsWith(".png")) {
      const w = data.readUInt32BE(16),
        h = data.readUInt32BE(20);
      if (
        data.subarray(0, 16).toString("hex") !== "89504e470d0a1a0a0000000d49484452" ||
        !w ||
        !h ||
        w > 4096 ||
        h > 4096 ||
        (pixels += w * h) > 24 * 1024 * 1024
      )
        throw Error("纹理无效或过大");
    } else if (name.endsWith(".moc3")) {
      if (data.toString("ascii", 0, 4) !== "MOC3" || data.length < 64) throw Error("MOC3 文件无效");
    } else if (data.length > 2 * 1024 * 1024) throw Error("模型描述过大");
    files.set(name, data);
  }
  const entries = [...files.keys()].filter((k) => k.endsWith(".model3.json"));
  if (entries.length !== 1) throw Error("需要一个 model3.json");
  const entry = entries[0],
    prefix = entry.slice(0, entry.lastIndexOf("/") + 1);
  const required = (name: string, ext: string) => {
    if (!safe(name).endsWith(ext) || !files.has(prefix + name)) throw Error("缺少或错误的模型引用 " + name);
  };
  const walk = (x: any, depth = 0) => {
    if (depth > 32) throw Error("引用层级过深");
    if (typeof x === "string" && /[:\\]|(^|\/)\.\.(\/|$)|^\//.test(x)) throw Error("禁止外部模型引用");
    if (!x || typeof x !== "object") return;
    for (const [k, v] of Object.entries(x)) {
      if (k === "File" || k === "Sound") required(v as string, "");
      walk(v, depth + 1);
    }
  };
  for (const [k, v] of files) if (k.endsWith(".json")) walk(JSON.parse(v.toString()));
  const m = JSON.parse(files.get(entry)!.toString()),
    r = m.FileReferences;
  if (m.Version !== 3 || !r?.Textures?.length || !Array.isArray(r.Textures) || r.Textures.length > 12)
    throw Error("模型描述或纹理缺失");
  required(r.Moc, ".moc3");
  for (const name of r.Textures) required(name, ".png");
  for (const [k, e] of Object.entries({
    Physics: ".physics3.json",
    Pose: ".pose3.json",
    DisplayInfo: ".cdi3.json",
    UserData: ".userdata3.json",
  }))
    if (r[k]) required(r[k], e);
  const motions: string[] = [],
    expressions: string[] = [];
  for (const [group, items] of Object.entries<any>(r.Motions ?? {})) {
    for (const item of items) required(item.File, ".motion3.json");
    if (items.length) motions.push(group);
  }
  for (const item of r.Expressions ?? []) {
    required(item.File, ".exp3.json");
    expressions.push(safe(item.Name));
  }
  return { entry, files, motions, expressions, pixels, prefix };
}
export function installModel(dir: string, zip: Buffer) {
  const { entry, files, motions, expressions, prefix, pixels } = inspectModel(zip);
  const id = sha(zip),
    dst = path.join(dir, "models", id);
  fs.mkdirSync(dst, { recursive: true });
  const resources: Record<string, string> = Object.create(null);
  for (const [name, data] of files) {
    if (!name.startsWith(prefix)) throw Error("资源应在模型目录内");
    const h = sha(data);
    resources[name.slice(prefix.length)] = h;
    fs.writeFileSync(path.join(dst, h), data);
  }
  const meta = { id, entry: entry.slice(prefix.length), motions, expressions, pixels, resources };
  fs.writeFileSync(path.join(dst, "index.json"), JSON.stringify(meta));
  return meta;
}
export function runtime() {
  const file = process.env.KAGURA_CUBISM_RUNTIME;
  const trusted = process.env.KAGURA_CUBISM_SHA256;
  if (!file || !trusted || !path.isAbsolute(file) || fs.statSync(file).size > 16 * 1024 * 1024)
    throw Error("未配置经许可的本地组件");
  const buf = fs.readFileSync(file);
  if (sha(buf) !== trusted) throw Error("组件摘要不匹配");
  return buf;
}
