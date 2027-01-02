// 内置 agent 系统的装配：注册表 + 模型 + 运行时 + 各工具模块。main.ts 只调这里。
import { Works } from "./external/works.ts";
import { Terminals } from "./external/terminal.ts";
import { ExternalAgents } from "./external/host.ts";
import { Catalog } from "./external/catalog.ts";
import { Approvals, approvalText } from "./external/approvals.ts";
import { HB_SILENT_SECS } from "../heartbeat.ts";
import { applyBudgets, applyLoadout, toolGuide } from "./soul.ts";
import { applyToolPolicy } from "./toolpolicy.ts";
import { VERSION } from "../cli.ts";
import { restartSelf } from "../util/restart.ts";
import type { Config, Dirs } from "../config.ts";
import type { Ctx } from "../ctx.ts";
import { AgentRegistry } from "./registry.ts";
import { ModelRegistry, FAKE_MODEL, type FakeLlm } from "./models.ts";
import { Runtime } from "./runtime.ts";
import { outsideScope } from "./scope.ts";
import { deviceTools } from "./tools/device.ts";
import { Memories } from "./tools/memory.ts";
import { OpenAIEmbedder } from "./memory.ts";
import { Scheduler, SILENT_RE, HEARTBEAT_KEEP } from "./scheduler.ts";
import { cronTools } from "./tools/cron.ts";
import { A2A } from "./a2a.ts";
import { Skills } from "./skills.ts";
import { BgJobs, execTools } from "./tools/exec.ts";
import { recallTools } from "./tools/recall.ts";
import { history } from "./history.ts";
import { fileTools } from "./tools/files.ts";
import { sendTools } from "./tools/send.ts";
import { MemoryTidy, tidyTools } from "./tidy.ts";
import { Watchdog } from "./watchdog.ts";
import { webTools } from "./tools/web.ts";
import { ComponentUpdater } from "../components.ts";
import { World } from "../integrations/world.ts";
import { WakeQueue } from "../integrations/wakes.ts";
import { McpManager, WAKE_MIN_MS } from "./mcp.ts";
import { Extensions, extensionTools, setExtAgentDir } from "./extensions.ts";
import { PackageManager } from "./packages.ts";
import { Outbox } from "./outbox.ts";
import { roleVoice } from "../roles.ts";
import { activeProxy, proxiedFetch } from "../util/proxy.ts";
import { ChannelStore } from "../channels/store.ts";
import { ChannelManager } from "../channels/manager.ts";
import fs from "node:fs";
import path from "node:path";
import { TaskQueue, sessionKeyOf } from "./tasks.ts";
import { repoRoot } from "./external/git.ts";
import { inActiveHours } from "./cron.ts";
import { taskTools } from "./tools/tasks.ts";
import { setSharedDir } from "./persona.ts";
import { WakeRun } from "./wake.ts";
import { errorClass, health } from "./health.ts";
import { recallTerms } from "./memory.ts";
import { messageText } from "./messages.ts";
import { pinnedLines, provShort } from "./memfmt.ts";

export interface AgentSystem {
  registry: AgentRegistry;
  models: ModelRegistry;
  runtime: Runtime;
  memories: Memories;
  scheduler: Scheduler | null;
  tasks: TaskQueue | null;
  /** 记忆整理（attachAgentSystem 里建） */
  tidy?: MemoryTidy;
  /** MCP 服务器主动发来的通知送给主人（管理界面「发一条测试通知」也用它），返回送到了哪 */
  notifyOwner?: (server: string, text: string) => Promise<string>;
  /** MCP 服务器叫醒 agent 跑一轮（返回她要说的话，没话说是空） */
  wakeAgent?: (server: string, text: string, eventId?: string) => Promise<string>;
  a2a: A2A;
  skills: Skills;
  channels: ChannelManager;
  /** 外部 agent（Claude Code、Codex……） */
  external: ExternalAgents;
  /** 外部任务（单独副本里做、看改动、合并）；只在内置 agent 模式下有 */
  works: Works | null;
  terminals: Terminals;
  mcp: McpManager;
  /** 自带 MCP 组件的单独更新 */
  components: ComponentUpdater;
  extensions: Extensions;
  packages: PackageManager;
  outbox?: Outbox;
  /** 已经以文字发出去的回复顺带念一遍（网页聊天用） */
  mirror?: (agentId: string, text: string, source: string, meta?: { announced?: boolean; voice?: string }) => Promise<void>;
  /** 会被顺带念的回复：给 RunRequest.onVoice 用（朗读版写好就先念）；按策略不念时 undefined */
  voiceFirst?: (agentId: string, source: string) => ((text: string) => void) | undefined;
  /** 这台设备是不是配对的手机 / 平板（attach 时把 phones.has 接到 ctx.clients；之前一律不是） */
  isPhone: (deviceId: string) => boolean;
  phones: { has: (deviceId: string) => boolean };
}

export function createAgentSystem(cfg: Config, dirs: Dirs, fake: FakeLlm | null): AgentSystem {
  applyBudgets(cfg.promptBudgets);
  applyLoadout(cfg.promptFiles);
  applyToolPolicy(cfg.toolPolicy);
  setSharedDir(path.join(cfg.dataDir, "shared_persona"));
  health.open(dirs.systemDb);
  const registry = new AgentRegistry(dirs.agents);
  registry.load(cfg.roles);
  history.open(cfg.dataDir, registry);
  // 假服务商模式：所有 agent 都用按脚本回复的假模型
  const models = new ModelRegistry(fake ? { ...cfg.models, default: FAKE_MODEL, cheap: FAKE_MODEL } : cfg.models);
  if (fake) {
    models.enableFake(fake);
    for (const a of registry.list()) if (a.model) registry.update(a.id, { model: "" });
  }
  const runtime = new Runtime(registry, models, cfg.runtime);
  runtime.lazyTools = cfg.runtime.lazyTools !== false;
  history.busy = (id) => runtime.activeRuns().some((r) => r.agent === id);
  const memories = new Memories(runtime, cfg.embedding && !fake ? new OpenAIEmbedder(cfg.embedding) : null);
  runtime.addTools(memories.tools());
  // 压缩时摘要模型顺手挑出要记住的事直接写进记忆。以前是压缩前用整段上下文另跑一轮「记忆冲刷」（一次就是几万 token）
  runtime.remember = (agent, target, text, tag, prov) => { memories.of(agent.id).write(target, text, new Date(), tag ?? "", prov ?? {}); };
  // 长期记忆不整篇放进提示：每轮按主人这句话检索，相关的几条附在消息上（见 Runtime.recallFor）
  runtime.recall = async (agent, text, context) => {
    const idx = memories.of(agent.id);
    const hits = [...await idx.recall(text, { context }), ...await idx.recallDaily(text, { context })];
    idx.noteRecalled(hits.map((h) => h.text));
    // 笔记里的标上是哪天的：那是当时的情况，不一定是现在
    const dayOf = (p: string) => { const m = /(\d{4})-(\d{2})-(\d{2})\.md$/.exec(p); return m ? `（${Number(m[2])} 月 ${Number(m[3])} 日的笔记）` : ""; };
    return hits.map((h) => ({ line: (h.path.startsWith("memory/") ? dayOf(h.path) : "") + provShort(h.text).replace(/^[-*•]\s*/, ""), raw: h.text, why: h.terms?.length ? h.terms.join("、") : h.via === "keyword" ? "" : "意思相近" }));
  };
  runtime.recallUsed = (agent, raw, query, reply, pinned) => {
    const idx = memories.of(agent.id);
    let all = raw;
    if (pinned) {
      let lines: string[] = [];
      try { lines = pinnedLines(fs.readFileSync(path.join(agent.workspace, "MEMORY.md"), "utf8")); } catch { /* 没有就算了 */ }
      if (lines.length) { idx.noteRecalled(lines); all = [...raw, ...lines]; }
    }
    if (all.length) idx.noteUsed(all, query, reply);
  };
  const skills = new Skills(dirs.skills);
  runtime.skillCatalog = (a) => skills.catalog(a);
  runtime.addTools(skills.tools());
  const a2a = new A2A(dirs.systemDb, runtime, registry, cfg.a2a);
  runtime.addTools(a2a.tools());
  // 按编号读原文（链式召回）：截短的工具结果、摘要出处、近况里的会话、记下的待办 / 定时任务 / 通信记录
  runtime.addTools(recallTools(runtime, registry));
  runtime.refs.set("a2a", (agent, id) => {
    const r = a2a.db.prepare("SELECT * FROM a2a_log WHERE id = ?").get(Number(id)) as any;
    if (!r || (r.from_agent !== agent.id && r.to_agent !== agent.id)) return null;
    return `${r.kind === "spawn" ? "子任务" : "传话"} ${r.from_agent} → ${r.to_agent}（${r.status}，${Math.round(r.ms / 1000)} 秒）\n会话：session:${r.to_session}\n发出：${r.message}\n回来：${r.reply || "（还没有）"}`;
  });
  // 执行命令（只给可信会话）+ 联网搜索 / 读网页。cfg.tools 由管理界面就地更新，改了立即生效
  // 后台命令跑完、子任务做完，结果都经 a2a.wake 投回发起的会话；她正在后台进行的事每轮附在消息后面
  const bgJobs = new BgJobs();
  runtime.addTools(execTools(cfg.tools, { jobs: bgJobs, notify: (scope, text) => a2a.wake(scope, text, { purpose: "exec" }) }));
  runtime.turnNotes.push((scope) => scope.kind === "sub" || !scope.trusted ? "" : [a2a.note(scope.agentId), bgJobs.note(scope.agentId)].filter(Boolean).join("\n"));
  runtime.addTools(webTools(cfg.tools));
  // 读 / 改 / 搜文件（权限同 exec），比拼命令行稳、改完能顺手确认
  runtime.addTools(fileTools(cfg.tools, (agent) => { try { return models.resolve(agent.model).input.includes("image"); } catch { return true; } }));
  // 发文件给主人（网页聊天、飞书等 IM 的回复里）
  const phones = { has: (_dev: string) => false };
  runtime.addTools(sendTools({ isPhone: (dev) => phones.has(dev) }));
  // 扩展（pi 格式，agent 也能自己写）与 MCP 服务器；启动后由 main 在后台加载 / 连接（startPlugins）
  const mcp = new McpManager(path.join(cfg.dataDir, "mcp.json"), { fetch: proxiedFetch, cwd: cfg.dataDir, version: VERSION, componentsDir: path.join(cfg.dataDir, "mcp_components") });
  mcp.watch();
  // 自带 MCP 组件单独更新（KAGURA_COMPONENTS_API：测试用本地假发布源）
  const components = new ComponentUpdater(path.join(cfg.dataDir, "mcp_components"), { fetch: proxiedFetch, mirrors: cfg.updateMirrors, api: process.env.KAGURA_COMPONENTS_API || undefined });
  const extensions = new Extensions(dirs.extensions, registry);
  extensions.onMcpServers = (list) => { mcp.setExtensionServers(list); mcp.reload().catch((e) => console.log(`[mcp] ⚠️  ${e.message}`)); };
  // pi 扩展包（pi.dev/packages 即 npm 上带 pi-package 关键字的包、git、本地、上传）：其中的扩展当全局扩展、技能当全局技能
  const packages = new PackageManager(dirs.packages, { fetch: proxiedFetch });
  extensions.packages = packages;
  packages.onChange = async () => { await extensions.reloadAll(); };
  skills.extraRoots = () => packages.enabled().flatMap((x) => x.res.skillRoots.map((root) => ({ root, pkg: x.rec.id })));
  setExtAgentDir(path.join(cfg.dataDir, "pi-agent"));
  runtime.addTools(extensionTools(extensions));
  runtime.addTools(extensions.tools(), { plugin: true });
  runtime.addTools(runtime.capabilities.register({
    id:"mcp",actions:mcp.tools(),events:["wake.queued","wake.done","wake.error","wake.outcome"],
    snapshot:()=>mcp.status().map(s=>({id:s.name,status:s.state}))
  }), { plugin: true });
  // 监工：每分钟看一眼跑得久的轮次是不是在兜圈子（便宜模型判断，连着两次才叫停）
  const watchdog = new Watchdog(runtime, models, () => !fake && cfg.runtime.watchdog !== false);
  watchdog.start();
  const external = new ExternalAgents(new Catalog(path.join(cfg.dataDir, "external_agents"), proxiedFetch, process.env.KAGURA_ACP_REGISTRY || undefined), new Approvals(), { version: VERSION, proxy: activeProxy, accountsDir: path.join(cfg.dataDir, "external_accounts") });
  const terminals = new Terminals(external.catalog);
  runtime.external = external;
  const channels = new ChannelManager(new ChannelStore(path.join(cfg.dataDir, "channels.json")), runtime, registry, undefined, path.join(cfg.dataDir, "channels_seen.json"));
  return { registry, models, runtime, memories, scheduler: null, tasks: null, a2a, skills, channels, external, works: null, terminals, mcp, components, extensions, packages, phones, isPhone: (dev) => phones.has(dev) };
}

/** 依赖 Ctx 的部分（设备工具要推送、拍照；调度器要投递）在 Ctx 建好之后接上 */
export function attachAgentSystem(sys: AgentSystem, ctx: Ctx) {
  const { runtime, registry } = sys;
  sys.phones.has = (dev) => !!ctx.clients?.list().some((c) => c.id === dev);
  // IM 斜杠命令（/status /model /restart …）要用到的东西
  sys.channels.commands = {
    version: VERSION,
    scheduler: () => sys.scheduler,
    devices: () => [...ctx.hb.devices.entries()].map(([id, rec]) => {
      const ago = Date.now() / 1000 - rec.ts;
      return `${id} ${ago < 200 ? "在线" : `离线 ${Math.round(ago / 60)} 分钟`}${rec.data.bat != null ? `，电量 ${rec.data.bat}%` : ""}`;
    }),
    channelStatus: () => sys.channels.status(),
    approvals: sys.external.approvals,
    works: () => sys.works,
    update: () => ctx.updates?.line() ?? "",
    presence: { text: () => ctx.presenceText(), set: (s) => ctx.setPresence(s, ctx.presence?.dev ?? "cores3", "chat") },
    restart: (n) => {
      const kind = sys.channels.store.account(n.account)?.kind ?? "";
      restartSelf(ctx.cfg.dataDir, { ...n, from: kind });
    },
  };
  // 出口：agent 说给主人听的每一句话都经它，播不播、播到哪由系统定（agent 没有 speak 工具，也不用管）
  const presence = () => (ctx.presence?.status === "home" ? "home" as const : ctx.presence?.status === "away" ? "away" as const : null);
  // 在线 = 心跳没断的设备 + 页面开着（SSE 连着）的手机。手机没开页面推了也收不到，就不算
  const online = () => {
    const t = Date.now() / 1000;
    const devs = [...ctx.hb.devices.entries()].filter(([, r]) => t - r.ts < HB_SILENT_SECS).map(([d]) => d);
    const phones = (ctx.clients?.list() ?? []).map((c) => c.id).filter((id) => ctx.clients!.online(id));
    return [...devs, ...phones];
  };
  ctx.agentVoice = (id) => { const a = registry.get(id); return a ? roleVoice(a) : undefined; };
  const outbox = new Outbox({
    policy: () => ctx.cfg.voicePush ?? "presence",
    rolePush: () => ctx.cfg.rolePush ?? "hold",
    presence, onlineDevices: online,
    canSpeak: (id, dev) => ctx.canSpeak(id, dev),
    knownDevices: () => [...ctx.hb.devices.keys(), ...(ctx.clients?.list() ?? []).map((c) => c.id)],
    portable: (dev) => sys.isPhone(dev),
    // 页面关着的手机：开了通知的发一条系统通知（标题是说话的那个 agent）
    notify: async (text, agentId) => {
      const wp = ctx.webpush;
      if (!wp) return false;
      const title = (agentId && registry.get(agentId)?.name) || "Kagura";
      let sent = 0;
      for (const id of wp.clients()) if (!ctx.clients?.online(id)) sent += await wp.send(id, { title, body: Array.from(text).slice(0, 300).join("") });
      return sent > 0;
    },
    roleAgent: (dev) => ctx.roles.get(dev).agent,
    hasRole: (agentId) => ctx.roles.all().some((r) => r.agent === agentId),
    busy: (dev) => (ctx.activeChats.get(dev) ?? 0) > 0,
    push: (text, dev, agentId) => ctx.sendPush(text, dev, agentId),
  }, path.join(ctx.cfg.dataDir, "held_messages.json"));
  ctx.outbox = outbox;
  // An ambient reminder may only go to the reporting device, never to another room or IM.
  const ready = (id:string) => online().includes(id) && !sys.isPhone(id)
    && (ctx.cfg.deviceTrust === "all" || !!ctx.trust[id]?.trusted)
    && outbox.target({agentId:null,device:id})===id;
  try {
    ctx.world = new World(path.join(ctx.cfg.dataDir,"world.sqlite"), {
      busy: id => !!ctx.activeChats.get(id) || runtime.activeRuns().some(r=>r.purpose!=="cron"),
      ready,
      speak: async (id,text) => ready(id) && (await outbox.say({device:id,agentId:null,text,source:"attention"})).played,
    });
  } catch (e) { console.warn("[world] unavailable",e); }
  sys.outbox = outbox;
  // 设备切到某个角色（问候之后）：把留给它的话播出来
  ctx.onRoleSwitch = (dev) => outbox.flush(dev);
  /**
   * 已经以文字发出去的回复（IM、网页、投到 IM 的任务）顺带念一遍：短的去掉格式直接念，长的用便宜模型压成口语（按 agent 的语音字数）。
   * 这一轮已经用 announce 传过话的不再念，免得播两遍；按策略本来就不播的不去调模型。
   */
  const mirror = async (agentId: string, text: string, source: string, meta?: { announced?: boolean; voice?: string }) => {
    if (registry.get(agentId)?.external) return;          // 外部 agent 的回复是代码和报告，不念
    if (meta?.announced || !text || !outbox.canMirror(agentId)) return;
    if (meta?.voice) return;          // 她写了朗读版，生成过程中已经念了
    try {
      const t0 = Date.now();
      const said = await runtime.spoken(agentId, text);
      if (!said) return;
      const r = await outbox.say({ text: said, agentId, mirror: true, source });
      console.log(`[outbox] 🔈 ${agentId} 顺带朗读（${source}，没写朗读版，事后处理 ${((Date.now() - t0) / 1000).toFixed(1)}s）→ ${r.played ? `已推到 ${r.device}` : `没播（${r.reason ?? "?"}）`}`);
    } catch (e: any) { console.log(`[outbox] ⚠️  顺带朗读失败: ${e.message}`); }
  };
  /** 朗读版一写完就念（生成还在继续）：只在按策略会念的时候让她写 */
  const voiceFirst = (agentId: string, source: string) => {
    if (!outbox.canMirror(agentId) || registry.get(agentId)?.external) return undefined;
    return (v: string) => {
      const t0 = Date.now();
      void outbox.say({ text: v, agentId, mirror: true, source })
        .then((r) => console.log(`[outbox] 🔈 ${agentId} 朗读版（${source}）→ ${r.played ? `已推到 ${r.device}，用时 ${((Date.now() - t0) / 1000).toFixed(1)}s` : `没播（${r.reason ?? "?"}）`}`))
        .catch((e) => console.log(`[outbox] ⚠️  朗读版推送失败: ${e.message}`));
    };
  };
  sys.channels.voice = { say: (agentId, text, meta) => mirror(agentId, text, "im", meta), early: voiceFirst };
  sys.mirror = mirror;
  sys.voiceFirst = voiceFirst;
  const scheduler = new Scheduler(ctx.dirs.systemDb, runtime, registry, {
    outcome: (agent,kind,status,id)=>ctx.world?.record("scheduler."+kind,agent,status,"job:"+id),
    canSpeak: (id, dev) => !!outbox.pick(id, dev),
    async deliver(agentId, delivery, text, meta) {
      const tag = meta?.source || "定时任务";
      if (delivery.startsWith("device:") || delivery === "auto") {
        // 只投设备（auto = 出口自己挑哪台）：按策略不播记为「静音」、角色不对记为「留言」，都不算失败
        const dev = delivery === "auto" ? undefined : delivery.slice("device:".length);
        const r = await outbox.say({ text, agentId, device: dev, source: "job" });
        // 播出去（或留了言）的话记进那台设备的会话：主人对着设备接话时上一句就在历史里
        if ((r.played || r.held) && (r.device || dev)) void runtime.note(agentId, runtime.sessionKey(agentId, "device", (r.device || dev)!), tag, text, meta?.ref);
        return r.played ? `device:${r.device}` : r.held ? `held:${r.device}` : r.notified ? "notified" : r.reason === "away" || r.reason === "policy" ? `muted:${r.reason}` : "";
      }
      const ok = delivery === "webchat" || (await sys.channels.deliver(delivery, text));   // webchat：运行记录里就是投递内容
      if (ok) {
        // 发到 IM 的记进那个聊天的会话：主人在飞书里直接回这个话题也接得上
        const key = delivery === "webchat" ? null : sys.channels.sessionFor(delivery, agentId);
        if (key) void runtime.note(agentId, key, tag, text, meta?.ref);
        await mirror(agentId, text, "job", meta);
      }
      return ok ? delivery : "";
    },
    busy(agentId, delivery) {
      const dev = delivery.startsWith("device:") ? delivery.slice("device:".length) : "";
      return (dev !== "" && (ctx.activeChats.get(dev) ?? 0) > 0) || runtime.busy(agentId, `${agentId}:main`);
    },
  });
  sys.scheduler = scheduler;
  runtime.refs.set("job", (agent, id) => {
    const j = scheduler.get(id);
    if (!j || j.agent !== agent.id) return null;
    const key = j.kind === "heartbeat" ? `${agent.id}:heartbeat` : j.session === "main" ? `${agent.id}:main` : `${agent.id}:cron:${j.id}`;
    const runs = scheduler.runs(j.id, 3).map((r) => `- ${new Date(r.started * 1000).toLocaleString("zh-CN", { hour12: false })} ${r.status}：${(r.output || r.error).slice(0, 600)}`);
    return `定时任务「${j.name}」（${j.enabled ? "启用" : "暂停"}，投递到 ${j.delivery}）\n执行会话：session:${key}\n内容：${j.message}\n最近几次：\n${runs.join("\n") || "（还没跑过）"}`;
  });
  // 待办：夜间静默时段一件件做，早上按来源汇报
  const report = async (agentId: string, origin: string, text: string, refs: string[] = [], tag = "待办汇报"): Promise<string> => {
    const ref = refs.join(" ");
    if (origin.startsWith("device:") || origin === "auto") {
      const dev = origin === "auto" ? undefined : origin.slice("device:".length);
      const said = outbox.pick(agentId, dev) ? await runtime.spoken(agentId, text).catch(() => text) : text;
      const r = await outbox.say({ text: said || text, agentId, device: dev, source: "task" });
      if ((r.played || r.held) && (r.device || dev)) void runtime.note(agentId, runtime.sessionKey(agentId, "device", (r.device || dev)!), tag, text, ref);
      return r.played ? `device:${r.device}` : r.held ? `held:${r.device}` : r.notified ? "notified" : r.reason ? `muted:${r.reason}` : "";
    }
    if (/^(feishu|qq|onebot):/.test(origin)) {
      const ok = await sys.channels.deliver(origin, text);
      if (ok) {
        const key = sys.channels.sessionFor(origin, agentId);
        if (key) void runtime.note(agentId, key, tag, text, ref);
        await mirror(agentId, text, "task");
      }
      return ok ? origin : "";
    }
    if (origin.startsWith("webchat:") || (origin === "webchat" && refs.some(ref => ref.startsWith("task:") && sys.tasks?.get(ref.slice(5))?.worker))) {
      const key = origin.slice("webchat:".length);
      await runtime.note(agentId, key.startsWith(agentId + ":") ? key : agentId + ":webchat:reports", tag, text, ref);
      return "webchat";
    }
    // 网页聊天 / 管理界面记的：送到 agent 的 heartbeat 投递目标（没设就只在管理界面看）
    const d = registry.get(agentId)?.heartbeat.delivery ?? "";
    return d && d !== "none" && d !== "webchat" && d !== origin ? report(agentId, d, text, refs, tag) : "";
  };
  // MCP 服务器主动发来的通知（服务器配置 "notify": true，见 mcp.ts）：原话送给主人，不调模型。送法同待办汇报：
  // 服务器配置里指定的投递目标 → 那个 agent 的 heartbeat 投递目标 → 都没有就在家里的设备（或开着的手机）上说一声。
  // 说出去的话记进接收方会话（主人接话时她知道自己说过）
  const notifyOwner = async (server: string, text: string, wake = false): Promise<string> => {
    const n = sys.mcp.notifyConfig(server);
    const agentId = registry.get(n?.agent ?? "")?.id ?? registry.default().id;
    const tag = `通知：${server}`;
    if (wake && n?.delivery === "none") return "muted:policy";
    let to = await report(agentId, n?.delivery ?? "", text, [], tag).catch((e) => { if (wake) throw e; console.log(`[mcp] ⚠️  ${server} 的通知没送出去: ${e.message}`); return ""; });
    const target = n?.delivery || registry.get(agentId)?.heartbeat.delivery || "";
    if (wake && !to && /^(feishu|qq|onebot):/.test(target)) return "muted:failed";
    if (!to) {
      const r = await outbox.say({ text, agentId, source: "mcp" });
      if ((r.played || r.held) && r.device) void runtime.note(agentId, runtime.sessionKey(agentId, "device", r.device), tag, text);
      to = r.notified ? "notified" : r.played ? `device:${r.device}` : r.held ? `held:${r.device}` : r.reason ? `muted:${r.reason}` : "";
    }
    console.log(`[mcp] 📣 ${server} 的通知 → ${to || "没送出去（没有投递目标，也没有在线的设备）"}：${text.slice(0, 60)}`);
    return to;
  };
  sys.notifyOwner = notifyOwner;
  // MCP 服务器叫醒 agent（服务器配置 "wake": true，见 mcp.ts）：让她自己看了再决定说不说——比如打印期间每隔几分钟看一眼摄像头。
  // 每个服务器一个小会话（<agent>:mcp:<服务器>，只留最近几条，同 heartbeat），按定时任务的场景跑：后台、没有 ownerOnly 的工具。
  // 同一会话不重叠。静默轮只留健康记录，只接受当前服务为本次事件提供的候选回复。
  const lanes = new Map<string, Promise<string>>();
  const runWake = async (server: string, text: string, eventId?: string, trace?:string): Promise<string> => {
    const cfg = sys.mcp.wakeConfig(server) ?? {};
    const agentId = registry.get(cfg.agent ?? "")?.id ?? registry.default().id;
    const key = `${agentId}:mcp:${server}`;
    const t0 = Date.now(), wakeId = trace ?? crypto.randomUUID();
    const wakeRun = new WakeRun(server, eventId);
    let deliveryStatus = "未投递", stage = "运行", error = "", said = "";
    let tools: string[] = [];
    try {
      runtime.store(agentId).keepLast(key, HEARTBEAT_KEEP);
      const r = await runtime.run({
        agentId, sessionKey: key, kind: "isolated", channel: "system", purpose: "cron", trusted: true,
        trace: wakeId, wakeRun, text: `[系统事件：${server}] ${text}`,
        keepIf: t => !!t.trim() && !SILENT_RE.test(t),
      });
      tools = r.toolCalls;
      const blocked = /abort|cancel|error|refus|denied/i.test(r.stopReason ?? "");
      said = wakeRun.choose(r.text, blocked || (!!r.guard && (!r.text.trim() || SILENT_RE.test(r.text))));
      if (blocked) error = "已中止或拒绝";
      if (said) {
        stage = "投递";
        const to = await notifyOwner(server, said, true);
        deliveryStatus = !to || to === "muted:no-device" ? "无设备" : to === "muted:failed" ? "失败"
          : to.startsWith("muted:") ? "静音" : to.startsWith("held:") ? "暂存" : "已路由";
      }
      return said;
    } catch (e) {
      error = errorClass(String(e));
      if (stage === "投递") deliveryStatus = "失败";
      return "";
    } finally {

      const { replySource, silentReason, calls } = wakeRun;
      health.record({ kind: "mcp_wake", ok: !error || stage === "投递", agent: agentId, session: key,
        ms: Date.now() - t0, detail: { server, wakeId, spoke: !!said, tools, replySource, silentReason,
          deliveryStatus, error: error && stage + "失败 · " + error,
          calls } });
      if(trace) ctx.world?.record("wake.outcome",server,
        [deliveryStatus, error || silentReason || replySource].join(" · "),trace);
      console.log(`[mcp] ${server} ${wakeId} ${replySource} ${silentReason} ${deliveryStatus} ${error}`);
    }
  };
  const wakeAgent = (server:string,text:string,eventId?:string,trace?:string) => {
    // Legacy direct callers have no event identity. Only network events carry a queue trace.
    if (!trace && !eventId && lanes.has(server)) return Promise.resolve("");
    const previous = lanes.get(server) ?? Promise.resolve("");
    const work = previous.catch(()=>"").then(()=>runWake(server,text,eventId,trace));
    lanes.set(server,work);
    return work.finally(()=>{ if(lanes.get(server)===work) lanes.delete(server); });
  };
  sys.wakeAgent = wakeAgent;
  const receiver = (server:string) => {
    const cfg = sys.mcp.wakeConfig(server);
    return cfg ? registry.get(cfg.agent ?? "")?.id ?? registry.default().id : null;
  };
  if(ctx.world){
    const q = ctx.world.wakes = new WakeQueue(ctx.world.store,async (server,text,eid,id)=>{
      const reply = await outsideScope(()=>wakeAgent(server,text,eid,id));
      return {reply,reason:reply?"已生成正文，投递情况见本轮记录":"无正文，原因见本轮记录"};
    },name=>sys.mcp.wakeReady(name)?receiver(name):null,WAKE_MIN_MS);
    sys.mcp.enqueueWake = (server,text,eid) => {
      const agent = receiver(server);
      if(!agent) return;
      try {
        q.enqueue(server,agent,text,eid);
        void q.drain().catch(e=>console.warn("[wake] dispatch",e));
      } catch(e){ console.warn("[wake] enqueue",e); }
    };
  }
  sys.mcp.onWake = (server,text,eid)=>{ void outsideScope(()=>wakeAgent(server,text,eid)); };
  sys.mcp.onNotify = (server, text) => { void outsideScope(() => notifyOwner(server, text)); };
  const tasks: TaskQueue = new TaskQueue(ctx.dirs.systemDb, registry, { run: (req) => runtime.run(req), report,
    // 交给外部 agent 的待办：git 项目开单独的副本，不是 git 的就直接在项目目录里做
    prepare: async (t) => {
      if (!(await repoRoot(registry.get(t.worker!)!.external!.cwd))) return undefined;
      return (await works.prepare({ title: t.title, task: t.detail, agents: [t.worker!], origin: t.origin, source: "task" })).id;
    },
    summary: async (t) => { if (!t.work) return ""; await works.settle(t.work, t.worker!); const w = works.get(t.work)!; return `${works.changes(w.runs[0])}\n${works.howto(w)}`; }, reset: (a, k) => runtime.store(a).reset(k), limits: () => runtime.taskLimits() });
  sys.tasks = tasks;
  sys.a2a.tasks = tasks;
  scheduler.tasks = tasks;
  const works: Works = new Works(tasks.db, registry, {
    run: (req) => runtime.run(req), busy: (a, k) => runtime.busy(a, k), cancel: (a, k) => { runtime.cancelRun(`${a}|${k}`); },
  }, ctx.cfg.dataDir);
  sys.works = works;
  sys.a2a.works = works;
  const night = () => inActiveHours(tasks.settings().window, Date.now());
  works.quiet = night;
  sys.external.place = (a, key) => works.place(a, key) ?? (key.includes(":task:") ? { cwd: a.external.cwd, auto: "ask", quiet: night() } : null);
  // 管理界面里派的：做完推给手机（别的来源各有各的汇报）
  works.onDone = (w) => {
    if (w.source !== "admin" || Date.now() - sys.external.approvals.seenAt < 10_000) return;
    for (const id of ctx.webpush?.clients() ?? []) void ctx.webpush!.send(id, { title: `外部任务 #${w.id} 做完了`, body: w.title }).catch(() => {});
  };
  // 记忆整理：每 N 天在待办的静默时段、她空闲时做一次；结果按 heartbeat 的投递方式告诉主人
  const dailyLines = (agent: { workspace: string }, day: string): string[] => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return [];
    const p = path.join(agent.workspace, "memory", `${day}.md`);
    try { return fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim() && !/^#\s/.test(l)).map((l) => l.replace(/^[-*•]\s*/, "").trim()); } catch { return []; }
  };
  const tidy = new MemoryTidy(registry, sys.models, {
    everyDays: () => (ctx.cfg.fakeProviders ? 0 : ctx.cfg.memoryTidy?.everyDays ?? 7),
    window: () => tasks.settings().window,
    busy: (id) => runtime.activeRuns().some((r) => r.agent === id),
    report: async (id, text) => { await report(id, "", text); },
    guide: (a) => toolGuide(runtime.allToolNames(a).map((t) => t.name)),
    usage: (a) => sys.memories.of(a.id).usageByText(),
    // 出处 → 原文节选：只挑和这条记忆沾边的几句（一段对话几十条，全给太长），每句截短
    sources: (a, refs, text) => {
      const store = runtime.store(a.id);
      const terms = recallTerms(text);
      const ROLE: Record<string, string> = { user: "主人", assistant: a.name };
      const pick = (rows: { id: number; role: string; msg: any }[], n: number) => {
        const talk = rows.filter((r) => r.role === "user" || r.role === "assistant").map((r) => ({ ...r, text: messageText(r.msg).replace(/^\[[^\]]*\]\s*/, "").trim() })).filter((r) => r.text);
        const scored = talk.map((r) => ({ r, s: terms.filter((t) => r.text.toLowerCase().includes(t)).length }));
        const best = scored.some((x) => x.s) ? scored.filter((x) => x.s).sort((p, q) => q.s - p.s || p.r.id - q.r.id).slice(0, n).sort((p, q) => p.r.id - q.r.id).map((x) => x.r) : talk.slice(0, n);
        return best.map((r) => `[#m${r.id} ${ROLE[r.role] ?? r.role}] ${Array.from(r.text).slice(0, 200).join("")}`);
      };
      const out: string[] = [];
      for (const ref of refs.slice(0, 3)) {
        let m = ref.match(/^m(\d+)-m?(\d+)$/);
        if (m) { const first = store.message(Number(m[1])); if (first) out.push(...pick(store.range(first.session, Number(m[1]), Number(m[2]), 200), 3)); continue; }
        m = ref.match(/^m(\d+)$/);
        // 记的时候这一轮还没落盘：编号是那时会话里最后一条，这一轮在它后面
        if (m) { const r = store.message(Number(m[1])); if (r) out.push(...pick(store.range(r.session, r.id, r.id + 400, 6), 3)); continue; }
        if (ref.startsWith("session:")) out.push(...pick(store.transcript(ref.slice(8), 20) as any, 3));
      }
      return out.join("\n").slice(0, 900);
    },
  }, path.join(ctx.cfg.dataDir, "memory_tidy.json"));
  tidy.start();
  sys.tidy = tidy;
  runtime.addTools(tidyTools(tidy));
  // read_ref daily:YYYY-MM-DD：从每日笔记提炼的记忆，出处就是那天的笔记
  runtime.refs.set("daily", (agent, id) => {
    const lines = dailyLines(agent, id);
    return lines.length ? `${id} 的每日笔记：\n${lines.map((l) => `- ${l}`).join("\n")}` : null;
  });
  runtime.refs.set("task", (agent, id) => {
    const t = tasks.get(id);
    if (!t || t.agent !== agent.id) return null;
    const at = (s: number | null) => (s ? new Date(s * 1000).toLocaleString("zh-CN", { hour12: false }) : "—");
    return `待办「${t.title}」（${t.status}，开始 ${at(t.started)}，结束 ${at(t.finished)}）\n执行过程：session:${sessionKeyOf(t)}\n要做的：${t.detail}\n结果：${t.result || t.error || "（还没有）"}`;
  });
  runtime.addTools(taskTools(tasks, registry));
  // 后台子任务的结果回到发起方后，按消息来源转达：设备 → 推送语音；IM → 发回原聊天并顺带念
  sys.a2a.announce = async (scope, text) => {
    const o = scope.origin ?? "";
    if (o.startsWith("device:")) await outbox.say({ text, agentId: scope.agentId, device: o.slice("device:".length), source: "subtask" });
    else if (/^(feishu|qq|onebot):/.test(o) && (await sys.channels.deliver(o, text))) await mirror(scope.agentId, text, "subtask");
  };
  // 外部 agent 要主人批准：在哪说的就问到哪（IM），手机页面一起弹。管理界面没开着、又不是从 IM 来的，就发到平时主动找主人的那个聊天
  const ap = sys.external.approvals;
  const pingPhones = () => { for (const c of ctx.clients?.list() ?? []) ctx.clients!.send(c.id, "cmd", { action: "approvals" }); };
  ap.onChange = pingPhones;
  ap.onAsk = (a) => {
    void (async () => {
      const im = /^(feishu|qq|onebot):/;
      const adminOpen = Date.now() - ap.seenAt < 10_000;
      const home = registry.default().heartbeat.delivery;
      const chat = im.test(a.origin) ? a.origin : !adminOpen && im.test(home) ? home : "";
      if (chat) { a.chats.push(chat); if (!(await sys.channels.deliver(chat, approvalText(a)))) a.chats.pop(); }
      if (a.origin.startsWith("device:")) await outbox.say({ text: `${a.agentName}想${a.action}，在等你批准。`, agentId: null, device: a.origin.slice("device:".length), source: "approval" });
      if (!adminOpen) for (const id of ctx.webpush?.clients() ?? []) if (!ctx.clients?.online(id)) await ctx.webpush!.send(id, { title: `${a.agentName} 等你批准`, body: `${a.action}：${a.detail.slice(0, 200)}` });
    })().catch((e) => console.log(`[external] ⚠️  批准请求没通知出去: ${e.message}`));
  };
  scheduler.syncHeartbeats();
  runtime.addTools(cronTools(scheduler));
  runtime.presence = () => ctx.presenceText();
  runtime.addTools(runtime.capabilities.register({
    id:"devices",events:["device.sample","device.online","device.stale","device.touch","power.changed"],
    snapshot:()=>online().map(id=>({id,status:"online"})),
    context:id=>{
      const s=ctx.world?.store;
      if(!s?.fresh("device."+id)?.trusted) return;
      return ["device.","environment."].map(prefix=>{
        const f=s.get(prefix+id);
        return f&&!f.stale?s.describe(f):undefined;
      }).filter(Boolean).join(" · ");
    },
    actions:deviceTools({
    canAnnounce: (agentId) => !!outbox.target({ agentId, relay: true }),
    announce: (text, agentId, device) => outbox.say({ text, agentId, device, relay: true, source: "announce" }),
    captureAndWait: (dev) => ctx.captureAndWait(dev),
    presence: () => ctx.presenceText(),
    setPresence: (status) => ctx.setPresence(status, ctx.presence?.dev ?? "cores3", "chat"),
    schedules: ctx.schedules,
    defaultDevice: () => [...ctx.hb.devices.keys()][0] ?? "cores3",
    })
  }));
}
