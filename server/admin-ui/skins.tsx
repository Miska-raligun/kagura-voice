import { useEffect, useRef, useState } from "preact/hooks";
import { api, download, enc } from "./api.ts";
import { ask, Btn, toast, toastErr, useLoad } from "./ui.tsx";
import {
  artwork,
  baseSkin,
  colors,
  contrast,
  layers,
  localId,
  preset,
  validateSkin,
  type Layer,
  type Skin,
} from "../src/appearance.ts";

type Assets = Record<string, string>;
type Draft = { skin: Skin; assets: Assets; locks: string[] };
type Revision = { version: number; skin: Skin };
const path = (id: string) => "/agents/" + enc(id) + "/skins";
const drafts = new Map<string, Draft>();
const dataUrl = (b64: string) => "data:image/" + (b64.startsWith("iVBOR") ? "png" : "jpeg") + ";base64," + b64;
export const source = (id: string, ref: string, assets: Assets = {}) =>
  artwork.includes(ref)
    ? "/admin/art/" + ref
    : !localId(ref)
      ? ""
      : assets[ref]
        ? dataUrl(assets[ref])
        : "/api/admin" + path(id) + "/" + ref;
export const palette = (s: Skin) => Object.fromEntries(colors.map((k) => ["--kg-" + k, s[k]]));

function load(url: string) {
  const image = new Image();
  image.src = url;
  return image.decode().then(() => image);
}
const fromDevice = new WeakSet<Skin>();
export function useSkin(id: string, compact = false) {
  const [version, bump] = useState(0);
  useEffect(()=>{
    const changed=(e: Event)=>{if ((e as CustomEvent).detail===id) bump(v=>v+1)};
    window.addEventListener("kg-skin",changed);
    return ()=>window.removeEventListener("kg-skin",changed);
  },[id]);
  const [ready, set] = useState<{ id: string; skin: Skin }>();
  useEffect(() => {
    if (!id) return;
    let active = true;
    const fallback = { ...baseSkin(id), avatar: "", portrait: "" };
    (async () => {
      try {
        const rows = await api<Revision[]>(path(id));
        const skin = rows[0] ? validateSkin(rows[0].skin) : baseSkin(id);
        if (!rows.length || (!skin.avatar && !skin.portrait)) fromDevice.add(skin);
        if (!compact) await Promise.allSettled(
          [...new Set([skin.avatar, skin.portrait, skin.scene, skin.idle])].filter(Boolean).map((k) => load(source(id, k))),
        );
        if (active) set({ id, skin });
      } catch {
        if (active) set({ id, skin: fallback });
      }
    })();
    return () => {
      active = false;
    };
  }, [id, version, compact]);
  return ready?.id === id ? ready.skin : undefined;
}
export function Face({ id, name, skin }: { id: string; name: string; skin?: Skin }) {
  const image = source(id, skin?.avatar || skin?.portrait || "");
  const device = id && skin && fromDevice.has(skin) ? "/api/admin/device-avatar/" + enc(id) : "";
  const [bad, set] = useState<string[]>([]);
  const url = device && !bad.includes(device) ? device : image;
  return url && !bad.includes(url) ? (
    <img class="kg-face" src={url} alt="" onError={() => set(prev => [...prev, url])} />
  ) : (
    <span class="kg-face">{Array.from(name || id)[0]}</span>
  );
}
export function TabFace({ id, name, portrait }: { id: string; name: string; portrait?: boolean }) {
  const skin = useSkin(id,true);
  const [bad,failed] = useState("");
  const art = skin && source(id,skin.portrait);
  if(portrait && art && bad!==art) return <img class="kg-face" src={art} alt="" loading="lazy" onError={()=>failed(art)}/>;
  return <Face id={id} name={name} skin={skin} />;
}

const labels = {
  avatar: "头像",
  portrait: "立绘",
  scene: "场景",
  idle: "待机",
  listen: "倾听",
  think: "思考",
  speak: "说话",
};
const tones = { bg: "背景", ink: "文字", action: "按钮", accent: "点缀", bubble: "气泡" };
const begin = (id: string, skin?: Skin): Draft => ({ skin: skin ?? baseSkin(id), assets: {}, locks: [] });
async function digest(b64: string) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
async function raster(url: string, max: number): Promise<string> {
  const image = await load(url);
  const c = document.createElement("canvas");
  const scale = Math.min(1, max / Math.max(image.width, image.height));
  c.width = Math.max(1, Math.round(image.width * scale));
  c.height = Math.max(1, Math.round(image.height * scale));
  c.getContext("2d")!.drawImage(image, 0, 0, c.width, c.height);
  // 透明前景保留独立图层。过大的 PNG 逐步缩小，参考图按服务要求使用 JPEG。
  if (
    max !== 1024 &&
    c
      .getContext("2d")!
      .getImageData(0, 0, c.width, c.height)
      .data.some((v, i) => i % 4 === 3 && v < 255)
  ) {
    const png = c.toDataURL("image/png").split(",")[1];
    if (png.length > 1050000) return raster(url, Math.floor(max * 0.8));
    return png;
  }
  return c.toDataURL("image/jpeg", 0.87).split(",")[1];
}
async function save(id: string, d: Draft, base: number) {
  const skin = validateSkin(d.skin);
  const assets: Assets = {};
  for (const l of layers) if (d.assets[skin[l]]) assets[skin[l]] = d.assets[skin[l]];
  return api<Revision[]>(path(id), { body: { base, skin, assets } });
}
export type NewLook = { current: (id: string) => Promise<void> };
export async function afterCreate(ref: NewLook, id: string) {
  try {
    await ref.current(id);
  } catch (e) {
    toastErr("角色已创建，外观未保存：" + e);
  }
}
export function Workshop({ id, name, create }: { id: string; name: string; create?: NewLook }) {
  const [rows, , error] = useLoad(() => (create ? Promise.resolve([] as Revision[]) : api<Revision[]>(path(id))), [id]);
  if (!rows) return <small>{error || "读取外观…"}</small>;
  return <Editor key={create ? "new" : id} id={id} name={name} initial={rows} create={create} />;
}
function Editor({ id, name, initial, create }: { id: string; name: string; initial: Revision[]; create?: NewLook }) {
  const [rows, setRows] = useState(initial);
  const [d, set] = useState<Draft>(() => (!create && drafts.get(id)) || begin(id, rows[0]?.skin));
  const [config] = useLoad(() => api("/appearance"));
  const [layer, choose] = useState<Layer>("portrait");
  const [keepPerson, person] = useState(false);
  const [keepClothes, clothes] = useState(false);
  const [loading, busy] = useState(false);
  const seq = useRef(0);
  const [candidates, add] = useState<string[]>([]);
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );
  const s = d.skin;
  const locked = (key: string) => d.locks.includes(key);
  const change = (draft: Draft) => {
    seq.current++;
    busy(false);
    if (!create) drafts.set(id, draft);
    set(draft);
  };
  const patch = (next: Partial<Skin>, assets = d.assets) => {
    const skin = { ...s, ...next };
    for (const k of [...layers, ...colors]) if (locked(k)) skin[k] = s[k];
    change({ ...d, skin, assets });
  };
  const reset = (skin: Skin) => {
    add([]);
    change(begin(id, skin));
  };
  const apply = async () => {
    const before = seq.current;
    const next = await save(id, d, rows[0]?.version ?? 0);
    if (seq.current === before) drafts.delete(id);
    setRows(next);
    window.dispatchEvent(new CustomEvent("kg-skin",{detail:id}));
    toast("外观已应用");
  };
  if (create) create.current = (agent) => save(agent, d, 0).then(() => {});
  const url = (k: Layer) => source(id, s[k], d.assets);
  const process = async (url: string, candidate = false) => {
    const n = candidate ? seq.current : ++seq.current;
    const data = await raster(url, layer === "avatar" ? 384 : 1440);
    const key = await digest(data);
    if (n !== seq.current) return;
    const assets = { ...d.assets, [key]: data };
    if (candidate) {
      add((old) => [key, ...old].slice(0, 4));
      change({ ...d, assets });
    } else patch({ [layer]: key }, assets);
  };
  const upload = async (file: File) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 12000000)
      throw Error("请选择 12 MB 内的 PNG、JPEG 或 WebP");
    const tmp = URL.createObjectURL(file);
    try {
      await process(tmp);
    } finally {
      URL.revokeObjectURL(tmp);
    }
  };
  const sample = async () => {
    const n = ++seq.current;
    const img = await load(url(layer));
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.drawImage(img, 0, 0, 1, 1);
    const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    const tint = (k: number) =>
      "#" +
      rgb
        .map((v) =>
          Math.round(v * (1 - k) + 255 * k)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("");
    if (n === seq.current) patch({ accent: tint(0), bg: tint(0.93), bubble: tint(0.72) });
  };
  const exportSkin = async () => {
    const assets: Assets = {};
    for (const key of new Set(layers.map((k) => s[k]).filter(localId))) {
      if (d.assets[key]) assets[key] = d.assets[key];
      else {
        const res = await fetch(source(id, key));
        if (!res.ok) throw Error("图片缺失");
        const bytes = new Uint8Array(await res.arrayBuffer());
        let data = "";
        for (const v of bytes) data += String.fromCharCode(v);
        assets[key] = btoa(data);
      }
    }
    download(id + "-skin.json", JSON.stringify({ version: 1, skin: validateSkin(s), assets }));
  };
  const importSkin = async (file: File) => {
    const n = ++seq.current;
    if (file.size > 8000000) throw Error("文件过大");
    const data = JSON.parse(await file.text());
    if (data.version !== 1) throw Error("不支持的版本");
    const skin = validateSkin(data.skin),
      assets = { ...d.assets };
    for (const key of new Set(layers.map((k) => skin[k]).filter(localId))) {
      const b64 = data.assets?.[key];
      if (typeof b64 !== "string" || (!b64.startsWith("/9j/") && !b64.startsWith("iVBOR")) || (await digest(b64)) !== key)
        throw Error("图片校验失败");
      await load(dataUrl(b64));
      assets[key] = b64;
    }
    if (n === seq.current) patch(skin, assets);
  };
  const generate = async () => {
    const svc = config.service;
    const ref = layer !== "portrait" || keepPerson || keepClothes;
    const prompt =
      (layer === "avatar" ? "方形头像" : layer === "scene" ? "竖版独立场景，无人物" : "竖版角色原画，" + labels[layer]) +
      "：" +
      s.description +
      (keepPerson ? "。保留参考图中人物的面容和发型" : "") +
      (keepClothes ? "。保留参考图中人物的服装" : "");
    const n = ++seq.current;
    if (
      !(await ask(
        [
          svc.provider,
          svc.model,
          svc.price,
          prompt,
          ref ? "同时发送当前立绘作为参考。" : "只发送以上描述。",
          "确认生成一张？",
        ].join("\n"),
      )) ||
      n !== seq.current
    )
      return;
    busy(true);
    try {
      const reference = ref ? await raster(url("portrait"), 1024) : undefined;
      if (n !== seq.current) return;
      const { image } = await api("/appearance/generate", { body: { ...svc, confirmed: true, prompt, reference } });
      if (n === seq.current) await process("data:image/png;base64," + image, true);
    } catch (e) {
      if (n === seq.current) throw e;
    } finally {
      if (n === seq.current) busy(false);
    }
  };
  const lock = (key: string) => (
    <label>
      <input
        type="checkbox"
        checked={locked(key)}
        onChange={() => change({ ...d, locks: locked(key) ? d.locks.filter((k) => k !== key) : [...d.locks, key] })}
      />
      锁定
    </label>
  );
  const preview = layer === "scene" ? url("portrait") : url(layer) || url("portrait");
  return (
    <details class="atelier">
      <summary>✦　角色工坊 · {s.name}</summary>
      <p class="muted">选一个预设即可使用。也可以选「头像」或「立绘」上传本地图片。{create?"创建时一起保存。":"预览满意后点「应用外观」。"}</p>
      <div class="atelier-grid">
        <div class="look" style={palette(s)}>
          {url("scene") && <img class="scene" src={url("scene")} />}
          {preview && <img class="art" src={preview} />}
          <div>
            <b>
              {url("avatar") ? <img class="kg-face" src={url("avatar")} /> : name.slice(0, 1)} {name || id}
            </b>
            <span>聊天气泡预览</span>
          </div>
        </div>
        <div class="look-controls">
          <div class="actions">
            {[baseSkin(""), preset(), preset(0, true), preset(1)].map((t) => (
              <Btn small onClick={() => patch(t)}>
                {t.name}
              </Btn>
            ))}
          </div>
          <div class="actions">
            <select
              aria-label="图片类型"
              value={layer}
              onChange={(e) => {
                seq.current++;
                busy(false);
                add([]);
                choose(e.currentTarget.value as Layer);
              }}
            >
              {layers.map((k) => (
                <option value={k}>
                  {labels[k]}
                  {s[k] ? " ✓" : ""}
                </option>
              ))}
            </select>
            {lock(layer)}
            <Btn small disabled={locked(layer)} onClick={() => patch({ [layer]: "" })}>
              清除
            </Btn>
          </div>
          <input
            aria-label="上传图片"
            type="file"
            accept="image/png,image/jpeg,image/webp"
            disabled={locked(layer)}
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              e.currentTarget.value = "";
              if (f) upload(f).catch(toastErr);
            }}
          />
          <small class="muted">{layer==="avatar"?"头像用于消息和角色列表，建议正方形。":layer==="portrait"?"竖版人物图，透明底可以配独立场景。":layer==="scene"?"背景放在人物后方。":"只在对应状态显示，留空沿用立绘。"}</small>
          <details class="customize"><summary>自定义名称、配色与生成</summary>
          <p class="muted">锁定可在切换预设时保留该项。取色在本机完成，生成前会单独确认。</p>
          <input
            aria-label="皮肤名称"
            maxlength={48}
            value={s.name}
            onInput={(e) => patch({ name: e.currentTarget.value })}
          />
          <textarea
            aria-label="外观描述"
            placeholder="一句话描述角色的外观与场景"
            maxlength={1200}
            value={s.description}
            onInput={(e) => patch({ description: e.currentTarget.value })}
          />
          {config?.service && layer === "portrait" && (
            <div class="actions">
              <label>
                <input type="checkbox" checked={keepPerson} onChange={() => person(!keepPerson)} />
                参考原人物
              </label>
              <label>
                <input type="checkbox" checked={keepClothes} onChange={() => clothes(!keepClothes)} />
                保留原服装
              </label>
            </div>
          )}
          <div class="actions">
            <Btn small disabled={!url(layer)} onClick={sample}>
              本地取色
            </Btn>
            {loading ? (
              <Btn
                onClick={() => {
                  seq.current++;
                  busy(false);
                }}
              >
                取消等待
              </Btn>
            ) : (
              <Btn
                small
                disabled={
                  !config?.service ||
                  !s.description.trim() ||
                  locked(layer) ||
                  ((layer !== "portrait" || keepPerson || keepClothes) && !s.portrait)
                }
                onClick={generate}
              >
                生成候选
              </Btn>
            )}
          </div>
          <small>
            {config?.service ? "选择立绘后可继续生成头像、场景或表情。" : "未配置图像服务，可用预设和本地图片。"}
          </small>
          <div class="actions">
            {candidates.map((k) => (
              <button disabled={locked(layer)} onClick={() => patch({ [layer]: k })}>
                <img width="60" alt="使用候选" src={source(id, k, d.assets)} />
              </button>
            ))}
          </div>
          <div class="swatches">
            {colors.map((k) => (
              <div>
                <label>
                  <input
                    type="color"
                    value={s[k]}
                    disabled={locked(k)}
                    onInput={(e) => patch({ [k]: e.currentTarget.value })}
                  />
                  {tones[k]}
                </label>
                {lock(k)}
              </div>
            ))}
          </div>
          {contrast(s.ink, s.bubble) < 4.5 && <small class="over">请提高气泡与文字的对比度</small>}
          </details>
        </div>
      </div>
      <div class="actions">
        {!create && (
          <Btn kind="primary" onClick={apply}>
            应用外观
          </Btn>
        )}
        <details><summary>历史与导入导出</summary><div class="actions">
        {rows.length > 0 && (
          <select
            aria-label="历史皮肤"
            value=""
            onChange={(e) => {
              const r = rows.find((x) => String(x.version) === e.currentTarget.value);
              if (r) reset(r.skin);
            }}
          >
            <option value="">历史皮肤</option>
            {rows.map((r) => (
              <option value={r.version}>
                v{r.version} · {r.skin.name}
              </option>
            ))}
          </select>
        )}
        {rows[1] && <Btn onClick={() => reset(rows[1].skin)}>恢复上版</Btn>}
        <Btn onClick={() => reset(baseSkin(id))}>重置</Btn>
        <Btn onClick={exportSkin}>导出</Btn>
        <label class="btn">
          导入
          <input
            hidden
            type="file"
            accept=".json"
            onChange={(e) => {
              const f = e.currentTarget.files?.[0];
              if (f) importSkin(f).catch(toastErr);
            }}
          />
        </label>
        </div></details>
      </div>
    </details>
  );
}
