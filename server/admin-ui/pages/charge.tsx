import { useState } from "preact/hooks";
import { api, enc, fmtTime } from "../api.ts";
import { Btn, Card, Field, Input, Select, toast } from "../ui.tsx";

type Point = { t: number; mv: number; bat: number };
function Trend({ rows, field }: { rows: Point[]; field: "mv" | "bat" }) {
  const values = rows.map(r => r[field]);
  const min = Math.min(...values), max = Math.max(...values);
  const unit = field === "mv" ? " mV" : "%";
  const points = rows.map(r => {
    const x = 300 * (r.t - rows[0].t) / Math.max(1, rows[rows.length - 1].t - rows[0].t);
    return x + "," + (max === min ? 22 : 40 - (r[field] - min) * 36 / (max - min));
  });
  return <div style={{ flex: "1 1 210px" }}>
    <small>{field === "mv" ? "电池电压" : "电量"}　{min === max ? min : min + " – " + max}{unit}</small>
    <svg viewBox="0 0 300 44" width="100%" height="54" preserveAspectRatio="none" aria-label="最近心跳趋势">
      <polyline fill="none" stroke={field === "mv" ? "#348b84" : "#c65c80"} stroke-width="2" points={points.join(" ")} />
    </svg>
  </div>;
}

export function Charge({ d, reload }: { d: any; reload: () => void }) {
  const c = d.charge;
  const p = c?.desired ?? c?.policy;
  const [mode, setMode] = useState<string>(String(p?.mode ?? "auto"));
  const [low, setLow] = useState(String(p?.low ?? 80));
  const [high, setHigh] = useState(String(p?.high ?? 90));
  if (!c) return <Card title="充电保护"><p class="muted">在「图片与代码」中更新 CoreS3 设备代码，等待首次心跳后查看支持情况。</p></Card>;
  const pending = c.desired && c.desired.rev !== c.policy?.rev;
  const usb = typeof c.usb === "number" && c.usb >= 3900;
  const rows: Point[] = c.history;
  const save = async (once: boolean) => {
    await api("/devices/" + enc(d.id) + "/charge", { body: { mode, low: Number(low), high: Number(high), once } });
    toast("策略已保存，等待设备心跳确认");
    reload();
  };
  const error = c.err === "save" ? "设备保存失败" : c.err === "read" ? "电源读数异常" : c.err ? "充电控制调用失败" : "";
  return <Card title={"充电保护 · " + d.id}>
    <p>{!d.online && "离线 · 最后记录　"}{typeof c.usb !== "number" ? "供电未知" : usb ? "USB " + (c.usb / 1000).toFixed(2) + " V" : "未接 USB"}
      {"　"}{d.bat ?? "—"}%　{typeof c.mv === "number" ? c.mv + " mV" : "—"}　
      {c.charging == null ? "状态未知" : c.charging ? "正在充电" : "未充电"}　
      {c.once ? "本次允许充满" : c.allowed === false ? "已请求暂停" : c.allowed === true ? "已请求允许" : "芯片自动管理"}</p>
    {c.supported === true ? <>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "end", gap: 12 }}>
        <Field label="充电策略"><Select<string> value={mode} onChange={v => setMode(v)} options={[
          ["auto", "正常 · 芯片自动管理"], ["protect", "电池保护 · 80% – 90%"],
          ["desk", "桌面常驻 · 60% – 80%"], ["custom", "自定义阈值"]
        ]} /></Field>
        {mode === "custom" && <>
          <Field label="开始充电 (%)"><Input type="number" value={low} onInput={setLow} /></Field>
          <Field label="暂停充电 (%)"><Input type="number" value={high} onInput={setHigh} /></Field>
        </>}
        <Btn onClick={() => save(false)}>{c.once ? "保存并结束临时充满" : "保存策略"}</Btn>
        {mode !== "auto" && <Btn kind="ghost" disabled={!d.online || !usb || !(d.bat < 100) || c.once || pending} onClick={() => save(true)}>保存并临时充满</Btn>}
      </div>
      <p class="muted">{error || (pending ? "已保存，等待设备确认" : c.policy?.rev ? "设备已收到策略" : "尚未设置")} · 心跳约每分钟一次。{mode !== "auto" && "低于或达到下限时允许充电，达到上限时暂停。阈值范围 20%–100%，至少相差 5%。临时充满在充满、拔线或重启后结束。"}</p>
    </> : <p class="muted">当前 UIFlow 未提供充电控制接口，保留芯片默认策略。</p>}
    {rows.length > 1 && <details><summary>最近 {rows.length} 次采样 · {fmtTime(rows[0].t / 1000)} 至 {fmtTime(rows[rows.length - 1].t / 1000)}</summary>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 20 }}><Trend rows={rows} field="bat" /><Trend rows={rows} field="mv" /></div>
    </details>}
  </Card>;
}
