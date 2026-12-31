import { packagedCore } from "./visual/bundled.ts";
import { compile, coreKey, type Core } from "./visual/core.ts";
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { layers, localId, validateSkin, type Skin } from "./appearance.ts";

type Revision = { core?: Core; visualId?: string; schema?: number; version: number; skin: Skin };
export function readSkins(dir: string): Revision[] {
  const file = path.join(dir, "appearance.json");
  if (!fs.existsSync(file)) return [];
  const list = JSON.parse(fs.readFileSync(file, "utf8"));
  return list.map((r: Revision) => ({
    ...(r.visualId ? { visualId: r.visualId, schema: 2, core: r.core } : {}),
    version: r.version,
    skin: validateSkin(r.skin),
  }));
}

export function imageType(buf: Buffer) {
  if (buf.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (buf[0] === 255 && buf[1] === 216 && buf[2] === 255) return "image/jpeg";
  return "";
}

export function saveSkin(
  dir: string,
  data: { base: number; frames?: Record<string, string>; skin: Skin; assets?: Record<string, string> },
) {
  const history = readSkins(dir);
  const version = history[0]?.version ?? 0;
  if (version !== data.base) throw Object.assign(Error("外观已有更新，请刷新后再试"), { status: 409 });
  const skin = validateSkin(data.skin);
  const previous = history[0];
  if (skin.model && !fs.existsSync(path.join(dir, "models", skin.model, "index.json")))
    throw Error("请先为当前 Agent 导入授权模型");
  if (previous?.skin.motion && !skin.motion) throw Object.assign(Error("当前外观含动态配置，请升级编辑器"), { status: 409 });
  const images = path.join(dir, "portraits");
  fs.mkdirSync(images, { recursive: true });
  for (const id of [...layers.map((l) => skin[l]), skin.closed ?? "", ...Object.values(skin.rig?.planes ?? {})]) {
    if (!localId(id)) continue;
    const target = path.join(images, id);
    if (fs.existsSync(target)) continue;
    const buf = Buffer.from(data.assets?.[id] ?? "", "base64");
    if (buf.length > 1600000 || !imageType(buf) || createHash("sha256").update(buf).digest("hex") !== id)
      throw Error("图片缺失或格式不正确");
    fs.writeFileSync(target, buf);
  }
  const key = coreKey(skin);
  const core = data.frames ? compile(images, skin, data.frames)
    : history.find(v => v.core?.key === key)?.core ?? packagedCore(images, skin);
  const next = [
    {
      ...(core ? { core } : {}),
      ...(core || skin.motion || previous?.visualId ? { visualId: previous?.visualId ?? randomUUID(), schema: 2 } : {}),
      version: version + 1,
      skin,
    },
    ...history,
  ].slice(0, 32);
  const temp = path.join(dir, randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(next));
  fs.renameSync(temp, path.join(dir, "appearance.json"));
  return next;
}

// 仅管理员显式配置服务并在界面确认后调用，不读取 agent 工作区、对话或模型密钥。
export function imageService() {
  const base = process.env.KAGURA_IMAGE_BASE;
  const model = process.env.KAGURA_IMAGE_MODEL;
  if (!base || !model) return null;
  if (!URL.canParse(base)) return null;
  const url = new URL(base);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    return null;
  return { provider: url.origin, model, price: process.env.KAGURA_IMAGE_PRICE || "按服务商费率计费，金额未知" };
}
export async function generate(data: {
  prompt: string;
  reference?: string;
  confirmed: boolean;
  model: string;
  provider: string;
  price: string;
}) {
  const service = imageService();
  if (
    !service ||
    data.confirmed !== true ||
    data.model !== service.model ||
    data.provider !== service.provider ||
    data.price !== service.price ||
    typeof data.prompt !== "string" ||
    !data.prompt.trim() ||
    data.prompt.length > 1600
  )
    throw Error("请重新确认图像服务和描述");
  const headers = new Headers();
  if (process.env.KAGURA_IMAGE_KEY) headers.set("Authorization", "Bearer " + process.env.KAGURA_IMAGE_KEY);
  const fields = {
    model: service.model,
    prompt: data.prompt,
    size: data.prompt.startsWith("方形头像") ? "1024x1024" : "1024x1536",
  };
  let body: FormData | string;
  if (data.reference) {
    body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    body.append(
      "image",
      new Blob([new Uint8Array(Buffer.from(data.reference, "base64"))], { type: "image/jpeg" }),
      "reference.jpg",
    );
  } else {
    headers.set("content-type", "application/json");
    body = JSON.stringify(fields);
  }
  const endpoint =
    process.env.KAGURA_IMAGE_BASE!.replace(/\/+$/, "") + "/images/" + (data.reference ? "edits" : "generations");
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw Error("生成失败 HTTP " + res.status);
  const image = ((await res.json()) as any)?.data?.[0]?.b64_json;
  if (typeof image !== "string" || image.length > 20000000) throw Error("图像服务未返回可用的 b64_json");
  return { image };
}
