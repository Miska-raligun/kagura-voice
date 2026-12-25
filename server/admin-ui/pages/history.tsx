// 版本记录：人设、记忆、技能、设置、agent 改过的文件，每次改动一版；看改了什么、恢复
import { useState } from "preact/hooks";
import { api, enc, fmtTime, go } from "../api.ts";
import { Btn, Card, Empty, Err, Select, confirmDo, toast, toastErr, useLoad } from "../ui.tsx";
import { Patch } from "./common.tsx";

const MARK: Record<string, [string, string]> = { A: ["plus", "新建"], M: ["", "改"], D: ["minus", "删"] };

/** arg = 「范围」或「范围|文件」 */
export function History({ arg }: { arg: string }) {
  const i = arg.indexOf("|"), root = i < 0 ? arg : arg.slice(0, i), path = i < 0 ? "" : arg.slice(i + 1);
  const [limit, setLimit] = useState(50);
  const [open, setOpen] = useState("");
  const [d, reload, err] = useLoad(() => api(`/history?root=${enc(root)}&path=${enc(path)}&limit=${limit}`), [root, path, limit]);
  if (!d) return <Err msg={err} />;
  const label = (id: string) => d.roots.find((r: any) => r.id === id)?.label ?? id;
  const act = (url: string, body: any) => async () => { try { toast((await api(url, { body })).text); await reload(); } catch (e) { toastErr(e); } };
  return <>
    <Err msg={d.error && `现在没在记：${d.error}`} />
    <div class="row hist">
      <Select value={root} onChange={(v) => go("history", v)} options={[["", "全部"], ...d.roots.map((r: any) => [r.id, r.label] as [string, string])]} />
      {path && <><code>{path}</code><Btn small kind="ghost" onClick={() => go("history", root)}>看全部文件</Btn></>}
      <span class="grow" />
      <Btn small kind="ghost" onClick={confirmDo("清空所有版本记录，从现在的样子重新开始记？文件本身不动，但以前的版本都找不回来了。", async () => { try { await api("/history", { method: "DELETE" }); toast("清空了"); await reload(); } catch (e) { toastErr(e); } })}>清空记录</Btn>
    </div>
    <Card>
      {!d.versions.length && <Empty>还没有版本</Empty>}
      {d.versions.map((v: any) => {
        const shown = v.files.slice(0, 30);
        return <div class="ver" key={v.root + v.commit}>
          <div class="row"><b>{v.why}</b><span class="muted">{v.who && `${d.roots.find((r: any) => r.id === `agent-${v.who}`)?.label ?? v.who} · `}{fmtTime(v.ts)}{!root && ` · ${label(v.root)}`}</span>
            {v.session && <a onClick={() => go("sessions", `${v.session.split(":")[0]}|${v.session}`)}>看对话</a>}
            <span class="grow" />
            {!path && v.files.length > 1 && v.root !== "settings" && v.why !== "开始记录" && <Btn small kind="ghost" onClick={confirmDo(`把这次动过的 ${v.files.length} 个文件都退回到这次改动之前？那次新建的会删掉；之后对它们的改动也会退掉（现在的内容会留一版，还能找回来）。`, act("/history/undo", { root: v.root, commit: v.commit }))}>整个撤销</Btn>}</div>
          {shown.map((f: any) => {
            const k = `${v.root}|${v.commit}|${f.path}`, [c, t] = MARK[f.status] ?? ["", f.status];
            return <div>
              <a class="ver-file" onClick={() => setOpen(open === k ? "" : k)}><span class={c}>{t}</span> {f.path}</a>
              {open === k && <Detail v={v} f={f} act={act} only={!!path} />}
            </div>;
          })}
          {v.files.length > shown.length && <small class="muted">还有 {v.files.length - shown.length} 个文件</small>}
        </div>;
      })}
      {d.versions.length >= limit && limit < 1000 && <Btn small onClick={() => setLimit(limit + 100)}>更早的</Btn>}
    </Card>
  </>;
}

function Detail({ v, f, act, only }: { v: any; f: any; act: (url: string, body: any) => () => Promise<void>; only: boolean }) {
  const [p, , err] = useLoad(async () => (await api(`/history/diff?root=${enc(v.root)}&commit=${v.commit}&path=${enc(f.path)}`)).patch as string);
  const back = (before: boolean) => confirmDo(`把 ${f.path} 恢复到这次改动${before ? "之前" : "之后"}的样子？现在的内容会留一版，还能找回来。`, act("/history/restore", { root: v.root, commit: v.commit, path: f.path, before }));
  return <div class="diff one"><Err msg={err} />{p !== undefined && <Patch text={p} />}
    <div class="actions wrap">
      {v.root !== "settings" || !/channels\.json$/.test(f.path) ? <>
        {f.status !== "A" && <Btn small onClick={back(true)}>恢复到改之前</Btn>}
        {f.status !== "D" && <Btn small onClick={back(false)}>恢复到这一版</Btn>}</> : <small class="muted">渠道设置只能看</small>}
      {!only && <Btn small kind="ghost" onClick={() => go("history", `${v.root}|${f.path}`)}>这个文件的历史</Btn>}
    </div></div>;
}
