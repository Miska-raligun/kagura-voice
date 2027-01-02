import { empty, json, type Router } from "../http/router.ts";

const path = "/mcp/environment";
const local = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const tool = {
  name: "get_environment",
  description: "读取 CoreS3 最近心跳中的 CO2(ppm)、温度(°C)、相对湿度(%)。约每分钟更新，history 可取最近多次上报。",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      device_id: { type: "string", default: "cores3", pattern: "^[a-zA-Z0-9_-]{1,32}$" },
      history: { type: "integer", minimum: 1, maximum: 60, default: 1 },
    },
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};
type Sample = { received_at: number; co2_ppm: number; temperature_c: number; humidity_pct: number };

// Stateless Streamable HTTP. Keep sensor data out of the public /device-status response.
export function registerEnvironment(r: Router) {
  const readings = new Map<string, Sample[]>();
  r.post(path, (req) => {
    if (!local.has(req.remoteAddr) || req.hasHeader("origin") ||
        !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(req.header("host"))) return empty(403);
    const msg = req.json();
    const id = msg?.id ?? null;
    const error = (code: number, message: string) => json({ jsonrpc: "2.0", id, error: { code, message } });
    const result = (result: unknown) => json({ jsonrpc: "2.0", id, result });
    if (msg?.jsonrpc !== "2.0" || typeof msg.method !== "string") return error(-32600, "Invalid Request");
    if (msg.id === undefined) return empty(202);
    const p = msg.params;
    switch (msg.method) {
      case "initialize":
        return result({
          protocolVersion: versions.includes(p?.protocolVersion) ? p.protocolVersion : versions[0],
          capabilities: { tools: {} }, serverInfo: { name: "kagura-environment", version: "1.0.0" },
        });
      case "ping": return result({});
      case "tools/list": return result({ tools: [tool] });
      case "tools/call": break;
      default: return error(-32601, "Method not found");
    }
    if (p?.name !== tool.name) return error(-32602, "Unknown tool");
    const args = p.arguments === undefined ? {} : p.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).some(k => k !== "device_id" && k !== "history")) return error(-32602, "Invalid arguments");
    const { device_id = "cores3", history = 1 } = args;
    if (typeof device_id !== "string" || !/^[a-zA-Z0-9_-]{1,32}$/.test(device_id) ||
        !Number.isInteger(history) || history < 1 || history > 60) return error(-32602, "Invalid arguments");
    const rows = readings.get(device_id);
    const latest = rows?.at(-1);
    const age = latest ? Math.floor((Date.now() - latest.received_at) / 1000) : null;
    if (!rows || age === null || age < 0 || age > 150) {
      return result({ isError: true, content: [{ type: "text", text: age === null
        ? "暂无有效读数，请检查设备 ID、Port A 和设备心跳。" : "环境读数已过期，请检查设备连接。" }] });
    }
    const data = { device_id, report_age_s: age, samples: rows.slice(-history) };
    return result({ content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data });
  });

  return (dev: string, raw: any) => {
    const { co2_ppm, temperature_c, humidity_pct } = raw ?? {};
    if (!Number.isInteger(co2_ppm) || co2_ppm < 1 || co2_ppm > 40000 ||
        !Number.isFinite(temperature_c) || temperature_c < -45 || temperature_c > 130 ||
        !Number.isFinite(humidity_pct) || humidity_pct < 0 || humidity_pct > 100) {
      readings.delete(dev);
      return;
    }
    const rows = readings.get(dev) ?? [];
    rows.push({ received_at: Date.now(), co2_ppm, temperature_c, humidity_pct });
    if (rows.length > 60) rows.shift();
    if (readings.size >= 64 && !readings.has(dev)) readings.delete(readings.keys().next().value!);
    readings.set(dev, rows);
    return rows.at(-1);
  };
}
