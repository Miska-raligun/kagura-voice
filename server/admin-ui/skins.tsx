import { Core } from "./portrait/Core.tsx";
import { Models } from "./portrait/model.tsx";
import { Stage } from "./portrait/Stage.tsx";
import { foreground } from "./portrait/follow.ts";
import { localDraft } from "./portrait/drafts.ts";
import { bind, surface, picture } from "./portrait/rig.ts";
import { Calibrate } from "./portrait/Calibrate.tsx";
import { useEffect, useRef, useState } from "preact/hooks";
import { api, download, enc } from "./api.ts";
import { ask, Btn, toast, toastErr, useLoad } from "./ui.tsx";
import {
  animatedPreset, bundledCharacter, characters,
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
type Draft = { frames?: Assets; draftId: string; job?: string; skin: Skin; assets: Assets; locks: string[] };
type Revision = { version: number; skin: Skin; core?: { manifestHash: string } };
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
        // A missing avatar or scene must not discard the rest of the identity.
        if (!compact) await Promise.all((["avatar","portrait","scene","idle"] as const).map(async slot=>{
          const ref=skin[slot];
          if(ref)try{await load(source(id,ref))}catch{skin[slot]=""}
        }));
        if (!rows.length || (!skin.avatar && !skin.portrait)) fromDevice.add(skin);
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
const begin = (id: string, skin?: Skin): Draft => ({
  draftId: crypto.randomUUID(),
  skin: skin ?? baseSkin(id),
  assets: {},
  locks: [],
});
async function digest(b64: string) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
async function raster(url: string, max: number): Promise<string> {
  const image = await picture(url);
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
  for (const h of Object.values(skin.rig?.planes ?? {})) if (d.assets[h]) assets[h] = d.assets[h];
  if (skin.closed && d.assets[skin.closed]) assets[skin.closed] = d.assets[skin.closed];
  return api<Revision[]>(path(id), { body: { base, skin, assets, frames: d.frames } });
}
export async function switchPreset(id: string, character: typeof characters[number]) {
  const rows = await api<Revision[]>(path(id));
  if (drafts.has(id) || (typeof indexedDB !== "undefined" && await localDraft("edit/" + id)))
    throw Error("有未保存的角色工坊草稿，请先在工坊处理");
  const skin = animatedPreset(character);
  if (rows[0]?.core && JSON.stringify(rows[0].skin) === JSON.stringify(skin)) {
    foreground(id);
    return;
  }
  if (rows.length && !characters.some(k => JSON.stringify(animatedPreset(k)) === JSON.stringify(rows[0].skin)) &&
      !await ask("应用" + skin.name + "？当前外观会保留在工坊历史中，已开启跟随的设备也会更新。")) return;
  await save(id, begin(id, skin), rows[0]?.version ?? 0);
  window.dispatchEvent(new CustomEvent("kg-skin", { detail: id }));
  foreground(id);
  toast("已应用" + skin.name);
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
  const [crop, offset] = useState(0.32);
  const storage = create ? "new" : "edit/" + id;
  const persist = (draft: Draft | null, k = storage) => localDraft(k, draft).catch(() => toast("本机草稿存储失败"));
  const [recover, offer] = useState<Draft>();
  useEffect(() => {
    if (typeof indexedDB !== "undefined")
      localDraft<Draft>(storage)
        .then((v) => {
          if (!seq.current && v) offer(v);
        })
        .catch(() => {});
  }, [storage]);
  const [candidates, add] = useState<string[]>([]);
  useEffect(
    () => () => {
      seq.current++;
    },
    [],
  );
  const latest = useRef(d);
  latest.current = d;
  const s = d.skin;
  const locked = (key: string) => d.locks.includes(key);
  const change = (draft: Draft) => {
    seq.current++;
    busy(false);
    if (!create) drafts.set(id, draft);
    persist(draft);
    offer(undefined);
    set(draft);
  };
  const patch = (next: Partial<Skin>, assets = d.assets) => {
    if (locked("portrait") && next.portrait !== undefined && next.portrait !== s.portrait) throw Error("请先解除立绘锁定");
    if (latest.current !== d) return;
    const skin = { ...s, ...next };
    for (const k of [...layers, ...colors]) if (locked(k)) skin[k] = s[k];
    if (skin.portrait !== s.portrait && !next.rig && !("rig" in next) && (s.rig || s.closed || s.model)) {
      delete skin.model;
      delete skin.mapping;
      delete skin.rig;
      delete skin.closed;
      toast("人物已更换，请重新绑定和校准闭眼帧");
    }
    if (skin.portrait !== s.portrait && s.portrait) {
      const stale = (["idle", "think", "listen", "speak"] as const).filter((k) => s[k] && next[k] === undefined);
      if (stale.length) {
        if (stale.some(locked)) throw Error("请先解除旧人物状态图锁定");
        if (!confirm("新人物会清除旧状态图 " + stale.map((k) => labels[k]).join("、") + "，继续？")) return;
        for (const k of stale) skin[k] = "";
      }
    }
    change({
      ...d,
      frames: ["portrait", "scene", "idle", "listen", "think", "speak", "closed", "rig"].some(
        (k) => skin[k as keyof Skin] !== s[k as keyof Skin],
      )
        ? undefined
        : d.frames,
      job: undefined,
      skin,
      assets,
    });
  };
  const reset = (skin: Skin) => {
    if (d.locks.length) return toast("请先解除锁定，再整体切换皮肤");
    add([]);
    change(begin(id, skin));
  };
  const apply = async () => {
    const before = seq.current;
    const next = await save(
      id,
      rows[0]?.skin.motion && !s.motion ? { ...d, skin: { ...s, motion: "static" } } : d,
      rows[0]?.version ?? 0,
    );
    if (seq.current === before && !d.job) persist(null);
    if (seq.current === before) drafts.delete(id);
    setRows(next);
    foreground(id);
    window.dispatchEvent(new CustomEvent("kg-skin",{detail:id}));
    toast("外观已应用");
  };
  if (create)
    create.current = async (agent) => {
      await persist(d, "edit/" + agent);
      await persist(null);
      await save(agent, d, 0);
      if (!d.job) await persist(null, "edit/" + agent);
    };
  const url = (k: Layer) => source(id, s[k], d.assets);
  const process = async (url: string, file: File) => {
    const n = ++seq.current;
    const data = await raster(url, layer === "avatar" ? 384 : 1440);
    const key = await digest(data);
    if (n !== seq.current) return;
    const assets = { ...d.assets, [key]: data };
    if (layer === "portrait") await localDraft("master/" + key, file).catch(() => toast("无法保存本地母版"));
    if (n === seq.current) patch({ [layer]: key }, assets);
  };
  const master = async () => {
    const f = await localDraft<File | string>("master/" + s.portrait);
    if (!f) throw Error("此浏览器没有保存该母版");
    const a = document.createElement("a");
    a.href = typeof f === "string" ? dataUrl(f) : URL.createObjectURL(f);
    a.download = typeof f === "string" ? id + (f.startsWith("/9j/") ? ".jpg" : ".png") : f.name;
    a.click();
    if (typeof f !== "string") setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  };
  const upload = async (file: File) => {
    if (!/^image\/(png|jpeg|webp)$/.test(file.type) || file.size > 12000000)
      throw Error("请选择 12 MB 内的 PNG、JPEG 或 WebP");
    const tmp = URL.createObjectURL(file);
    try {
      await process(tmp, file);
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
    for (const key of new Set(
      [...layers.map((k) => s[k]), s.closed || "", ...Object.values(s.rig?.planes ?? {})].filter(localId),
    )) {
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
    download(
      id + "-skin.json",
      JSON.stringify({ version: s.motion || s.closed || s.rig ? 2 : 1, skin: validateSkin(s), assets }),
    );
  };
  const importSkin = async (file: File) => {
    const n = ++seq.current;
    if (file.size > 8000000) throw Error("文件过大");
    const data = JSON.parse(await file.text());
    if (![1, 2].includes(data.version)) throw Error("不支持的版本");
    const skin = validateSkin(data.skin),
      assets = { ...d.assets };
    for (const key of new Set(
      [...layers.map((k) => skin[k]), skin.closed || "", ...Object.values(skin.rig?.planes ?? {})].filter(localId),
    )) {
      const b64 = data.assets?.[key];
      if (typeof b64 !== "string" || (!b64.startsWith("/9j/") && !b64.startsWith("iVBOR")) || (await digest(b64)) !== key)
        throw Error("图片校验失败");
      await load(dataUrl(b64));
      assets[key] = b64;
    }
    if (n === seq.current)
      patch({ closed: undefined, rig: undefined, model: undefined, mapping: undefined, motion: "static", ...skin }, assets);
  };
  const derive = async () => {
    const n = ++seq.current,
      im = await picture(url("portrait")),
      c = surface(384, 384);
    const w = Math.min(im.width * 0.62, im.height);
    c.drawImage(
      im,
      Math.max(0, Math.min(im.width - w, (s.rig?.crop[0] ?? 0.5) * im.width - w / 2)),
      Math.max(0, Math.min(im.height - w, im.height * crop - w / 2)),
      w,
      w,
      0,
      0,
      384,
      384,
    );
    const data = c.canvas.toDataURL().split(",")[1],
      key = await digest(data);
    const theme = surface(1, 1);
    theme.drawImage(c.canvas, 0, 0, 1, 1);
    const rgb = [...theme.getImageData(0, 0, 1, 1).data].slice(0, 3);
    const tint = (f: number, b = 0) =>
      "#" +
      rgb
        .map((v) =>
          Math.round(f * v + b)
            .toString(16)
            .padStart(2, "0"),
        )
        .join("");
    let rig = s.rig;
    if (!rig)
      try {
        rig = await bind(url("portrait"));
      } catch {
        toast("请手工校准五官");
      }
    if (n === seq.current)
      patch(
        {
          avatar: key,
          accent: tint(1),
          bg: tint(0.06, 239),
          bubble: tint(0.16, 211),
          ink: tint(0.22),
          action: tint(0.36),
          ...(rig ? { rig, motion: "rig2d" } : {}),
        },
        { ...d.assets, [key]: data },
      );
  };
  const collect = async (job: string, n: number) => {
    busy(true);
    try {
      while (n === seq.current) {
        const result = await api("/appearance/jobs/" + job);
        if (n !== seq.current || result.draftId !== d.draftId || result.generationId !== job) return;
        if (["running", "queued"].includes(result.state)) {
          await new Promise((r) => setTimeout(r, 1250));
          continue;
        }
        const next: Partial<Skin> = {},
          assets = { ...d.assets };
        for (const item of result.steps) {
          const slot = item.slot as Layer;
          if (item.error) {
            toast(labels[slot] + item.error);
            continue;
          }
          if (!item.image || locked(slot)) continue;
          const data = await raster(dataUrl(item.image), slot === "avatar" ? 384 : 1440),
            key = await digest(data);
          if (n !== seq.current) return;
          assets[key] = data;
          if (result.steps.length === 1) {
            choose(slot);
            add([key]);
            if (slot === "portrait") await localDraft("master/" + key, item.image).catch(() => toast("无法保存本地母版"));
          } else next[slot] = key;
        }
        if (n === seq.current) {
          change({
            ...d,
            job: undefined,
            frames: next.scene || !s.rig ? undefined : d.frames,
            skin: { ...s, ...next },
            assets,
          });
          toast(
            result.state === "interrupted" ? "结果未知，请先查询服务商，勿重复付费" : result.state + " · 请预览后再应用",
          );
        }
        return;
      }
    } finally {
      if (seq.current === n) busy(false);
    }
  };
  const generate = async (scope: "single" | "set" | "missing" = "single") => {
    const svc = config.service;
    const slots =
      scope === "single" ? [layer] : layers.filter((k) => k !== "portrait" && !locked(k) && (scope === "set" || !s[k]));
    if (!slots.length) return toast("无待生成项目");
    const ref = scope !== "single" || layer !== "portrait" || keepPerson || keepClothes;
    const steps = slots.map((slot) => ({
      slot,
      prompt:
        (slot === "avatar"
          ? "方形头像"
          : slot === "scene"
            ? "竖版独立场景，无人物"
            : "竖版角色原画，" + labels[slot] + "，中性正面，单人上半身，保持眼睛下巴肩线对齐") +
        "：" +
        s.description +
        (ref && slot !== "scene" ? "。保留参考图中人物的面容、发型、瞳色、饰物和服装" : ""),
    }));
    const n = ++seq.current;
    if (
      !(await ask(
        [
          svc.provider,
          svc.model,
          svc.price,
          "最多 " + steps.length + " 次，在途请求取消后可能仍计费",
          ...steps.map((s) => s.prompt),
          ref ? "每次同时发送当前立绘。" : "只发送以上描述。",
        ].join("\n"),
      )) ||
      n !== seq.current
    )
      return;
    const reference = ref ? await raster(url("portrait"), 1024) : undefined;
    if (n !== seq.current) return;
    const job = crypto.randomUUID();
    change({ ...d, job });
    const token = seq.current;
    await api("/appearance/jobs", {
      body: { ...svc, confirmed: true, steps, reference, draftId: d.draftId, generationId: job },
    });
    await collect(job, token);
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
  const bundled = bundledCharacter(s);
  const preview = layer === "scene" ? url("portrait") : url(layer) || url("portrait");
  return (
    <details class="atelier">
      <summary>✦　角色工坊 · {s.name}</summary>
      <p class="muted">选一个预设即可使用。也可以选「头像」或「立绘」上传本地图片。{create?"创建时一起保存。":"预览满意后点「应用外观」。"}</p>
      <div class="actions">
        {characters.map(id => <Btn small kind={bundled === id ? "primary" : "ghost"}
          onClick={() => reset(animatedPreset(id))}>{animatedPreset(id).name}</Btn>)}
        {bundled && <small>已绑定 · 含 11 个 CoreS3 动作槽位，应用后可在设备页开启外观跟随</small>}
      </div>
      <details class="motion-options"><summary>动态立绘、自动绑定与 CoreS3 预览</summary>
      <div class="actions">
        {localId(s.portrait) && <Btn onClick={master}>取回本机母版</Btn>}
        {recover && <Btn onClick={() => change(recover)}>恢复本机草稿</Btn>}
        {d.job && !loading && <Btn onClick={() => collect(d.job!, ++seq.current)}>恢复任务</Btn>}
        <label>
          头像中心
          <input type="range" min="0" max="1" step=".01" value={crop} onInput={(e) => offset(+e.currentTarget.value)} />
        </label>
        <Btn disabled={!s.portrait} onClick={derive}>
          本地生成头像、主题与动作
        </Btn>
        {config?.service &&
          (["set", "missing"] as const).map((k) => (
            <Btn disabled={loading || !s.portrait || !s.description} onClick={() => generate(k)}>
              {k === "set" ? "基于此立绘生成整套" : "只补缺失"}
            </Btn>
          ))}
        <small>
          缺少{" "}
          {layers
            .filter((k) => !s[k])
            .map((k) => labels[k])
            .join("、") || "无"}{" "}
          · 发布前检查构图
        </small>
      </div>
      <div class="actions">
        桌面动作
        <select value={s.motion ?? "static"} onChange={(e) => patch({ motion: e.currentTarget.value as Skin["motion"] })}>
          <option value="cubism">标准 Live2D</option>
          <option value="static">静态兼容</option>
          <option value="auto">自动</option>
          <option value="sprites">动态插画</option>
          <option value="rig2d">自研动态立绘</option>
        </select>
        <label>
          对齐的闭眼帧
          <input
            type="file"
            accept="image/png,image/jpeg"
            onChange={async (e) => {
              const f = e.currentTarget.files?.[0];
              if (!f) return;
              const url = URL.createObjectURL(f);
              try {
                const data = await raster(url, 1440),
                  key = await digest(data);
                patch({ closed: key }, { ...d.assets, [key]: data });
              } catch (e) {
                toastErr(e);
              } finally {
                URL.revokeObjectURL(url);
              }
            }}
          />
        </label>
      </div>
      {!create && <Models s={s} id={id} patch={patch} />}
      {!s.rig && s.motion && (
        <div class="rig-view">
          <Stage id={id} skin={s} state="idle" src={(k) => source(id, k, d.assets)} name={s.name} />
        </div>
      )}
      {!s.rig && s.portrait && (
        <Core
          key={JSON.stringify([...layers.map((l) => s[l]), s.closed])}
          s={s}
          src={(k) => source(id, k, d.assets)}
          onBake={(frames) => {
            if (latest.current === d) change({ ...d, frames: frames.idle ? frames : undefined });
          }}
        />
      )}
      {d.frames && <small>已烘焙，应用外观后发布设备包</small>}
      {s.rig && (
        <details>
          <summary>全幅 PNG 图层 · 与母版共用坐标</summary>
          {(["back", "fringe", "ornament"] as const).map((k, i) => (
            <div class="actions">
              {["后发", "刘海", "发饰"][i]}
              <input
                type="file"
                accept="image/png"
                onChange={async (e) => {
                  const file = e.currentTarget.files?.[0];
                  if (!file || !s.rig) return;
                  const n = ++seq.current,
                    tmp = URL.createObjectURL(file);
                  try {
                    if (file.size > 12000000 || file.type !== "image/png") throw Error("请选择 12 MB 内的透明 PNG");
                    const data = await raster(tmp, 1440);
                    if (!data.startsWith("iVBOR")) throw Error("需要透明 PNG");
                    const h = await digest(data);
                    if (n === seq.current)
                      patch({ rig: { ...s.rig, planes: { ...s.rig.planes, [k]: h } } }, { ...d.assets, [h]: data });
                  } catch (e) {
                    toastErr(e);
                  } finally {
                    URL.revokeObjectURL(tmp);
                  }
                }}
              />
              {s.rig?.planes?.[k] && (
                <>
                  <img height="48" src={source(id, s.rig.planes[k]!, d.assets)} />
                  <Btn
                    onClick={() => {
                      const planes = { ...s.rig!.planes };
                      delete planes[k];
                      patch({ rig: { ...s.rig!, planes } });
                    }}
                  >
                    移除
                  </Btn>
                </>
              )}
            </div>
          ))}
        </details>
      )}
      <Calibrate
        onBake={(frames) => {
          if (latest.current === d) change({ ...d, frames });
        }}
        key={s.portrait}
        id={id}
        skin={s}
        patch={patch}
        src={(k) => source(id, k, d.assets)}
      />
      </details>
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
              <Btn small onClick={() => patch({ motion: "static", rig: undefined, closed: undefined, mapping: undefined, model: undefined, ...t })}>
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
                  if (d.job) api("/appearance/jobs/" + d.job + "/cancel", { body: {} }).catch(toastErr);
                  change({ ...d, job: undefined });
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
                onClick={() => generate()}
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
