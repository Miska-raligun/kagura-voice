// 假的 ACP agent：真的进程、真的按行 JSON-RPC。行为由提示词和环境变量定。单测和契约测试共用
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
const E = process.env, stateFile = E.FAKE_STATE || "";
let state = { sessions: {}, auth: false, log: [] };
try { state = JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch {}
const save = () => { if (stateFile) fs.writeFileSync(stateFile, JSON.stringify(state)); };
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\n");
const up = (sessionId, update) => send({ method: "session/update", params: { sessionId, update } });
const say = (s, t) => up(s, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: t } });
let n = 1000; const asks = new Map(); const cancels = new Map();
const ask = (method, params) => new Promise((ok) => { const id = n++; asks.set(id, ok); send({ id, method, params }); });
const MODES = { currentModeId: "auto", availableModes: [{ id: "auto", name: "Auto" }, { id: "default", name: "Always Ask" }] };
const live = new Set();
const opened = (id) => ({ sessionId: id, ...(E.FAKE_NOMODES ? {} : { modes: MODES }), configOptions: [{ id: "model", name: "Model", category: "model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }, { value: "b", name: "B" }] }] });
async function prompt(p) {
  const s = p.sessionId, S = state.sessions[s], text = p.prompt.filter((b) => b.type === "text").map((b) => b.text).join("");
  S.prompts.push(text); save();
  const tool = async (id, title, kind, extra, options) => {
    up(s, { sessionUpdate: "tool_call", toolCallId: id, title, kind, status: "pending", ...extra });
    const r = await ask("session/request_permission", { sessionId: s, toolCall: { toolCallId: id }, options: options ?? [{ optionId: "y", name: "Allow", kind: "allow_once" }, { optionId: "yy", name: "Always", kind: "allow_always" }, { optionId: "n", name: "Reject", kind: "reject_once" }] });
    if (r.outcome.outcome === "cancelled") return "cancelled";
    const ok = r.outcome.optionId !== "n";
    up(s, { sessionUpdate: "tool_call_update", toolCallId: id, status: ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: ok ? "ran" : "denied" } }] });
    return r.outcome.optionId;
  };
  // 「write 文件=内容」：先请求批准，批了就真写进会话的目录；「sh」：请求执行命令
  if (/overquota/.test(text)) throw { code: -32003, message: "Quota exceeded" };
  const writes = [...text.matchAll(/write (\S+)=(\S+)/g)];
  if (writes.length) {
    for (const [i, m] of writes.entries()) {
      const f = path.resolve(S.cwd, m[1]);
      const r = await tool(`w${i}`, `Write ${m[1]}`, "edit", { locations: [{ path: f }], content: [{ type: "diff", path: f, oldText: null, newText: m[2] }] });
      if (r !== "n" && r !== "cancelled") { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, m[2] + "\n"); }
    }
    if (/then-sh/.test(text)) await tool("sh", "Test", "execute", { rawInput: { command: "npm test" } });
    S.cost = (S.cost ?? 0) + 0.5; save();
    up(s, { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: S.cost, currency: "USD" } });
    say(s, /状态/.test(text) ? "写好了。\n状态：完成" : "写好了"); return "end_turn";
  }
  if (/crash/.test(text)) { say(s, "快崩了"); setTimeout(() => process.exit(3), 30); return new Promise(() => {}); }
  if (/slow|hang/.test(text)) { say(s, "干着呢"); return new Promise((ok) => cancels.set(s, () => { if (!/hang/.test(text)) ok("cancelled"); })); }
  if (/run/.test(text)) {
    up(s, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想想" } });
    say(s, "我来跑一下。");
    const r = await tool("t1", "Install deps", "execute", { rawInput: { command: "npm install left-pad" } });
    if (r === "cancelled") return "cancelled";
    say(s, `结果是 ${r}`); return "end_turn";
  }
  if (/edit/.test(text)) {
    const r = await tool("e1", "Edit a.txt", "edit", { locations: [{ path: "/p/a.txt" }], content: [{ type: "diff", path: "/p/a.txt", oldText: "one\ntwo\nthree", newText: "one\nTWO\nthree" }] });
    say(s, `改了 ${r}`); return "end_turn";
  }
  say(s, JSON.stringify({ mode: S.mode, model: S.model, n: S.prompts.length, cwd: S.cwd, key: E.MY_KEY ?? "", img: p.prompt.some((b) => b.type === "image") }));
  return "end_turn";
}
const H = {
  initialize: () => ({ protocolVersion: 1, agentInfo: { name: "fake", title: "Fake Agent", version: "9.9" }, authMethods: [{ id: "web", name: "Log in" }],
    agentCapabilities: { ...(E.FAKE_NOQUOTA ? {} : { quota: {} }), promptCapabilities: { image: !E.FAKE_NOIMG }, loadSession: E.FAKE_RESUME === "load", sessionCapabilities: E.FAKE_RESUME === "resume" ? { resume: {} } : {} } }),
  "quota/status": () => ({ pools: [{ poolId: "plan", label: "Plan usage", meters: [{ meterId: "five_hour", label: "5-hour limit", usedPercent: 42.4, resetsAt: "2030-01-01T00:00:00Z" }] }] }),
  authenticate: () => { state.auth = true; save(); return {}; },
  "session/new": (p) => {
    if (E.FAKE_AUTH && !state.auth) throw { code: -32000, message: "Authentication required" };
    const id = `s${Object.keys(state.sessions).length + 1}`; state.sessions[id] = { cwd: p.cwd, mode: "auto", model: "a", prompts: [] }; save(); live.add(id); return opened(id);
  },
  "session/resume": (p) => { if (!state.sessions[p.sessionId]) throw { code: -32002, message: "no session" }; state.sessions[p.sessionId].mode = "auto"; live.add(p.sessionId); return opened(p.sessionId); },
  "session/load": (p) => { const S = state.sessions[p.sessionId]; if (!S) throw { code: -32002, message: "no session" }; for (const t of S.prompts) say(p.sessionId, `（重放）${t}`); live.add(p.sessionId); return opened(p.sessionId); },
  "session/set_mode": (p) => { if (E.FAKE_MODE_FAIL) throw { code: -32603, message: "nope" }; state.sessions[p.sessionId].mode = p.modeId; save(); return {}; },
  "session/set_config_option": (p) => { state.sessions[p.sessionId].model = p.value; save(); return {}; },
  "session/prompt": async (p) => { if (!live.has(p.sessionId)) throw { code: -32002, message: "not loaded" }; return { stopReason: await prompt(p), usage: { totalTokens: 130, inputTokens: 100, outputTokens: 20, cachedReadTokens: 10 } }; },
};
if (E.FAKE_STDOUT_NOISE) process.stdout.write("starting up...\n");
readline.createInterface({ input: process.stdin }).on("line", async (l) => {
  const m = JSON.parse(l);
  if (!m.method) { asks.get(m.id)?.(m.result); asks.delete(m.id); return; }
  if (m.method === "session/cancel") { cancels.get(m.params.sessionId)?.(); return; }
  try { const h = H[m.method]; if (!h) throw { code: -32601, message: "no method" }; send({ id: m.id, result: await h(m.params) }); }
  catch (e) { send({ id: m.id, error: { code: e.code ?? -32603, message: e.message } }); }
}).on("close", () => process.exit(0));
