import {audition} from "../portrait/voice.ts";
import { TabFace, Workshop, afterCreate } from "../skins.tsx";
// Agents：新建/复制/删除；基本信息、人设文件（带字数预算）、工具与技能白名单、heartbeat、通信权限
import { useEffect, useRef, useState } from "preact/hooks";
import { api, chars, enc, go } from "../api.ts";
import { Btn, Card, Empty, Err, Field, Input, Select, Split, Tabs, TextArea, Toggle, confirmDo, toast, toastErr, useLoad } from "../ui.tsx";
import { ExternalTab, NewExternal } from "./external.tsx";
import { DeliveryPicker } from "./jobs.tsx";

type Tab = "basic" | "soul" | "tools" | "heartbeat" | "a2a";

export function Agents({ arg }: { arg: string }) {
  const [list, reload, err] = useLoad(() => api<any[]>("/agents"));
  const [creating, setCreating] = useState<"" | "own" | "external">("");
  const cur = arg || list?.[0]?.id || "";
  return (
    <Split left={<>
      <Err msg={err} />
      <ul class="list">{list?.map((a) => (
        <li class={a.id === cur ? "on" : ""} onClick={() => { setCreating(""); go("agents", a.id); }}>
          <TabFace id={a.id} name={a.name}/><b>{a.name}</b><small>{a.id}{a.order === Math.min(...list.filter((x) => !x.external).map((x) => x.order)) && !a.external ? " · 默认" : ""}{a.external ? " · 外部" : ""}</small>
        </li>))}</ul>
      <Btn onClick={() => setCreating("own")}>＋ 新建 agent</Btn>
      <Btn onClick={() => setCreating("external")}>＋ 添加外部 agent</Btn>
    </>}>
      {creating === "external" ? <NewExternal list={list ?? []} done={(id) => { setCreating(""); reload(); if (id) go("agents", id); }} />
        : creating ? <NewAgent list={(list ?? []).filter((x) => !x.external)} done={(id) => { setCreating(""); reload(); if (id) go("agents", id); }} />
        : cur ? <AgentDetail key={cur} id={cur} onChange={reload} /> : <Empty>暂无 agent</Empty>}
    </Split>
  );
}

function NewAgent({ list, done }: { list: any[]; done: (id?: string) => void }) {
  const [f, set] = useState({ id: "", name: "", per: "111", copy_from: "", workspace_dir: "" });
  const look = useRef(async (_id:string) => {});
  const create = async () => {
    await api("/agents", { body: { id: f.id, name: f.name || f.id, per: Number(f.per), copy_from: f.copy_from || undefined, workspace_dir: f.workspace_dir.trim() || undefined } });
    toast("已创建");
    await afterCreate(look,f.id);
    done(f.id);
  };
  return (
    <Card title="新建 agent" actions={<Btn kind="ghost" onClick={() => done()}>取消</Btn>}>
      <div class="form">
        <Field label="id" hint="字母、数字、_-；也是设备图片目录名"><Input value={f.id} onInput={(v) => set({ ...f, id: v })} /></Field>
        <Field label="名字"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <Field label="百度音色 per"><Input value={f.per} onInput={(v) => set({ ...f, per: v })} /></Field>
        <Field label="复制人设自"><Select value={f.copy_from} onChange={(v) => set({ ...f, copy_from: v })} options={[["", "不复制（模板）"], ...list.map((a) => [a.id, a.name] as [string, string])]} /></Field>
        <Field label="工作目录" hint="留空用默认位置；可以指向已有的工作区"><Input value={f.workspace_dir} placeholder="默认" onInput={(v) => set({ ...f, workspace_dir: v })} /></Field>
      </div>
      <Workshop id={f.id} name={f.name} create={look}/>
      <Btn kind="primary" onClick={create} disabled={!f.id}>创建</Btn>
    </Card>
  );
}

function AgentDetail({ id, onChange }: { id: string; onChange: () => void }) {
  const [a, reload, err] = useLoad(() => api(`/agents/${enc(id)}`), [id]);
  const [tab, setTab] = useState<Tab>("basic");
  if (!a) return <Err msg={err} />;
  const save = async (patch: any) => { await api(`/agents/${enc(id)}`, { method: "PATCH", body: patch }); toast("已保存"); reload(); onChange(); };
  return (
    <>
      <div class="titlebar">
        <h3>{a.name} <small class="muted">{a.id}</small></h3>
        <div class="actions">
          {!a?.external?.terminal && <Btn kind="ghost" onClick={() => go("sessions", `${id}|${id}:webchat:${Date.now().toString(36)}`)}>新对话</Btn>}
          <Btn kind="ghost" onClick={() => go("sessions", id)}>会话</Btn>
          <Btn kind="danger" onClick={confirmDo(`删除 ${a.name}？目录将移至 agents/.trash/${a.workspace_dir ? "（自定义工作目录不会动）" : ""}。`, async () => { await api(`/agents/${enc(id)}`, { method: "DELETE" }); toast("已删除"); onChange(); go("agents"); })}>删除</Btn>
        </div>
      </div>
      {!a.external?.terminal && <Workshop key={id} id={id} name={a.name}/>}
      {a.external ? <ExternalTab key={a.id} a={a} save={save} /> : <><Tabs value={tab} onChange={setTab} tabs={[["basic", "基本"], ["soul", "人设文件"], ["tools", "工具与技能"], ["heartbeat", "Heartbeat"], ["a2a", "通信权限"]]} />
      {tab === "basic" && <Basic a={a} save={save} />}
      {tab === "soul" && <SoulFiles id={id} />}
      {tab === "tools" && <ToolsTab a={a} save={save} />}
      {tab === "heartbeat" && <HeartbeatTab a={a} save={save} />}
      {tab === "a2a" && <A2ATab a={a} save={save} />}</>}
    </>
  );
}

function Basic({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const [f, set] = useState({ ...a, aliases: a.aliases.join("，") });
  const [models] = useLoad(() => api("/models"));
  const opts: [string, string][] = [["", `默认（${models?.default || "未配置"}）`], ...(models?.models ?? []).map((m: any) => [m.ref, m.ref] as [string, string])];
  const cheapOpts: [string, string][] = [["", `默认（${models?.cheap || "同主模型"}）`], ...(models?.models ?? []).map((m: any) => [m.ref, m.ref] as [string, string])];
  const [conf] = useLoad(() => api("/config"));
  const speech = conf?.config?.speech ?? {};
  const providers: any[] = speech.providers?.length ? speech.providers : [{ id: "baidu", kind: "baidu", name: "百度" }];
  const defTts = providers.find((p) => p.id === speech.tts) ?? providers[0];
  const cur = providers.find((p) => p.id === f.tts_provider) ?? defTts;
  const pname = (p: any) => p?.name || p?.id;
  const preview = async () => {
    const blob = await api<Blob>("/tts", { body: { per: Number(f.per), provider: f.tts_provider || undefined, voice: f.tts_voice || undefined, text: `你好，我是${f.name}。` } });
    await audition(a.id,blob);
  };
  return (
    <Card>
      <div class="form">
        <Field label="名字"><Input value={f.name} onInput={(v) => set({ ...f, name: v })} /></Field>
        <Field label="别名" hint="语音切换角色时识别的叫法，逗号分隔"><Input value={f.aliases} onInput={(v) => set({ ...f, aliases: v })} /></Field>
        <Field label="语音合成" hint="在 设置 → 语音 中添加服务商"><Select value={f.tts_provider ?? ""} onChange={(v) => set({ ...f, tts_provider: v })}
          options={[["", `默认（${pname(defTts)}）`], ...providers.map((p) => [p.id, pname(p)] as [string, string])]} /></Field>
        {cur?.kind === "baidu"
          ? <Field label="百度音色 per" hint={<a onClick={preview}>▶ 试听</a>}><Input value={f.per} onInput={(v) => set({ ...f, per: v })} /></Field>
          : <Field label="音色" hint={<>{cur?.kind === "minimax" ? "voice_id" : "voice 名或声音 id"}，留空用服务商默认 · <a onClick={preview}>▶ 试听</a></>}>
            <Input value={f.tts_voice ?? ""} placeholder={cur?.voice || ""} onInput={(v) => set({ ...f, tts_voice: v })} /></Field>}
        <Field label="设备图片目录" hint={'设备 resource/<目录>/；默认 agent 留空'}><Input value={f.device_role} onInput={(v) => set({ ...f, device_role: v })} /></Field>
        <Field label="模型"><Select value={f.model} onChange={(v) => set({ ...f, model: v })} options={opts} /></Field>
        <Field label="便宜模型" hint="用于压缩、记忆整理、heartbeat"><Select value={f.cheap_model} onChange={(v) => set({ ...f, cheap_model: v })} options={cheapOpts} /></Field>
        <Field label="排序" hint="角色切换顺序，最小者为默认"><Input type="number" value={f.order} onInput={(v) => set({ ...f, order: v })} /></Field>
        <Field label="语音回复字数" hint="设备语音回复、IM 回复朗读的字数上限"><Input type="number" value={f.voice_max_chars} onInput={(v) => set({ ...f, voice_max_chars: v })} /></Field>
        <Field label="压缩阈值（token）" hint="历史超出后压缩为摘要"><Input type="number" value={f.compaction.max_tokens} onInput={(v) => set({ ...f, compaction: { ...f.compaction, max_tokens: v } })} /></Field>
        <Field label="压缩后保留条数"><Input type="number" value={f.compaction.keep_messages} onInput={(v) => set({ ...f, compaction: { ...f.compaction, keep_messages: v } })} /></Field>
        <Field label="工作目录" wide hint={a.workspace_error ? <span class="over">{a.workspace_error}</span> : <>当前：<code>{a.workspace}</code></>}>
          <Input value={f.workspace_dir ?? ""} placeholder="默认（数据目录 agents/ 下）" onInput={(v) => set({ ...f, workspace_dir: v })} /></Field>
        <Field label="会话" wide><Toggle checked={f.device_in_main} onChange={(v) => set({ ...f, device_in_main: v })} label="设备对话并入 main 会话" /></Field>
      </div>
      <Btn kind="primary" onClick={() => save({
        name: f.name, aliases: String(f.aliases).split(/[,，\s]+/).filter(Boolean), per: Number(f.per), tts_provider: f.tts_provider ?? "", tts_voice: f.tts_voice ?? "", device_role: f.device_role,
        model: f.model, cheap_model: f.cheap_model, order: Number(f.order), voice_max_chars: Number(f.voice_max_chars),
        compaction: { max_tokens: Number(f.compaction.max_tokens), keep_messages: Number(f.compaction.keep_messages) }, device_in_main: f.device_in_main,
        workspace_dir: String(f.workspace_dir ?? "").trim(),
      })}>保存</Btn>
    </Card>
  );
}

const SOUL_DESC: Record<string, string> = {
  "SOUL.md": "性格、语气、价值观", "IDENTITY.md": "名字、自我介绍、外形", "USER.md": "主人的称呼、家人、作息、口味与习惯",
  "AGENTS.md": "你定的规矩（工具和系统机制怎么用系统会自动告诉她，不用写）", "TOOLS.md": "这台电脑的环境与经验：路径、网站、命令", "HEARTBEAT.md": "heartbeat 检查清单",
  "MEMORY.md": "长期记忆",
};

/** 编辑一个文件。src = 读写地址（默认这个 agent 的文件；共享人设传 /shared/file） */
export function FileEditor({ id, path, budget, budgets, onBudget, src, onSaved, actions }: {
  id: string; path: string; budget?: number; budgets?: Record<string, number>; onBudget?: () => void;
  src?: string; onSaved?: () => void; actions?: any;
}) {
  const url = `${src ?? `/agents/${enc(id)}/file`}?path=${enc(path)}`;
  const [text, setText] = useState<string | null>(null);
  const [orig, setOrig] = useState("");
  const [ver, setVer] = useState(0);
  // base：打开时文件的版本，保存时带回去；这期间文件被改过（她记了新的、整理过）服务端就不覆盖（409）
  const [base, setBase] = useState("");
  const [stale, setStale] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => { setText(null); setStale(false); setErr(""); api(url).then((r) => { setText(r.content); setOrig(r.content); setBase(r.version ?? ""); }).catch((e) => setErr(String(e?.message ?? e))); }, [url, ver]);
  // 给外面用的「重新加载」（整理记忆做完、恢复默认）：有没保存的字就不动，文件真变了只提示。
  // 调用的人拿到的可能是好几次渲染之前的函数，所以现状放 ref
  const now = useRef({ dirty: false, base });
  now.current = { dirty: text !== null && text !== orig, base };
  const refresh = () => {
    if (!now.current.dirty) return setVer((v) => v + 1);
    void api(url).then((r) => { if ((r.version ?? "") !== now.current.base) setStale(true); }).catch(toastErr);
  };
  if (text === null) return err ? <Err msg={err} /> : <div class="muted">加载中…</div>;
  const n = chars(text.trim());
  return (
    <>
      <TextArea value={text} onInput={setText} rows={18} mono />
      <div class="row">
        <span class={budget && n > budget ? "over" : "muted"}>{n} 字{budget ? ` / 注入上限 ${budget}` : ""}</span>
        {budget && budgets && <Btn small kind="ghost" title="所有 agent 的同名文件共用这个上限" onClick={async () => {
          const v = window.prompt(`${path} 注入上限（字，所有 agent 共用）`, String(budget));
          const nb = Math.trunc(Number(v));
          if (!v || !(nb > 0)) return;
          try { await api("/config", { method: "PUT", body: { prompt_budgets: { ...budgets, [path]: nb } } }); toast(`注入上限改成 ${nb}，下一轮对话生效`); onBudget?.(); } catch (e) { toastErr(e); }
        }}>改上限</Btn>}
        {actions?.(refresh)}
        <Btn small kind="ghost" title="以前的版本，可以看改动、恢复" onClick={() => go("history", src ? `global|shared_persona/${path}` : `agent-${id}|${path}`)}>历史</Btn>
        <span class="grow" />
        {stale ? <span class="over">文件在你打开后被改过，没保存</span> : text !== orig && <span class="muted">未保存</span>}
        {stale && <Btn small kind="ghost" onClick={() => setVer(ver + 1)}>重新加载</Btn>}
        <Btn kind="primary" disabled={text === orig} onClick={async () => {
          try {
            const r = await api<any>(url, { method: "PUT", body: { content: text, base } });
            // 存完换成新版本，接着改再存不会被当成过期
            setOrig(text); setBase(r?.version ?? ""); setStale(false); toast("已保存，下一轮对话生效"); onSaved?.();
          } catch (e: any) { if (/打开之后被改过/.test(String(e?.message ?? e))) setStale(true); toastErr(e); }
        }}>保存</Btn>
      </div>
    </>
  );
}

/** 恢复默认：先备份原文件（工作目录 .persona-backup-<时间>/），再换成默认内容 */
function ResetBtns({ agent, path, shared, refresh }: { agent: string; path: string; shared?: boolean; refresh: () => void }) {
  if (path === "MEMORY.md") return null;
  const run = (who: string, msg: string) => confirmDo(msg, async () => {
    try {
      const r = await api<any>("/persona/reset", { method: "POST", body: { agent: who, path } });
      toast(`已恢复默认${r.backups?.length ? `，原文件备份在 ${r.backups.join("；")}` : ""}`);
      refresh();
    } catch (e) { toastErr(e); }
  });
  if (shared) return <Btn small kind="ghost" onClick={run("_shared", `把共享的 ${path} 恢复成默认内容？原文件会先备份。`)}>恢复默认</Btn>;
  return <>
    <Btn small kind="ghost" onClick={run(agent, `把这个 agent 的 ${path} 恢复默认？原文件会先备份。`)}>恢复默认</Btn>
    <Btn small kind="ghost" onClick={run("*", `把所有 agent 的 ${path} 都恢复默认？每个原文件都会先备份。`)}>所有 agent 一起恢复</Btn>
  </>;
}

/**
 * 整理：记忆（USER.md 自动记录 + MEMORY.md）或守则（AGENTS / TOOLS / HEARTBEAT）。合并重复、删掉过时的，删掉的进归档文件，改之前备份。
 * 系统每周也会自动做。SOUL / IDENTITY 是主人写的设定，不整理
 */
function TidyBtn({ id, scope, refresh }: { id: string; scope: "memory" | "docs"; refresh: () => void }) {
  const [busy, setBusy] = useState(false);
  const [st, reload] = useLoad(() => api<any>("/memory-tidy"));
  const run = st?.running?.[id];
  const [, tick] = useState(0);
  // 整理在后台跑：每 2 秒看一眼做到哪了，做完弹出结果
  useEffect(() => {
    if (!run) return;
    const t = setInterval(async () => {
      tick((x) => x + 1);
      try {
        const s = await api<any>("/memory-tidy");
        if (!s.running?.[id]) {
          const r = s.last?.[id];
          if (busy && r) toast(r.text || ({ done: "整理好了", nochange: "看过了，没什么要改的", skipped: `先没动：${r.why}`, failed: `没整理成：${r.why}` } as any)[r.status] || r.status, r.status === "failed" ? "err" : undefined);
          setBusy(false); refresh();
        }
        reload();
      } catch { /* 下次再看 */ }
    }, 2000);
    return () => clearInterval(t);
  }, [!!run, busy]);
  const secs = (t: number) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s >= 60 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${s} 秒`; };
  const last = st?.last?.[id];
  // 上次没做完的（进度存着）：显示看到哪了、什么时候自动接着做；按钮变成「接着整理」
  const pend = (st?.pending?.[id] ?? []).filter((j: any) => (scope === "memory") === (j.kind === "memory"));
  const pendText = pend.length ? (() => {
    const seen = pend.reduce((n: number, j: any) => n + j.reviewed, 0);
    const stuck = pend.some((j: any) => j.fails >= (st?.resume_max ?? 6));
    return `上次没做完（已看完 ${seen} ${scope === "memory" ? "条" : "块"}，进度存着）${stuck ? "，连着几次没做成，先停下了，点按钮接着做" : `，约 ${st?.resume_gap_min ?? 20} 分钟后自动接着做`}`;
  })() : "";
  const when = last ? new Date(last.at * 1000).toLocaleString("zh-CN", { hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
  return <>
    {run ? <span class="muted">整理中：{run.stage}（{secs(run.since)}，共 {secs(run.started)}）</span>
      : pendText ? <span class="muted" title={pend.map((j: any) => j.lastError).filter(Boolean).join("\n")}>{pendText}</span>
      : last && <span class="muted" title={last.why || last.summary || ""}>上次整理 {when}（{({ done: "改了", nochange: "没改", skipped: "没动", failed: "失败" } as any)[last.status] ?? last.status}）</span>}
    <Btn small kind="ghost" disabled={busy || !!run} onClick={confirmDo(scope === "memory"
      ? "现在整理一遍这个 agent 的记忆（USER.md 自动记录 + MEMORY.md + 主题页）？会先备份，删掉的放进 MEMORY.archive.md。记忆多的分段整理、要一阵子，这里会显示进度；中途断了进度会存着、自动接着做。"
      : "现在整理一遍守则文件（AGENTS / TOOLS / HEARTBEAT，共享的和这个 agent 自己的）？合并重复、删掉过时的；会先备份，删掉的放进 PERSONA.archive.md。文件长的分段整理，中途断了进度会存着、自动接着做。", async () => {
      try {
        const r = await api<any>(`/agents/${enc(id)}/memory-tidy`, { method: "POST", body: { scope, background: true } });
        if (r.running) toast("已经在整理了");
        setBusy(true); reload();
      } catch (e) { toastErr(e); }
    })}>{busy || run ? "整理中…" : pend.length ? "接着整理" : scope === "memory" ? "整理记忆" : "整理守则"}</Btn>
  </>;
}

function SoulFiles({ id }: { id: string }) {
  const [meta, reloadMeta] = useLoad(() => api("/meta"));
  const [list, reloadList] = useLoad(() => api<any[]>(`/agents/${enc(id)}/files`), [id]);
  const [file, setFile] = useState("SOUL.md");
  const [part, setPart] = useState<"shared" | "own">("shared");
  const files: string[] = meta?.soul_files ?? Object.keys(SOUL_DESC);
  const info = (list ?? []).find((x: any) => x.path === file);
  const isShared = !!info?.shared;
  const showShared = isShared && part === "shared";
  return (
    <>
    <Card>
      <Tabs value={file} onChange={setFile} tabs={files.map((f) => [f, f.replace(".md", "")] as [string, string])} />
      <p class="muted">{SOUL_DESC[file]}</p>
      {isShared && <div class="row">
        <Tabs value={part} onChange={setPart} tabs={[["shared", "共享（所有 agent）"], ["own", info.extra ? `只对这个 agent 的补充（${info.extra} 字）` : "只对这个 agent 的补充（无）"]]} />
        <span class="grow" />
        {part === "own" && info.extra > 0 && <Btn small kind="ghost" onClick={confirmDo(`把这个 agent 补充的内容挪进共享的 ${file}（所有 agent 都会看到），自己的清空？两边都会先备份。`, async () => {
          try { const r = await api<any>("/persona/promote", { method: "POST", body: { agent: id, path: file } }); toast(`挪进共享了 ${r.moved} 字`); reloadList(); setPart("shared"); } catch (e) { toastErr(e); }
        })}>挪进共享</Btn>}
      </div>}
      {isShared && part === "own" && <p class="muted">她看到的是共享那份 + 这里的补充（和共享重复的行会去掉）。没有要补充的就留空。</p>}
      <FileEditor key={`${id}|${file}|${showShared}`} id={id} path={file} src={showShared ? "/shared/file" : undefined}
        budget={meta?.budgets?.[file]} budgets={meta?.budgets} onBudget={reloadMeta} onSaved={reloadList}
        actions={(refresh: () => void) => <>
          <ResetBtns agent={id} path={file} shared={showShared} refresh={() => { refresh(); reloadList(); }} />
          {(file === "MEMORY.md" || file === "USER.md") && <TidyBtn id={id} scope="memory" refresh={() => { refresh(); reloadList(); }} />}
          {(file === "AGENTS.md" || file === "TOOLS.md" || file === "HEARTBEAT.md") && <TidyBtn id={id} scope="docs" refresh={() => { refresh(); reloadList(); }} />}
        </>} />
    </Card>
    {meta?.loadout && <Loadout id={id} lo={meta.loadout} reload={reloadMeta} />}
    </>
  );
}

/**
 * 各场景加载哪些人设文件（所有 agent 共用）。每格点一下轮换：全文 → 目录（只放各节标题，用到时她自己读那一节）→ 不加载。
 * 群聊 / 陌生人那行的私人文件点不动。长期记忆在对话里默认不加载：每轮按主人的话自动检索相关的几条
 */
function Loadout({ id, lo, reload }: { id: string; lo: any; reload: () => void }) {
  const [cur, setCur] = useState<Record<string, string[]>>(lo.current);
  const [files] = useLoad(() => api<any>(`/agents/${enc(id)}/files`), [id]);
  const size = (f: string) => f === "daily" ? null : (files?.files ?? files ?? []).find?.((x: any) => x.path === f)?.size;
  const dirty = JSON.stringify(cur) !== JSON.stringify(lo.current);
  const label = (f: string) => f === "daily" ? "每日笔记" : f.replace(".md", "");
  const mode = (sc: string, f: string) => cur[sc]?.includes(f) ? "full" : cur[sc]?.includes(`${f}:toc`) ? "toc" : "";
  const next = (sc: string, f: string) => {
    const m = mode(sc, f);
    const n = m === "full" ? (lo.toc?.includes(f) ? "toc" : "") : m === "toc" ? "" : "full";
    const rest = (cur[sc] ?? []).filter((x) => x !== f && x !== `${f}:toc`);
    setCur({ ...cur, [sc]: n ? [...rest, n === "toc" ? `${f}:toc` : f] : rest });
  };
  const MARK: Record<string, [string, string]> = { full: ["●", "全文"], toc: ["◐", "目录"], "": ["○", "不加载"] };
  return (
    <Card title="加载场景" actions={dirty && <Btn small kind="primary" onClick={async () => {
      try { await api("/config", { method: "PUT", body: { prompt_files: cur } }); toast("已保存，下一轮对话生效"); reload(); } catch (e) { toastErr(e); }
    }}>保存</Btn>}>
      <p class="muted">● 全文 ◐ 目录 ○ 不加载</p>
      <table class="matrix">
        <thead><tr><th />{lo.files.map((f: string) => <th>{label(f)}{size(f) ? <small class="muted"><br />{Math.round(size(f) / 1024 * 10) / 10}KB</small> : null}</th>)}</tr></thead>
        <tbody>{lo.scenes.map((sc: any) => (
          <tr><td title={sc.desc}>{sc.label}</td>
            {lo.files.map((f: string) => {
              const locked = sc.id === "guest" && lo.private.includes(f);
              const m = locked ? "" : mode(sc.id, f);
              return <td><button class="cell" disabled={locked} title={MARK[m][1]} onClick={() => next(sc.id, f)}>{MARK[m][0]}</button></td>;
            })}</tr>))}</tbody>
      </table>
    </Card>
  );
}

function AllowList({ all, value, onChange }: { all: { name: string; label?: string; description?: string }[]; value: string[]; onChange: (v: string[]) => void }) {
  const star = value.includes("*");
  return (
    <>
      <Toggle checked={star} onChange={(v) => onChange(v ? ["*"] : all.map((t) => t.name))} label="全部允许（含之后新增）" />
      {!star && <div class="checks">{all.map((t) => (
        <label title={t.description}><input type="checkbox" checked={value.includes(t.name)}
          onChange={(e) => onChange((e.target as HTMLInputElement).checked ? [...value, t.name] : value.filter((x) => x !== t.name))} />
          <code>{t.name}</code> {t.label}</label>))}</div>}
    </>
  );
}

function ToolsTab({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const [meta] = useLoad(() => api("/meta"));
  const [skills] = useLoad(() => api<any[]>(`/agents/${enc(a.id)}/skills`), [a.id]);
  const [tools, setTools] = useState<string[]>(a.tools);
  const [sk, setSk] = useState<string[]>(a.skills);
  return (
    <>
      <Card title="工具白名单"><AllowList all={meta?.tools ?? []} value={tools} onChange={setTools} /></Card>
      <Card title="技能白名单">
        <p class="muted">技能的管理见 <a onClick={() => go("skills")}>技能</a> 页。</p>
        {skills?.length ? <AllowList all={skills} value={sk} onChange={setSk} /> : <Empty>暂无技能</Empty>}
      </Card>
      <Btn kind="primary" onClick={() => save({ tools, skills: sk })}>保存</Btn>
      {meta?.tool_policy && <ToolScenes meta={meta} />}
    </>
  );
}

/**
 * 按场景的工具权限（所有 agent 共用，存 config.json 的 tool_policy）。群聊 / 陌生人：只有勾上的才给，
 * 碰家里设备、主人隐私、执行代码的勾不上；扩展 / MCP 里标了「陌生人也能用」的默认勾着。其它场景默认全给。
 */
function ToolScenes({ meta }: { meta: any }) {
  const [pol, setPol] = useState<{ guest: string[]; deny: Record<string, string[]> }>(meta.tool_policy);
  const [saved, setSaved] = useState(JSON.stringify(meta.tool_policy));
  const scenes: any[] = meta.loadout.scenes;
  const tools: any[] = meta.tools ?? [];
  const denied = (sc: string, n: string) => (pol.deny[sc] ?? []).includes(n);
  const on = (sc: string, t: any) => sc === "guest"
    ? !t.guest_locked && !denied(sc, t.name) && (t.plugin ? t.guest_source : pol.guest.includes(t.name))
    : !denied(sc, t.name);
  const toggle = (sc: string, t: any, v: boolean) => {
    const deny = { ...pol.deny, [sc]: (pol.deny[sc] ?? []).filter((x) => x !== t.name) };
    let guest = pol.guest;
    if (sc === "guest" && !t.plugin) { guest = guest.filter((x) => x !== t.name); if (v) guest = [...guest, t.name]; }
    else if (!v) deny[sc] = [...deny[sc], t.name];
    setPol({ guest, deny });
  };
  const dirty = JSON.stringify(pol) !== saved;
  return (
    <Card title="按场景（所有 agent 共用）" actions={dirty && <Btn small kind="primary" onClick={async () => {
      try { await api("/config", { method: "PUT", body: { tool_policy: pol } }); setSaved(JSON.stringify(pol)); toast("已保存，下一轮对话生效"); } catch (e) { toastErr(e); }
    }}>保存</Btn>}>
      <table class="matrix">
        <thead><tr><th />{scenes.map((sc) => <th title={sc.desc}>{sc.label}</th>)}</tr></thead>
        <tbody>{tools.map((t) => (
          <tr><td title={t.description}><code>{t.name}</code> <small class="muted">{t.label}</small></td>
            {scenes.map((sc) => {
              const locked = sc.id === "guest" && (t.guest_locked || (t.plugin && !t.guest_source));
              return <td><input type="checkbox" disabled={locked} checked={!locked && on(sc.id, t)} onChange={(e) => toggle(sc.id, t, (e.target as HTMLInputElement).checked)} /></td>;
            })}</tr>))}</tbody>
      </table>
    </Card>
  );
}

function HeartbeatTab({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const [h, set] = useState({ ...a.heartbeat });
  return (
    <Card>
      <p class="muted">定期按 HEARTBEAT.md 在 main 会话中检查，有内容时才投递。使用便宜模型。</p>
      <div class="form">
        <Field label="开关" wide><Toggle checked={h.enabled} onChange={(v) => set({ ...h, enabled: v })} label="启用" /></Field>
        <Field label="间隔（分钟）"><Input type="number" value={h.every_minutes} onInput={(v) => set({ ...h, every_minutes: v })} /></Field>
        <Field label="活跃时段" hint="如 08:00-23:00，留空为全天"><Input value={h.active_hours} onInput={(v) => set({ ...h, active_hours: v })} /></Field>
        <Field label="投递到"><DeliveryPicker value={h.delivery} onChange={(v) => set({ ...h, delivery: v })} /></Field>
      </div>
      <div class="row"><Btn kind="primary" onClick={() => save({ heartbeat: { ...h, every_minutes: Number(h.every_minutes) } })}>保存</Btn>
        <a href={`#/jobs/hb-${a.id}`}>查看运行记录 →</a></div>
    </Card>
  );
}

function A2ATab({ a, save }: { a: any; save: (p: any) => Promise<void> }) {
  const [all] = useLoad(() => api<any[]>("/agents"));
  const [allow, setAllow] = useState<string[]>(a.a2a.allow);
  const others = (all ?? []).filter((x) => x.id !== a.id);
  return (
    <Card>
      <p class="muted">{a.name} 可以主动联系哪些 agent（发消息、派子任务）。完整矩阵与通信记录在「Agent 通信」页。</p>
      <AllowList all={others.map((o) => ({ name: o.id, label: o.name }))} value={allow} onChange={setAllow} />
      <Btn kind="primary" onClick={() => save({ a2a: { allow } })}>保存</Btn>
    </Card>
  );
}
