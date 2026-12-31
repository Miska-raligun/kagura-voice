import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { Router, Req } from "../src/http/router.ts";
import { registerEnvironment } from "../src/routes/environment.ts";

test("environment MCP: local, fresh, isolated and bounded", async ({ onTestFinished }) => {
  const r = new Router();
  const beat = registerEnvironment(r);
  const sample = { co2_ppm: 765, temperature_c: 19.65, humidity_pct: 50 };
  async function rpc(method: string, args = {}, ip = "127.0.0.1") {
    const raw = { method: "POST", url: "/mcp/environment", headers: { host: "localhost:5000" }, socket: { remoteAddress: ip } };
    const res = await r.dispatch(new Req(raw as any, Buffer.from(JSON.stringify({
      id: 1, jsonrpc: "2.0", method, params: { name: "get_environment", arguments: args },
    }))));
    return res.status === 200 ? JSON.parse(String(res.body)).result : res.status;
  }
  assert.equal(await rpc("tools/list", {}, "192.168.1.2"), 403);
  assert.equal((await rpc("initialize")).serverInfo.name, "kagura-environment");
  assert.equal((await rpc("tools/list")).tools[0].name, "get_environment");
  for (let i = 0; i < 65; i++) beat("cores3", sample);
  assert.equal((await rpc("tools/call", { history: 60 })).structuredContent.samples.length, 60);
  assert.equal((await rpc("tools/call")).structuredContent.samples[0].co2_ppm, 765);
  assert.ok((await rpc("tools/call", { device_id: "other" })).isError);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 151000);
  onTestFinished(() => { clock.mockRestore(); });
  assert.ok((await rpc("tools/call")).isError);
  beat("cores3", sample);
  beat("cores3", { ...sample, humidity_pct: 110 });
  assert.ok((await rpc("tools/call")).isError);
});
