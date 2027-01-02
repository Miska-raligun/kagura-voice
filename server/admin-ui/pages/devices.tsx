import { WorldPage } from "./world.tsx";
import { Charge } from "./charge.tsx";
import {control,route,windowId} from "../portrait/follow.ts";
// 设备：绑定哪个 agent、在线状态与遥测、设备日志、崩溃报告、最近一条录音试听；监控页（拍照/直播/定时拍照）嵌入
import { useState } from "preact/hooks";
import qrcode from "qrcode-generator";
import { api, go, ago, download, enc, fmtTime } from "../api.ts";
import { DeviceFiles } from "./devicefiles.tsx";
import { ask, Badge, Btn, Card, Empty, Err, Field, Input, Select, Tabs, toast, useInterval, useLoad } from "../ui.tsx";

export function Devices({ arg }: { arg?: string } = {}) {
  const [devs, reload, err] = useLoad(() => api<any[]>("/devices"));
  const [roles] = useLoad(() => api<any[]>("/roles"));
  // #/devices/files 之类直接打开对应标签（上手清单里的「传图」）
  const [tab, setTab] = useState<"list" | "world" | "files" | "monitor" | "crash">(["world", "files", "monitor", "crash"].includes(arg ?? "") ? (arg as any) : "list");
  const [adding, setAdding] = useState(false);
  const [addingHw, setAddingHw] = useState(arg === "add");
  const [sel, setSel] = useState("");
  useInterval(reload, 10_000);
  const cur = sel || devs?.[0]?.id || "";
  return (
    <>
      <Tabs value={tab} onChange={setTab} tabs={[["list", "设备与日志"], ["world", "状态与主动行为"], ["files", "图片与代码"], ["monitor", "监控页（拍照 / 直播）"], ["crash", "崩溃报告"]]} />
      <Err msg={err} />
      {tab === "list" && <>
        <Card title="设备" actions={<>
          <Btn small kind="ghost" onClick={() => setAddingHw(!addingHw)}>{addingHw ? "收起" : "＋ 添加硬件设备"}</Btn>
          <Btn small onClick={() => setAdding(!adding)}>{adding ? "收起" : "＋ 添加手机"}</Btn>
        </>}>
          {addingHw && <AddHardware />}
          {adding && <AddPhone onDone={reload} />}
          {devs?.length ? <table class="hover"><thead><tr><th>设备</th><th>状态</th><th>电量</th><th>信号</th><th>看门狗</th><th title="扬声器音量">音量</th><th title="受信设备的对话可使用执行命令等功能">受信</th><th>当前角色</th></tr></thead>
            <tbody>{devs.map((d) => (
              <tr class={d.id === cur ? "on" : ""} onClick={() => setSel(d.id)}>
                <td>{d.kind === "phone" ? <>📱 {d.name} <small class="muted">{d.id}</small></> : d.id}</td>
                <td>{d.kind === "phone"
                  ? <><Badge s={d.online ? "online" : "stopped"} text={d.online ? "页面开着" : "未打开"} /> {d.secs_ago != null && <small class="muted">{ago(d.secs_ago)}</small>}</>
                  : <><Badge s={d.online ? "online" : "stopped"} text={d.online ? "在线" : "离线"} /> <small class="muted">{ago(d.secs_ago)}</small></>}</td>
                <td>{d.bat != null ? `${d.bat}%` : "—"}</td><td>{d.rssi ?? "—"}</td><td>{d.wdt ?? "—"}</td>
                <td onClick={(e) => e.stopPropagation()}>{d.kind === "phone" ? <span class="muted">跟手机走</span> : <Volume id={d.id} value={d.vol} online={d.online} onDone={reload} />}</td>
                <td onClick={(e) => e.stopPropagation()}>{d.kind === "phone" ? <>
                  <Badge s="ok" text="配对令牌" />{" "}
                  <Btn small kind="ghost" onClick={async () => { const n = window.prompt("名称", d.name); if (!n) return; try { await api(`/clients/${enc(d.id)}/rename`, { body: { name: n } }); reload(); } catch (e: any) { toast(e.message, "err"); } }}>改名</Btn>
                  <Btn small kind="danger" onClick={async () => { if (!await ask(`吊销「${d.name}」？\n这台手机会立刻断开，要用的话得重新扫码。`)) return; try { await api(`/clients/${enc(d.id)}`, { method: "DELETE" }); reload(); } catch (e: any) { toast(e.message, "err"); } }}>吊销</Btn>
                </> : d.trust_mode === "all" ? <span class="muted">全部受信</span> : <>
                  <Badge s={d.trusted ? "ok" : "deferred"} text={d.trusted ? "受信" : "待批准"} /> <small class="muted">{d.ip}</small>{" "}
                  <Btn small kind={d.trusted ? "ghost" : "primary"} onClick={async () => {
                    if (!d.trusted && !await ask(`批准 ${d.id}（${d.ip}）？\n受信设备的对话可执行命令。`)) return;
                    try { await api(`/devices/${enc(d.id)}/trust`, { body: { trusted: !d.trusted } }); reload(); } catch (e: any) { toast(e.message, "err"); }
                  }}>{d.trusted ? "取消" : "批准"}</Btn></>}</td>
                <td onClick={(e) => e.stopPropagation()}>{(roles ?? []).length > 1 ? <Select value={d.role} onChange={async (v) => {
                  try { await api(`/devices/${enc(d.id)}`, { method: "PUT", body: { role: v } }); toast("已切换"); reload(); } catch (e: any) { toast(e.message, "err"); }
                }} options={(roles ?? []).map((r) => [r.id, `${r.name}（${r.agent}）`] as [string, string])} />
                  : <span>{(roles ?? [])[0]?.name ?? d.agent}</span>}</td>
              </tr>))}</tbody></table> : <Empty>暂无设备</Empty>}
          <p class="muted">首台设备自动受信，之后的新设备需批准才能使用执行命令等功能。手机靠扫码配对的令牌受信，丢了就吊销。</p>
        </Card>
        {(devs ?? []).filter((d) => d.held?.length).map((d) => (
          <Card title={`留言 · ${d.id}`} actions={<Btn small kind="ghost" onClick={async () => { try { await api(`/devices/${enc(d.id)}/held`, { method: "DELETE" }); reload(); } catch (e: any) { toast(e.message, "err"); } }}>清空</Btn>}>
            <p class="muted">切换到对应角色后播放。</p>
            <table><tbody>{d.held.map((h: any) => <tr><td>{h.agent}</td><td class="muted">{fmtTime(h.at)}</td><td>{h.text.slice(0, 80)}</td></tr>)}</tbody></table>
          </Card>))}
        {devs?.filter(d => d.id === cur && d.kind === "board").map(d => <Charge key={d.id + ":" + (d.charge?.desired?.rev ?? d.charge?.policy?.rev ?? "-")} d={d} reload={reload} />)}
        {devs?.find(d=>d.id===cur)?.kind==="board"&&<VisualFollow key={cur} d={devs.find(d=>d.id===cur)} roles={roles??[]}/>}
        {cur && <DeviceLogs id={cur} />}
      </>}
      {tab === "world" && <WorldPage />}
      {tab === "files" && <DeviceFiles />}
      {tab === "monitor" && <iframe class="monitor" src="/monitor" />}
      {tab === "crash" && <Crashes />}
    </>
  );
}

/** 音量滑块：松手才下发，下发后设备用当前角色的声音说一句「现在的音量是…」 */
function Volume({ id, value, online, onDone }: { id: string; value: number | null; online: boolean; onDone: () => void }) {
  const [v, setV] = useState<number | null>(null);
  const shown = v ?? value;
  if (shown == null) return <span class="muted" title="设备代码更新后才会上报音量">—</span>;
  const send = async (level: number) => {
    try { await api(`/devices/${enc(id)}/volume`, { body: { level, test: true } }); toast(`音量 ${level}%`); onDone(); }
    catch (e: any) { toast(e.message, "err"); }
    finally { setV(null); }
  };
  return (
    <span class="vol">
      <input type="range" min={10} max={100} step={5} value={shown} disabled={!online} title={online ? "" : "设备离线"}
        onInput={(e) => setV(Number((e.target as HTMLInputElement).value))}
        onChange={(e) => send(Number((e.target as HTMLInputElement).value))} />
      <small class="mono">{shown}%</small>
    </span>
  );
}

function DeviceLogs({ id }: { id: string }) {
  const [d, reload] = useLoad(() => api(`/devices/${enc(id)}/logs?n=200`), [id]);
  const [audio, setAudio] = useState("");
  return (
    <Card title={`${id} 的日志`} actions={<>
      <Btn small onClick={async () => { try { setAudio(URL.createObjectURL(await api<Blob>(`/devices/${enc(id)}/audio`))); } catch (e: any) { toast(e.message, "err"); } }}>听最近一条录音</Btn>
      <Btn small onClick={reload}>刷新</Btn></>}>
      {audio && <audio controls autoPlay src={audio} />}
      <p class="muted">录音不清晰为设备端问题，清晰但识别错误为 ASR 问题。</p>
      {d?.heartbeat && <details><summary>最近一次心跳</summary><pre>{JSON.stringify(d.heartbeat, null, 2)}</pre></details>}
      <pre class="log">{(d?.lines ?? []).join("\n") || "（没有日志）"}</pre>
    </Card>
  );
}

function Crashes() {
  const [list] = useLoad(() => api<any[]>("/crash-reports"));
  const [cur, setCur] = useState<{ name: string; content: string } | null>(null);
  return (
    <Card title="崩溃报告">
      {list?.length ? <ul class="links">{list.map((c) => (
        <li><a onClick={async () => setCur({ name: c.name, content: (await api(`/crash-reports/${enc(c.name)}`)).content })}>{c.name}</a> <small class="muted">{c.size} 字节</small></li>))}</ul>
        : <Empty>无崩溃报告</Empty>}
      {cur && <><h4>{cur.name}（死因在末尾）</h4><pre class="log">{cur.content}</pre></>}
    </Card>
  );
}

/**
 * 添加硬件设备（CoreS3）：下载一个填好 WiFi 和本机地址的 main.py，只传这一个文件，设备开机自己从这台服务端把代码和图装上
 * （2026-12，主人「第一次接入设备，岂不是还要一个文件一个文件传过去？」）
 */
function AddHardware() {
  const [ssid, setSsid] = useState("");
  const [pwd, setPwd] = useState("");
  const get = async () => {
    try {
      const b = await api<Blob>("/device-bootstrap", { body: { ssid, password: pwd } });
      download("main.py", await b.text());
      toast("已下载 main.py");
    } catch (e: any) { toast(e.message, "err"); }
  };
  return (
    <div class="card" style="margin-bottom:12px">
      <p class="muted">第一次接入一台 CoreS3：只往设备上传<b>一个 main.py</b>，开机后它自己连上这台电脑，把代码和图装好，不用一个个传文件。</p>
      <ol class="muted">
        <li>用 M5Burner 给 CoreS3 烧 UIFlow2 固件（烧录时填了 WiFi 的，下面可以不填）。</li>
        <li>下面填好 WiFi，点「下载 main.py」。</li>
        <li>浏览器打开 uiflow2.m5stack.com 连上设备，在文件管理里把它上传成 <code>/flash/main.py</code>。</li>
        <li>重启设备：屏幕上会依次显示连 WiFi、找服务端、下载第几个文件，装完自动重启，出现在下面的列表里。</li>
      </ol>
      <div class="form">
        <Field label="WiFi 名"><Input value={ssid} placeholder="不填 = 用 M5Burner 里配的" onInput={setSsid} /></Field>
        <Field label="WiFi 密码"><Input type="password" value={pwd} placeholder="没有密码就留空" onInput={setPwd} /></Field>
      </div>
      <div class="row"><Btn kind="primary" onClick={get}>下载 main.py</Btn></div>
      <p class="muted">设备要和这台电脑连在同一个局域网（2.4GHz WiFi），电脑防火墙要放行（安装包已自动加规则）。文件里带着 WiFi 密码，别发给别人。
        装好之后代码升级在「图片与代码」里点「更新设备代码」，不用再传文件。</p>
    </div>
  );
}

/** 添加手机 / 平板：生成配对二维码（手机打开 /app 就是一台新设备，也能远程看 CoreS3） */
function AddPhone({ onDone }: { onDone: () => void }) {
  const [d] = useLoad(() => api<any>("/clients"));
  const saved = (() => { try { return localStorage.getItem("kagura_phone_base") || ""; } catch { return ""; } })();
  const [base, setBase] = useState(saved);
  const [name, setName] = useState("");
  const [made, setMade] = useState<{ link: string; name: string; svg: string } | null>(null);
  const guess = d?.lan?.[0] ? `http://${d.lan[0]}:${d.port}` : "";
  const b = (base || guess).trim().replace(/\/+$/, "");
  const https = /^https:/.test(b);
  const add = async () => {
    if (!b) return toast("先填手机能访问到的地址", "err");
    try {
      const r = await api<any>("/clients", { body: { name: name || "我的手机", base: b } });
      try { localStorage.setItem("kagura_phone_base", base); } catch { /* 无痕模式 */ }
      const qr = qrcode(0, "M");
      qr.addData(r.link);
      qr.make();
      setMade({ link: r.link, name: r.client.name, svg: qr.createSvgTag({ cellSize: 5, margin: 3, scalable: true }) });
      setName("");
      onDone();
    } catch (e: any) { toast(e.message, "err"); }
  };
  return (
    <div class="card" style="margin-bottom:12px">
      <p class="muted">手机扫码打开即可对话，记忆和角色与其它设备共用。</p>
      <div class="form">
        <Field label="手机能访问到的地址" wide hint={https ? "HTTPS 地址：按住说话也能用。" : <>局域网 http 地址：打字、听她说话、收推送、拍照、看家都能用，只有「按住说话」不行（浏览器只在 <b>HTTPS</b> 下让网页录音），且只能在家里 WiFi 下用。想按住说话、出门在外也能连：装 Tailscale 用它给的 https 地址，见 README「手机客户端」。</>}>
          <Input value={base} placeholder={guess || "https://你的电脑.tail1234.ts.net"} onInput={setBase} />
        </Field>
        <Field label="名称"><Input value={name} placeholder="我的手机" onInput={setName} /></Field>
      </div>
      <div class="row"><Btn kind="primary" onClick={add}>生成配对二维码</Btn></div>
      {made && <div style="margin-top:12px; display:flex; gap:16px; align-items:center; flex-wrap:wrap">
        <div style="width:200px; height:200px; background:#fff; border-radius:8px; padding:6px" dangerouslySetInnerHTML={{ __html: made.svg }} />
        <div style="flex:1; min-width:220px">
          <p><b>{made.name}</b>：用手机相机扫码打开（iPhone 在 Safari 里点「分享 → 添加到主屏幕」就像 App 一样用）。</p>
          <p class="muted">二维码里带着这台手机的令牌，只显示这一次，别发给别人。</p>
          <div class="row"><Btn small onClick={() => { navigator.clipboard?.writeText(made.link); toast("已复制配对链接"); }}>复制链接</Btn><Btn small kind="ghost" onClick={() => setMade(null)}>收起</Btn></div>
        </div>
      </div>}
    </div>
  );
}

function VisualFollow({ d, roles }: { d: any; roles: any[] }) {
  const [s, reload, error] = useLoad(() => api(route(d.id)), [d.id]);
  const [targets, refresh, targetError] = useLoad(() => api<any[]>("/appearance/targets"));
  const [selected, pick] = useState(() => {
    try { return sessionStorage.getItem("kg-agent") || d.agent; } catch { return d.agent; }
  });
  const [choice, map] = useState("");
  const current = targets?.find(a => a.id === selected) ?? targets?.find(a => a.id === d.agent) ?? targets?.[0];
  const agent = current?.id;
  // "" is a valid role ID. Encode only the selector, never the wire value.
  const matches = roles.filter(r => r.agent === agent);
  const selectedRole = matches.length === 1 ? matches[0] : matches.find(r => "role:" + r.id === choice);
  const role = selectedRole?.id;
  useInterval(reload, 3500);
  const set = async (mode: string, preset?: "kagura" | "rin") => {
    if (mode === "full" && (!selectedRole || !await ask(
      "资源就绪后，" + d.id + " 的对话将由 " + selectedRole.name + "（" + agent + "）处理，并切换到 " + current.skin + "。确认绑定？"
    ))) return;
    await api(route(d.id), { body: { owner: windowId(), mode, agent, preset, role, confirmed: mode === "full" } });
    control(d.id, mode !== "off");
    await reload();
  };
  if (!s) return <Err msg={error}/>;
  const labels: Record<string, string> = {idle:"待机",blink:"眨眼",listen:"倾听",think:"思考",speak:"闭口",half:"半开",open:"张口",petted:"抚摸",held:"长按",poked:"轻戳",shake:"摇晃"};
  const status: Record<string, string> = {queued:"等待设备",downloading:"正在下载",verified:"校验通过，等待激活",failed:"同步失败",active:"已同步",off:"已关闭"};
  const preview = s.preset === "rin" ? "动态凛" : "动态神乐";
  return <Card title={"外观跟随 · " + d.id}>
    <p>当前对话 {d.agent} / {d.role || "默认角色"} · 外观 {s.state === "active" && s.preset ? preview : s.current || "原图"} ·
      {s.paused ? "已暂停，设备手动换角" : s.mode === "off" ? "已关闭" : s.mode === "full" ? "外观与对话" : "仅外观"}</p>
    {!s.capable ? <p>未报告动画能力，请先在「图片与代码」检查设备版本。</p> : <>
      <p>{s.expires > Date.now() ? (s.owner === windowId() ? "本窗口控制" : "其他窗口控制") + " · 五分钟租约" : "无活动控制窗口"}　
        {s.preset ? preview : s.agent} {s.revision ? "v" + s.revision : ""} · {status[s.state] ?? s.state} {s.bytes}/{s.total} B　{s.error}</p>
      {s.manifestHash && <p>目标包 · {s.frameCount ? <>JPEG · {s.frameCount} 张不同画面 · {s.actions.map((k: string) => labels[k] ?? k).join("、")}</> : "清单不可读，请重新选择外观"}</p>}
      <Err msg={targetError || error}/>
      <div class="actions">
        <Select value={agent ?? ""} onChange={v => { pick(v); map(""); }}
          options={(targets ?? []).map(a => [a.id, a.name + " · " + a.skin + (a.ready ? " · 可同步" : " · 无设备包")])}/>
        <Btn disabled={!current?.ready} onClick={() => set("visual")}>只跟随外观</Btn>
        <Select value={selectedRole ? "role:" + role : ""} onChange={map}
          options={[["",matches.length ? "选择对话角色" : "没有匹配角色"], ...matches.map(r=>["role:" + r.id,r.name + " · " + (r.id || "默认角色")] as [string,string])]}/>
        <Btn disabled={!selectedRole || !current?.ready} onClick={() => set("full")}>绑定并完整跟随</Btn>
      </div>
      {current && !matches.length && <p>没有指向 {current.name} 的设备对话角色。可只跟随外观，或选择已有设备角色的原生智能体。</p>}
      {matches.length > 1 && !selectedRole && <p>有多个匹配角色，请先选择一个对话角色。</p>}
      {current && !current.ready && <p>{current.name} 尚无设备包。在工坊选择动态预设，或为自定义立绘烘焙设备预览，再点「应用外观」。
        <Btn small onClick={() => go("agents", agent)}>打开角色工坊</Btn><Btn small onClick={refresh}>刷新</Btn></p>}
      <div class="actions">
        <Btn disabled={!agent} onClick={() => set("visual", "kagura")}>试用动态神乐</Btn>
        <Btn disabled={!agent} onClick={() => set("visual", "rin")}>试用动态凛</Btn>
      </div>
      <small>试用会开启本机的仅外观跟随，保留桌面外观和设备对话角色。下一次主动切换智能体或应用外观时跟随新选择。</small>
      <p class="muted">显示已同步后，在设备屏幕中间短按说话，观察倾听、思考和播放。待机时缓慢滑动屏幕可测试抚摸。</p>
    </>}
    <Btn disabled={s.mode === "off"} onClick={() => set("off")}>解除并恢复原图</Btn>
  </Card>;
}
