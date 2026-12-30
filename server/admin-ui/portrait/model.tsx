import type { Skin } from "../../src/appearance.ts";
import { useLoad, ask, toastErr } from "../ui.tsx";
import { api, enc } from "../api.ts";
import { sample } from "../../src/visual/driver.ts";
import { useState, useEffect } from "preact/hooks";
let loading: Promise<void> | undefined;
function component() {
  return (loading ??= new Promise<void>((resolve, reject) => {
    const tag = document.createElement("script");
    tag.src = "/api/admin/appearance/runtime";
    tag.onload = () => resolve();
    tag.onerror = () => {
      loading = undefined;
      tag.remove();
      reject(Error("未安装或组件校验失败"));
    };
    document.head.append(tag);
  }));
}
const root = (id: string, model: string) => "/agents/" + enc(id) + "/models/" + model + "/";
export async function mount(canvas: HTMLCanvasElement, id: string, s: Skin, signal: AbortSignal) {
  await component();
  signal.throwIfAborted();
  const sdk = (window as any).KaguraCubism;
  if (sdk?.api !== 1) throw Error("组件 API 不兼容");
  const base = root(id, s.model!),
    meta = await api(base + "index");
  const actor = await sdk.mount(
    canvas,
    meta,
    async (name: string) => {
      const hash = meta.resources[name];
      if (!/^[0-9a-f]{64}$/.test(hash)) throw Error("未授权资源");
      const r = await fetch("/api/admin" + base + hash, { signal });
      if (!r.ok) throw Error("资源不可用");
      const data = await r.arrayBuffer();
      if (
        Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (v) => v.toString(16).padStart(2, "0")).join(
          "",
        ) !== hash
      )
        throw Error("模型摘要错误");
      return data;
    },
    s.mapping ?? {},
  );
  if(!signal.aborted)window.dispatchEvent(new CustomEvent("kg-cubism-parameters",{detail:{id,model:s.model,params:actor.params}}));
  return actor;
}
export function Models({ s, id, patch }: { s: Skin; id: string; patch: (v: Partial<Skin>) => void }) {
  const [meta] = useLoad(() => (s.model ? api(root(id, s.model) + "index") : Promise.resolve(null)), [s.model, id]);
  const [params,setParams]=useState<string[]>([]);
  useEffect(()=>{
    setParams([]);
    const update=(event:Event)=>{
      const detail=(event as CustomEvent).detail;
      if(detail.id===id && detail.model===s.model && Array.isArray(detail.params))setParams(detail.params)
    };
    window.addEventListener("kg-cubism-parameters",update);
    return ()=>window.removeEventListener("kg-cubism-parameters",update);
  },[id,s.model]);
  const [channel, pick] = useState("headX");
  return (
    <details>
      <summary>标准 Live2D · {s.model ? "已导入" : "需导入已绑定模型"}</summary>
      <p>仅使用已授权的本地 Cubism SDK for Web 组件。默认不下载，未配置时回退同角色立绘。ZIP 仅限模型数据，最多 32 MiB。</p>
      <input
        type="file"
        accept=".zip"
        onChange={async (e) => {
          const f = e.currentTarget.files?.[0];
          if (!f || !(await ask("确认拥有模型使用授权？模型保存在此 Agent 数据目录，不导出到设备。"))) return;
          try {
            const res = await fetch("/api/admin/appearance/model?agent=" + enc(id), { method: "POST", body: f });
            const data = await res.json();
            if (!res.ok) throw Error(data.error);
            patch({ model: data.id, mapping: {}, motion: "cubism" });
          } catch (e) {
            toastErr(e);
          }
        }}
      />
      {meta && (
        <>
          <p>
            {meta.entry} · 纹理约 {Math.ceil(meta.pixels / 262144)} MiB
          </p>
          {["idle", "listen", "think", "speak", "pet"].map((k) => (
            <div>
              {k}
              {["motion", "expression"].map((type) => (
                <select
                  value={s.mapping?.[type + "." + k] || ""}
                  onChange={(e) => patch({ mapping: { ...s.mapping, [type + "." + k]: e.currentTarget.value } })}
                >
                  <option value="">{type} · 中性</option>
                  {meta[type + "s"].map((name: string) => (
                    <option value={name}>{name}</option>
                  ))}
                </select>
              ))}
            </div>
          ))}
          <select value={channel} onChange={(e) => pick(e.currentTarget.value)}>
            {Object.keys(sample(0, "idle")).map((k) => (
              <option>{k}</option>
            ))}
          </select>
          <input
            list="kg-params" placeholder="模型参数 ID"
            value={s.mapping?.["param." + channel] || ""}
            onChange={(e) => patch({ mapping: { ...s.mapping, ["param." + channel]: e.currentTarget.value } })}
          />
          <datalist id="kg-params">{params.map(name=><option value={name}/>)}</datalist>
          {params.length>0&&<small>已读取 {params.length} 个模型参数　{Object.entries(s.mapping??{}).filter(([key,v])=>key.startsWith("param.")&&v&&!params.includes(v)).map(([,v])=>"缺少 "+v).join("、")}</small>}
        </>
      )}
    </details>
  );
}
