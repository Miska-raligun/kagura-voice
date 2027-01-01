import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const presets = { auto: [80, 90], protect: [80, 90], desk: [60, 80] };
const filename = (dir: string, id: string) => path.join(dir, "charge-" + id.split("").map(c => c.charCodeAt(0).toString(16)).join("") + ".json");

export function policy(d: any) {
  if (!d || !["auto", "protect", "desk", "custom"].includes(d.mode)) return null;
  const [low, high] = d.mode === "custom" ? [d.low, d.high] : presets[d.mode as keyof typeof presets];
  if (!Number.isInteger(low) || !Number.isInteger(high) || low < 20 || high > 100 || high - low < 5) return null;
  return { mode: String(d.mode), low, high };
}

export function saveCharge(dir: string, id: string, input: unknown, once: boolean) {
  const p = policy(input);
  if (!p || !/^[a-zA-Z0-9_-]{1,32}$/.test(id) || (once && p.mode === "auto")) return null;
  const f = filename(dir, id);
  const result = { ...p, rev: randomUUID(), once, expires: once ? Date.now() + 180000 : 0 };
  fs.writeFileSync(f + ".tmp", JSON.stringify(result));
  fs.renameSync(f + ".tmp", f);
  return result;
}

export function readCharge(dir: string, id: string) {
  try {
    const d = JSON.parse(fs.readFileSync(filename(dir, id), "utf8"));
    const p = policy(d);
    if (p && typeof d.rev === "string") return { ...p, rev: d.rev, once: d.once === true && d.expires > Date.now() };
  } catch { /* No user policy: leave the device's local settings alone. */ }
  return null;
}

// Per-device, memory-only rolling history. Ignore arbitrary fields from network clients.
type Sample = { t: number; bat: number; mv: number };
const history = new Map<string, Sample[]>();
export function chargeSamples(id: string, data?: any) {
  if (data?.charge?.v === 1 && Number.isInteger(data.bat) && data.bat >= 0 && data.bat <= 100 &&
      Number.isInteger(data.charge.mv) && data.charge.mv > 0 && data.charge.mv < 6000) {
    if (!history.has(id) && history.size >= 128) history.delete(history.keys().next().value!);
    const rows = history.get(id) ?? [];
    const t = Date.now();
    if (!rows.length || t - rows[rows.length - 1].t >= 30000) {
      rows.push({ t, bat: data.bat, mv: data.charge.mv });
      if (rows.length > 60) rows.shift();
      history.set(id, rows);
    }
  }
  return history.get(id) ?? [];
}
