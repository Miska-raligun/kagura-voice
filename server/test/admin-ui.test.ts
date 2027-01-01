import { describe, it, expect, vi, afterEach } from "vitest";
import { El } from "./webdom.ts";

// 管理界面（Preact）在最小 DOM 上跑；用变量当路径，免得按服务端的配置去检查 .tsx
const doc: any = new El("document");
Object.assign(globalThis, { document: doc, window: new EventTarget(), location: { hash: "" } });
const load = (p: string): Promise<any> => import(p);
const { h, render } = await load("preact");
const { useState, useEffect } = await load("preact/hooks");
const ui = await load("../admin-ui/ui.tsx");
const roots: El[] = [];
const mount = (Comp: any, props: any = {}) => { const root = new El(); roots.push(root); render(h(Comp, props), root); return root; };
afterEach(() => { for (const r of roots.splice(0)) render(null, r); vi.unstubAllGlobals(); });
const until = (f: () => unknown) => expect.poll(f, { timeout: 3000 });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

it("useLoad：先发的请求后回来，不盖掉新条件的结果", async () => {
  const done: Record<string, (v: string) => void> = {};
  const C = ({ q }: any) => { const [d] = ui.useLoad(() => new Promise((r) => { done[q] = r; }), [q]); return h("b", null, d ?? "…"); };
  const root = mount(C, { q: "90天" }); await until(() => !!done["90天"]).toBe(true);
  render(h(C, { q: "7天" }), root); await until(() => !!done["7天"]).toBe(true);
  done["7天"]("七天的"); await until(() => root.textContent).toBe("七天的");
  done["90天"]("九十天的"); await sleep(50);
  expect(root.textContent).toBe("七天的");
});

it("useInterval：组件一直在重新渲染（动画）也按时触发，用的是最新的回调", async () => {
  const seen: number[] = [];
  const C = () => { const [n, set] = useState(0); useEffect(() => { const t = setTimeout(() => set(n + 1), 10); return () => clearTimeout(t); }, [n]); ui.useInterval(() => { seen.push(n); }, 60); return h("b", null, n); };
  mount(C);
  await until(() => seen.length).toBeGreaterThan(2);
  expect(seen[2]).toBeGreaterThan(seen[0]);
});

/** 按「方法 路径」应答的假接口；没写的回空对象 */
function serve(routes: Record<string, (body: any, url: string) => any>) {
  const calls: { path: string; method: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (u: string, o: any = {}) => {
    const url = u.replace("/api/admin", ""), path = url.split("?")[0], method = o.method ?? "GET", body = o.body ? JSON.parse(o.body) : undefined;
    calls.push({ path, method, body });
    const r = await (routes[`${method} ${path}`] ?? (() => ({})))(body, url);
    return r instanceof Response ? r : new Response(JSON.stringify(r), { headers: { "content-type": "application/json" } });
  });
  return calls;
}
const fail = (error: string, status = 500) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json" } });
const all = (root: El, tag: string, text = "") => root.all().filter((e) => e.localName === tag && e.textContent.includes(text));
const type = (el: El, v: string) => { el.value = v; el.fire("input"); };
/** 一直开着的 NDJSON 流：先给这几行 */
const ndjson = (...rows: any[]) => new Response(new ReadableStream({ start(c) { for (const r of rows) c.enqueue(new TextEncoder().encode(JSON.stringify(r) + "\n")); } }));
const { Sessions } = await load("../admin-ui/pages/sessions.tsx");
Object.assign(globalThis, { requestAnimationFrame: (f: any) => setTimeout(f, 5), cancelAnimationFrame: clearTimeout });
const chatRoutes = (key: string) => ({ "GET /agents": () => [{ id: "main", name: "M" }], "GET /agents/main/sessions": () => [], [`GET /agents/main/sessions/${encodeURIComponent(key)}`]: () => ({ messages: [], events: [] }) });

it("网页聊天：服务端没收下（请求体过大 / 断网），写的字回到输入框", async () => {
  const live = `GET /agents/main/sessions/${encodeURIComponent("main:webchat:h2")}/live`;
  serve({ ...chatRoutes("main:webchat:h2"), [live]: () => ndjson({ type: "idle" }), "POST /chat": () => fail("请求体过大", 413) });
  const root = mount(Sessions, { arg: "main|main:webchat:h2" });
  await until(() => all(root, "textarea").length).toBe(1);
  type(all(root, "textarea")[0], "写了半天的一段话"); await until(() => all(root, "button", "发送")[0]?.disabled).toBe(false);
  all(root, "button", "发送")[0].click();
  await sleep(50);
  await until(() => all(root, "textarea")[0].value).toBe("写了半天的一段话");
});

it("编辑文件时外面要求重新加载（整理记忆做完了）：有没保存的字就不冲掉，提示文件变了；没动过的照常刷新", async () => {
  let content = "旧的", refresh!: () => void;
  serve({ "GET /agents/main/file": () => ({ content, version: content }) });
  const { FileEditor } = await load("../admin-ui/pages/agents.tsx");
  const root = mount(FileEditor, { id: "main", path: "MEMORY.md", actions: (r: any) => { refresh = r; return null; } });
  const box = () => all(root, "textarea")[0]?.value;
  await until(box).toBe("旧的");
  content = "整理过的"; refresh(); await until(box).toBe("整理过的");
  type(all(root, "textarea")[0], "主人正在写的"); await until(() => root.textContent).toContain("未保存");
  refresh(); await sleep(50);
  expect(box()).toBe("主人正在写的");
  expect(root.textContent).not.toContain("被改过");                 // 内容没变就不吓人
  content = "又整理过"; refresh(); await until(() => root.textContent).toContain("被改过");
  expect(box()).toBe("主人正在写的");
});

it("编辑文件：接口出错时显示原因", async () => {
  serve({ "GET /agents/main/file": () => fail("磁盘坏了") });
  const { FileEditor } = await load("../admin-ui/pages/agents.tsx");
  const root = mount(FileEditor, { id: "main", path: "SOUL.md" });
  await until(() => root.textContent).toContain("磁盘坏了");
});

it("设置：「大脑」从 OpenClaw 改回自动，保存时把空值也发过去", async () => {
  const { Settings } = await load("../admin-ui/pages/settings.tsx");
  const calls = serve({ "GET /config": () => ({ config: { brain: "openclaw", models: { providers: [], default: "", cheap: "" } } }), "GET /setup": () => ({ left: 0, steps: { model: {} } }), "PUT /config": () => ({ restart_needed: [] }) });
  const root = mount(Settings, { arg: "models" });
  await until(() => all(root, "button", "保存").length).toBeGreaterThan(0);
  const sel = all(root, "select").find((s) => s.textContent.includes("OpenClaw CLI"))!;
  sel.value = ""; sel.fire("change"); await sleep(20);
  all(root, "button", "保存").at(-1)!.click();
  await until(() => calls.find((c) => c.method === "PUT")?.body.brain).toBe("");
});

it("设置 → 语音：没填完的服务商面板开着，把空着的模型名填上也不收起来", async () => {
  const { Settings } = await load("../admin-ui/pages/settings.tsx");
  const provider = { id: "vs", kind: "openai", name: "VS", base_url: "http://x/v1", model: "", api_key: "" };
  serve({ "GET /config": () => ({ config: { speech: { asr: "vs", tts: "vs", providers: [provider] }, models: { providers: [] } } }), "GET /setup": () => ({ left: 0, steps: { model: {} } }) });
  const root = mount(Settings, { arg: "voice" });
  const panel = () => all(root, "details", "VS")[0];
  await until(() => panel()?.open).toBe(true);
  const field = panel().all().find((e) => e.localName === "label" && /^合成模型/.test(e.textContent))!;
  type(field.all().find((e) => e.localName === "input")!, "t"); await sleep(50);
  expect(field.all().find((e) => e.localName === "input")!.value).toBe("t");
  expect(panel().open).toBe(true);
});

describe("勾选框：服务端没存成", () => {
  const run = async (page: string, name: string, routes: any, find: (r: El) => El | undefined, props: any = { arg: "" }) => {
    const mod = await load(`../admin-ui/pages/${page}.tsx`), toasts = mount(ui.Toasts), calls = serve(routes), root = mount(mod[name], props);
    await until(() => !!find(root)).toBe(true);
    const box = find(root)!, before = calls.length;
    box.checked = !box.checked; box.fire("change");
    await until(() => toasts.textContent).toContain("存不了");
    await until(() => calls.slice(before).some((c) => c.method === "GET")).toBe(true);        // 重新读一遍，勾回到真实状态
  };
  const boxIn = (text: string) => (r: El) => all(r, "tr", text).at(-1)?.all().find((e) => e.localName === "input");
  it("定时任务的启用", () => run("jobs", "Jobs", { "GET /jobs": () => [{ id: "j", name: "早报", agent: "main", schedule: { kind: "every", every_secs: 60 }, enabled: true, delivery: "none" }], "PATCH /jobs/j": () => fail("存不了") }, boxIn("早报")));
  it("谁可以找谁", () => run("a2a", "A2A", { "GET /agents": () => [{ id: "a", name: "甲" }, { id: "b", name: "乙" }], "GET /a2a/conversations": () => [], "GET /a2a": () => ({ matrix: [{ from: "a", allow: [] }], settings: {} }), "PUT /a2a/allow": () => fail("存不了") }, boxIn("乙")));
  it("白名单里的「主人」", () => run("channels", "Channels", { "GET /agents": () => [], "GET /channels": () => ({ accounts: [], bindings: [], pairings: [], allowed: [{ account: "fs", user: "ou_1", name: "小明", owner: false }] }), "PUT /channels/fs/allowed": () => fail("存不了") }, boxIn("小明"), {}));
});

it("网页聊天：她在回复时排了一条，切到别的页面再回来：还排着", async () => {
  const live = `GET /agents/main/sessions/${encodeURIComponent("main:webchat:h7")}/live`;
  const calls = serve({ ...chatRoutes("main:webchat:h7"), [live]: () => ndjson({ type: "start", run: { purpose: "chat", channel: "webchat", since: 0, messages: [], partial: { thinking: "", text: "" }, tools: [] } }) });
  const root = mount(Sessions, { arg: "main|main:webchat:h7" });
  await until(() => all(root, "button", "停止").length).toBe(1);
  type(all(root, "textarea")[0], "顺便查下天气"); await until(() => all(root, "button", "排队发送")[0]?.disabled).toBe(false);
  all(root, "button", "排队发送")[0].click(); await until(() => root.textContent).toContain("排队中");
  render(null, root); await sleep(20);
  const again = mount(Sessions, { arg: "main|main:webchat:h7" });
  await until(() => again.textContent).toContain("顺便查下天气");
  await until(() => again.textContent).toContain("排队中");
  expect(calls.filter((c) => c.method === "POST" && c.path === "/chat")).toEqual([]);
});

it("角色切换：不同会话保留各自的输入草稿", async () => {
  const agents = [{id:"main",name:"A"},{id:"other",name:"B"}];
  const routes: Record<string,()=>unknown> = {"GET /agents":()=>agents};
  for (const a of agents) {
    const base="/agents/"+a.id+"/sessions";
    const key=encodeURIComponent(a.id+":webchat:skin-test");
    routes["GET "+base]=()=>[];
    routes["GET "+base+"/"+key]=()=>({messages:[]});
    routes["GET "+base+"/"+key+"/live"]=()=>ndjson({type:"idle"});
  }
  serve(routes);
  const props=(id:string)=>({arg:id+"|"+id+":webchat:skin-test"});
  const root=mount(Sessions,props("main"));
  const box=()=>all(root,"textarea")[0];
  await until(box).toBeDefined();
  type(box(),"只给 A 的话");
  await until(()=>box().value).toBe("只给 A 的话");
  render(h(Sessions,props("other")),root);
  await until(()=>box()?.value).toBe("");
  type(box(),"只给 B 的话");
  await sleep(30);
  render(h(Sessions,props("main")),root);
  await until(()=>box()?.value).toBe("只给 A 的话");
});

it("会话抽屉显示执行状态，跳过终端，未配置工坊时取设备头像", async () => {
  serve({
    ...chatRoutes("main:webchat:drawer"),
    "GET /agents": () => [{ id: "main", name: "神乐" }, { id: "moon", name: "月" }, { id: "term", name: "终端", external: { terminal: true } }],
    "GET /runs": () => [{ agent: "moon" }],
    "GET /agents/moon/skins": () => [],
    "GET /agents/main/sessions/main%3Awebchat%3Adrawer/live": () => ndjson({ type: "idle" }),
  });
  const root = mount(Sessions, { arg: "main|main:webchat:drawer" });
  await until(() => all(root, "button", "神乐").length).toBeGreaterThan(0);
  all(root, "button", "神乐")[0].click();
  await until(() => all(root, "button", "月执行中").length).toBe(1);
  expect(all(root, "button", "终端")).toHaveLength(0);
  await until(() => all(root, "img").some(el => el.src.endsWith("/device-avatar/moon"))).toBe(true);
});

it("首次配置：模型测试失败保留草稿，成功才保存，未配置语音也能开始聊天", async () => {
  const { Settings } = await load("../admin-ui/pages/settings.tsx");
  let saved = false, ok = false;
  const calls = serve({
    "GET /config": () => ({ config: { models: { providers: [] } } }),
    "GET /setup": () => ({ left: saved ? 0 : 1, steps: { model: { done: saved, ref: "main/chat" }, name: {}, device: { devices: [] }, phone: {}, im: { channels: [] }, voice: { optional: true }, images: {} } }),
    "POST /models/test": () => ok ? { ok, reply: "好" } : { ok, error: "无效 Key" },
    "PUT /config": () => { saved = true; return { restart_needed: [] }; },
  });
  const root = mount(Settings, { arg: "wizard" });
  await until(() => root.textContent).toContain("先接入一个聊天模型");
  const inputs = all(root, "input");
  type(inputs[0], "http://localhost:1234/v1"); await sleep(20);
  type(inputs[2], "chat"); await sleep(20);
  all(root, "button", "测试通过后保存")[0].click();
  await until(() => root.textContent).toContain("无效 Key");
  expect(saved).toBe(false);
  expect(calls.find(c => c.path === "/models/test")?.body.models.providers[0].models[0].id).toBe("chat");
  ok = true;
  all(root, "button", "测试通过后保存")[0].click();
  await until(() => root.textContent).toContain("开始聊天");
  expect(calls.filter(c => c.method === "PUT")).toHaveLength(1);
});

it("刷新会话后从最后一条中断记录发起续做，携带消息编号", async () => {
  const key = "main:main", path = "GET /agents/main/sessions/" + encodeURIComponent(key);
  const calls = serve({ ...chatRoutes(key), [path + "/live"]: () => ndjson({ type: "idle" }),
    [path]: () => ({ messages: [{ id: 45, msg: { role: "assistant", content: "纯思考超限", kctx: { resumable: true } } }] }),
    "POST /chat": () => new Response("") });
  const root = mount(Sessions, { arg: "main|" + key });
  await until(() => all(root, "button", "继续这一轮")[0]?.disabled).toBe(false);
  all(root, "button", "继续这一轮")[0].click();
  await until(() => calls.find(c => c.path === "/chat")?.body).toMatchObject({ session: key, resumeFrom: 45 });
});
