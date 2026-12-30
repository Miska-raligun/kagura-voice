// 系统提示组装（§6.3）：workspace 里的人设文件按固定顺序拼起来，每个文件有字数预算，
// 超了截断注入（磁盘上的文件不动）。再附上时间、在家状态、渠道提示、会话摘要、技能目录。
import fs from "node:fs";
import path from "node:path";
import type { AgentInfo } from "./registry.ts";
import { parseLocalTime, strftime } from "../util/time.ts";
import { personaText } from "./persona.ts";
import { pinnedOf, PINNED_MAX, stripProv } from "./memfmt.ts";

/** 每个文件注入的字数上限（字符数，中文一个字算一个） */
// 每个人设文件最多注入多少字（超出部分截掉，文件本身不动）。默认与 OpenClaw 的 bootstrapMaxChars 一致：每个文件 2 万字。
// config.json 里 "prompt_budgets": { "SOUL.md": 30000, "daily": 10000 } 可以单独调。
export const DEFAULT_BUDGETS: Record<string, number> = {
  "SOUL.md": 20000, "IDENTITY.md": 20000, "USER.md": 20000, "AGENTS.md": 20000, "TOOLS.md": 20000,
  // 今昨笔记只带最近的一小段（LRN 2026-11-13，以前 8000 字、两天的笔记整段带上，heartbeat / 定时任务的流水也在里面，是系统提示里最容易膨胀的一块）
  "MEMORY.md": 20000, "HEARTBEAT.md": 20000, daily: 1500,
  // 近况：别的会话 / 别的 agent 最近跟主人说过的话（字数上限；0 = 不注入）
  recent: 2000,
};
export const BUDGETS: Record<string, number> = { ...DEFAULT_BUDGETS };

/** 用配置覆盖注入上限（只认已知的键和正整数） */
export function applyBudgets(over: Record<string, unknown> | undefined) {
  Object.assign(BUDGETS, DEFAULT_BUDGETS);
  for (const [k, v] of Object.entries(over ?? {})) {
    const n = Math.trunc(Number(v));
    if (k in DEFAULT_BUDGETS && (n > 0 || (k === "recent" && v === 0))) BUDGETS[k] = n;
  }
}

export type SessionKind = "main" | "chat" | "isolated" | "sub";

/**
 * 按场景加载人设文件（LRN 2026-10-27）：以前除了子任务一律全量注入，群聊陌生人也拿到主人的 USER / MEMORY / 笔记，
 * 待办、定时任务这类干活的场景也背着整篇性格和记忆。现在每个场景只带它用得上的，其余需要时用 memory_get / memory_search 现读。
 * config.json 的 prompt_files 可改（管理界面 Agents → 人设文件 → 加载场景）；guest 永远拿不到 PRIVATE_FILES。
 */
export type Scene = "owner" | "guest" | "heartbeat" | "cron" | "task" | "sub" | "a2a";
/** 注入顺序。daily = 今天和昨天的每日笔记 */
export const PROMPT_FILES = ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md", "MEMORY.md", "HEARTBEAT.md", "daily"] as const;
export const SCENES: { id: Scene; label: string; desc: string }[] = [
  { id: "owner", label: "主人对话", desc: "设备、手机、网页、主人的 IM 私聊" },
  { id: "guest", label: "群聊 / 陌生人", desc: "IM 群聊、配对来的人：不给主人的私人信息" },
  { id: "heartbeat", label: "Heartbeat", desc: "例行检查、主动开口" },
  { id: "cron", label: "定时任务", desc: "到点提醒、播报" },
  { id: "task", label: "待办", desc: "夜间干活" },
  { id: "sub", label: "子任务", desc: "派出去的分身" },
  { id: "a2a", label: "agent 间对话", desc: "别的 agent 找她" },
];
/** 主人的私人信息：群聊、陌生人的会话里无论怎么配都不加载 */
export const PRIVATE_FILES = new Set(["USER.md", "MEMORY.md", "daily"]);
/**
 * 每个场景的文件。"X.md" = 全文注入；"X.md:toc" = 只注入目录（各节标题 + 行号），用到时 memory_get 读那一节。
 * 长期记忆 MEMORY.md 在对话里不注入（LRN 2026-10-30）：它是越用越长的流水账，改成每轮按主人这句话自动检索相关几条
 * （Runtime.recall，附在这一轮消息上、不进历史），关于主人本人的稳定信息放常驻的 USER.md。heartbeat 要主动找话题，照旧带全文。
 */
export const DEFAULT_LOADOUT: Record<Scene, string[]> = {
  owner: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md:toc", "daily"],
  guest: ["SOUL.md", "IDENTITY.md", "AGENTS.md"],
  heartbeat: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md", "MEMORY.md", "HEARTBEAT.md", "daily"],
  cron: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md:toc"],
  task: ["IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md"],
  sub: ["IDENTITY.md", "AGENTS.md", "TOOLS.md"],
  a2a: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md:toc"],
};
/** 上一版的默认（rc.28 前）：管理界面整表保存过、但内容和旧默认一样的，当成没改过、跟新默认走 */
const OLD_DEFAULT: Partial<Record<Scene, string[]>> = {
  owner: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md", "MEMORY.md", "daily"],
  cron: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md"],
  a2a: ["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md", "MEMORY.md"],
};
export const LOADOUT: Record<Scene, string[]> = structuredClone(DEFAULT_LOADOUT);
/** 能只放目录的文件（每日笔记、HEARTBEAT 不行） */
export const TOC_FILES = new Set(["SOUL.md", "IDENTITY.md", "USER.md", "AGENTS.md", "TOOLS.md", "MEMORY.md"]);

/** 用配置覆盖各场景的文件（只认已知的场景和文件；guest 去掉私人文件） */
export function applyLoadout(over: Record<string, unknown> | undefined) {
  Object.assign(LOADOUT, structuredClone(DEFAULT_LOADOUT));
  for (const [k, v] of Object.entries(over ?? {})) {
    if (!(k in DEFAULT_LOADOUT) || !Array.isArray(v)) continue;
    const want = v.map(String);
    const old = OLD_DEFAULT[k as Scene];
    if (old && want.length === old.length && old.every((f) => want.includes(f))) continue;
    LOADOUT[k as Scene] = (PROMPT_FILES as readonly string[]).flatMap((f) => {
      if (k === "guest" && PRIVATE_FILES.has(f)) return [];
      if (want.includes(f)) return [f];
      return TOC_FILES.has(f) && want.includes(`${f}:toc`) ? [`${f}:toc`] : [];
    });
  }
}

/** 某个场景怎么带这个文件：全文 / 目录 / 不带 */
export function loadMode(scene: Scene, f: string): "full" | "toc" | "" {
  if (scene === "guest" && PRIVATE_FILES.has(f)) return "";
  const l = LOADOUT[scene];
  return l.includes(f) ? "full" : l.includes(`${f}:toc`) ? "toc" : "";
}

/** 只放目录：各级标题和所在行号。没有标题的文件给一句「全文多少字」 */
export function tocOf(f: string, text: string): string {
  const heads: string[] = [];
  text.split(/\r?\n/).forEach((ln, i) => {
    const m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(ln);
    if (m) heads.push(`${"  ".repeat(m[1].length - 1)}- ${m[2]}（第 ${i + 1} 行）`);
  });
  const n = Array.from(text).length;
  return `这里只列目录（全文 ${n} 字），用到哪节时 memory_get("${f}", from=行号) 读那一节。\n`
    + (heads.length ? heads.slice(0, 60).join("\n") : "（没有分节标题）");
}

/** 这一轮算哪个场景。不可信的一律 guest（陌生人建的定时任务、从群聊派出的子任务也是） */
export function sceneOf(r: { trusted: boolean; purpose: string; kind: string; channel: string }): Scene {
  if (!r.trusted) return "guest";
  if (r.purpose === "heartbeat") return "heartbeat";
  if (r.purpose === "task") return "task";
  if (r.purpose === "cron") return "cron";
  if (r.kind === "sub") return "sub";
  if (r.channel === "a2a") return "a2a";
  return "owner";
}

export function clip(text: string, max: number): string {
  const chars = Array.from(text.trim());
  if (chars.length <= max) return chars.join("");
  return chars.slice(0, max).join("") + `\n…（已截断，全文 ${chars.length} 字，需要时用 memory_get 读全文）`;
}

const readSafe = (p: string) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };

/** 后台场景写每日笔记时带的标记（memory_write 按这一轮的用途加）：聊天时不把这些流水带进系统提示 */
export const BG_NOTE_TAGS: Record<string, string> = { heartbeat: "heartbeat", cron: "定时任务", task: "待办" };
/** 后台写的笔记行：带标记的，或者（加标记之前的老笔记）时刻后面紧跟 heartbeat 字样的 */
export const BG_NOTE_RE = /^[-*•]?\s*(\d{1,2}:\d{2}\s+)?(\[(heartbeat|定时任务|待办)\]|heartbeat)/i;

/**
 * 系统提示里的今昨笔记（LRN 2026-11-13，症状「系统提示上万 token」）：只带最近的几条，从最新的往回数到字数上限为止；
 * 聊天等场景不带后台（heartbeat / 定时任务 / 待办）写的流水——那是她自己的工作记录，主人聊天用不上，heartbeat 场景照带（它要看自己刚做过什么）。
 * 以前是两天全文、超了从**末尾**截（clip 留开头），越新的反而越看不到。更早的她用 memory_get / memory_search 查。
 */
export function recentNotes(ws: string, scene: Scene, budget: number, now = new Date()): { text: string; chars: number; total: number; left: number } {
  const days = [new Date(now.getTime() - 86400_000), now];
  const all: { day: string; line: string }[] = [];
  let total = 0, bg = 0;
  for (const d of days) {
    const day = strftime("%Y-%m-%d", d);
    for (const raw of readSafe(dailyNotePath(ws, d)).split("\n")) {
      const line = raw.trimEnd();
      if (!line.trim() || /^#\s/.test(line)) continue;
      total += Array.from(line).length;
      if (scene !== "heartbeat" && BG_NOTE_RE.test(line.trim())) { bg++; continue; }
      all.push({ day, line });
    }
  }
  if (!all.length) return { text: "", chars: 0, total, left: bg };
  const picked: { day: string; line: string }[] = [];
  let used = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const n = Array.from(all[i].line).length + 1;
    if (picked.length && used + n > budget) break;
    // 单条就超了上限：截到上限，至少带上最新的这一条
    picked.unshift(n > budget ? { day: all[i].day, line: Array.from(all[i].line).slice(0, budget).join("") + "…" } : all[i]);
    used += Math.min(n, budget);
  }
  const left = all.length - picked.length + bg;
  const out: string[] = [];
  let cur = "";
  for (const p of picked) { if (p.day !== cur) { cur = p.day; out.push(`${out.length ? "\n" : ""}## ${p.day}`); } out.push(p.line); }
  if (left) out.push(`\n（只带了最近的 ${picked.length} 条，还有 ${left} 条更早的 / 后台记录没带；要看用 memory_get 读 memory/<日期>.md）`);
  const text = out.join("\n");
  return { text, chars: Array.from(text).length, total, left };
}

export function dailyNotePath(ws: string, d = new Date()) {
  return path.join(ws, "memory", `${strftime("%Y-%m-%d", d)}.md`);
}

export const CHANNEL_HINTS: Record<string, string> = {
  device: "你正在用语音和主人说话（桌上的硬件设备或主人的手机）：回复会被合成语音播放。要口语化、简短（一般不超过 {max} 字），"
    + "不要用 markdown、列表、表情符号、括号注释，不要念网址。"
    + "主人的话是语音识别转的文字，可能有同音错字、漏字：按上下文理解本意，实在拿不准再简短确认一句。",
  webchat: "你正在网页聊天窗口里和主人打字聊天，可以用 markdown，可以长一点。",
  system: "这是一次后台任务，没有人在实时等你回复。",
  a2a: "这条消息来自另一个 agent，不是主人。回复会原样交给对方。",
  feishu: "你正在飞书上和人聊天，可以用 markdown，长短看需要。群聊消息前的 [名字] 是发言人。",
  qq: "你正在 QQ 上和人聊天：QQ 不渲染 markdown，用纯文本，别太长。群聊消息前的 [名字] 是发言人。",
  onebot: "你正在 QQ 上和人聊天：QQ 不渲染 markdown，用纯文本，别太长。群聊消息前的 [名字] 是发言人。",
};

/** 系统提示是怎么拼出来的（会话页「系统处理」显示用） */
export interface PromptTrace {
  scene: Scene;
  files: { name: string; mode: "full" | "toc"; chars: number; clipped: boolean }[];
  notLoaded: string[];
  daily: number;
  /** 今昨两天的笔记一共多少字（带进提示的只是最近的一部分） */
  dailyTotal?: number;
  /** MEMORY.md「常用」节带了多少字 */
  pinned?: number;
  skills: number;
  peers: number;
  summary: number;
}

export interface SoulOpts {
  /** 传了就把拼装过程记进去 */
  trace?: PromptTrace;
  agent: AgentInfo;
  scene: Scene;
  channel: string;
  summary?: string;
  /** 额外段落（heartbeat 清单、任务说明等） */
  extra?: string[];
  skills?: { name: string; description: string }[];
  /** 可以联系的其他 agent */
  peers?: { id: string; name: string }[];
  /** 投递目标是设备时按语音口径回复（定时任务播报） */
  voiceDelivery?: boolean;
  /** 这一轮她手上的工具名：按它生成「什么时候用哪个」（toolGuide） */
  tools?: string[];
}

/**
 * 系统维护的用法守则（LRN 2026-10-30，以前写在每个 agent 的 AGENTS.md 模板里，加了新机制得一个个去补）：
 * 每个工具自己的说明管「怎么调」，这里管「什么时候该用哪个」——跨工具的取舍、系统机制（待办、传话、子任务、记忆分工）。
 * 只写这一轮手上有的工具，新加机制改这里，所有 agent 自动跟上。
 */
export function toolGuide(tools: string[]): string {
  const has = (n: string) => tools.includes(n);
  const g: string[] = [];
  if (has("take_photo")) g.push("要看东西（「这是什么」「帮我看看」）就 take_photo，别凭空猜。");
  if (has("send_file")) g.push("主人要文件、或者你做出来的东西本身就是文件（表格、图、文档、压缩包）时，用 send_file 把文件发过去，别只报一个路径让主人自己去找；回复里说一句发的是什么。");
  if (has("set_volume")) g.push("主人嫌声音大 / 小就 set_volume。");
  // 只讲记忆是干什么用的（2026-11，Anthropic「The components of agent memory」：固定的「怎么记」规则反而让强模型记得更差）；写到哪的兜底在 memory.write 里
  if (has("memory_write")) g.push("记忆是留给以后的你的：值得记的是主人说过的偏好和约定、试过管用 / 不管用的做法、查证过的结论、没做完的事；随时查得到的状态不用记。");
  if (has("memory_search")) g.push("涉及以前的事、约定、主人的偏好，拿不准先 memory_search 再答。");
  if (has("cron_add")) g.push("到点要做的事（提醒、「每天 / 每周 / 几点」做什么）用 cron_add 建定时任务，别口头答应了就算。");
  if (has("photo_schedule_add")) g.push("「每天几点拍一张看看」这类用 photo_schedule_add。");
  if (has("task_add")) g.push("又大又不急的活（改代码、整理资料、批量处理文件、写长文档），主人没说要马上做，就 task_add 记成待办，夜里静默时段做、早上汇报；主人说「现在就做」才当场做。");
  if (has("sessions_send")) g.push("别的 agent 更合适、或要问它 / 让它知道一件事，用 sessions_send（它在单独的对话里收，这次来回接得上；前情要写进消息）。");
  if (has("sessions_spawn")) g.push("一件能独立做完的事（查资料、整理、跑一段流程）不想占着这次对话，用 sessions_spawn 派到后台，做完结果会自动交回给你。");
  if (has("announce")) g.push("主人明确让你「跟家里说一声」时用 announce，平时回复不用它（系统会决定要不要播）。");
  if (has("set_presence")) g.push("主人说要出门 / 到家了，用 set_presence 记下在家状态。");
  if (has("read_file")) g.push("看、找、改文件用 read_file / search_files / list_files / edit_file / write_file，别用 exec 拼 cat、grep、sed、echo >。图片（照片、截图、渲染图）也用 read_file 看，别开浏览器。"
    + "改之前先读；改完看 edit_file 返回的那几行对不对，写进去的东西别只凭印象说「改好了」。"
    + "改代码 / 文本一律用 edit_file（Windows 换行、WSL 写法的 /mnt/c/… 路径它都认），别用 exec 跑自己写的 Python 补丁脚本去替换——换行、缩进差一点 assert 就失败，文件一个字没改。");
  if (has("exec")) g.push("exec 能在这台电脑上执行命令（跑脚本、装东西、调本机程序）；会删改文件、花钱、对外发东西的操作先跟主人确认。");
  if (has("external_task")) g.push("主人点名让某个外部编程 agent 做（「让 Codex 改一下」），或者是它那个项目里的改代码、跑测试、修 bug，用 external_task 交给它。指定时间或延时就填 when（22:30、+2h 或今晚），收到待办编号只表示排队，周期派活用 cron_add 的 worker。立即派活时，结果交回来后你看一眼再告诉主人，没做完就带上 session 让它接着做。");
  if (has("exec_jobs")) g.push("估计要跑一两分钟以上的命令用 exec 的 background=true 放到后台，先回复主人；跑完结果会作为新消息交回给你。");
  if (has("sessions_steer")) g.push("子任务还在跑时主人追加了要求、或者你发现交代错了，用 sessions_steer 直接告诉它，别等它做完再重派。");
  if (has("memory_tidy")) g.push("主人让你整理记忆 / 守则，或者你发现记忆、AGENTS / TOOLS / HEARTBEAT 里重复、过时的很多，用 memory_tidy（会备份、删掉的进归档），别自己用文件工具去大改这些文件。");
  if (has("read_ref")) g.push("看到截短的工具结果、摘要里的 #m 出处、近况里的 session:、记下的 task: / job: / a2a: 编号，要细节就 read_ref 按编号读原文，别重跑工具、别凭印象猜；只记得大概就用它的 query 在这个会话里搜，别的对话里说过的加 all_sessions=true。");
  if (has("skill_read")) g.push("<skills> 里有对口的技能就先 skill_read 读全文再照做。");
  return g.length ? `<how_to>\n${g.map((x) => `- ${x}`).join("\n")}\n</how_to>` : "";
}

export function buildSystemPrompt(o: SoulOpts): string {
  const ws = o.agent.workspace;
  const parts: string[] = [];
  const want = new Set(PROMPT_FILES.filter((f) => loadMode(o.scene, f) === "full"));
  const skipped: string[] = [];
  for (const f of PROMPT_FILES) {
    if (f === "daily") continue;
    const mode = loadMode(o.scene, f);
    // MEMORY.md 整篇加载时（heartbeat）去掉条目末尾的出处注释：那是给整理核对用的，放进提示里只占地方
    const t = mode ? (f === "MEMORY.md" ? stripProv(personaText(ws, f)) : personaText(ws, f)).trim() : "";
    if (t && mode === "full") parts.push(`<${f}>\n${clip(t, BUDGETS[f])}\n</${f}>`);
    else if (t) parts.push(`<${f} only="目录">\n${tocOf(f, t)}\n</${f}>`);
    if (t && (mode === "full" || mode === "toc")) {
      const n = Array.from(t).length;
      o.trace?.files.push({ name: f, mode, chars: n, clipped: mode === "full" && n > BUDGETS[f] });
    }
    else if (!mode && f !== "HEARTBEAT.md" && f !== "MEMORY.md" && personaText(ws, f).trim()) skipped.push(f);
  }
  // 今天和昨天的笔记：新会话也能接上最近发生的事
  if (want.has("daily")) {
    const notes = recentNotes(ws, o.scene, BUDGETS.daily);
    if (notes.text) parts.push(`<recent_notes>\n${notes.text}\n</recent_notes>`);
    if (o.trace) { o.trace.daily = notes.chars; o.trace.dailyTotal = notes.total; }
  }
  if (o.skills?.length) {
    parts.push("<skills>\n可用技能（需要时用 skill_read 读全文再照做；要跑的脚本用 exec 执行）：\n"
      + o.skills.map((s) => `- ${s.name}：${s.description}`).join("\n") + "\n</skills>");
  }
  if (o.tools) { const g = toolGuide(o.tools); if (g) parts.push(g); }
  if (o.peers?.length) {
    parts.push("<agents>\n你可以联系的其他 agent（sessions_send / sessions_spawn）：\n"
      + o.peers.map((p) => `- ${p.id}（${p.name}）`).join("\n") + "\n</agents>");
  }
  // 没加载的告诉她一声，需要时自己去读（群聊陌生人那边不提：她在那里本来就不该去翻主人的东西）
  if (o.scene !== "guest" && (skipped.length || !want.has("daily"))) {
    const list = [...skipped, ...(want.has("daily") ? [] : ["每日笔记（memory/）"])];
    parts.push(`<not_loaded>\n这次没加载：${list.join("、")}。用到时用 memory_get 读、memory_search 搜。\n</not_loaded>`);
  }
  // 长期记忆不在提示里：告诉她系统会按每句话自动附上相关的几条，不够再自己搜
  if (o.scene !== "guest" && !want.has("MEMORY.md") && fs.existsSync(path.join(ws, "MEMORY.md"))) {
    // 「常用」那节（整理按使用统计挪进来的）每轮都带着，不靠检索
    let pinned = "";
    try { pinned = pinnedOf(fs.readFileSync(path.join(ws, "MEMORY.md"), "utf8")); } catch { /* 读不到就不带 */ }
    if (pinned) pinned = Array.from(pinned).slice(0, PINNED_MAX).join("");
    if (o.trace && pinned) o.trace.pinned = Array.from(pinned).length;
    parts.push("<memory>\n长期记忆（MEMORY.md）不全文放在这里：系统会按主人每句话自动检索，相关的几条附在那条消息前的 [相关记忆] 里。"
      + "没附上不代表没有——涉及以前的事、约定、主人的偏好时，拿不准就 memory_search 搜一下再答（每日笔记只能这样查，文件名就是那天的日期，那是当时的情况、不一定是现在）。"
      + (pinned ? `\n常用的几条（经常用到，所以一直带着）：\n${pinned}` : "") + "\n</memory>");
  }
  if (o.trace) {
    o.trace.notLoaded = o.scene === "guest" ? [] : [...skipped, ...(want.has("daily") ? [] : ["daily"])];
    o.trace.skills = o.skills?.length ?? 0;
    o.trace.peers = o.peers?.length ?? 0;
    o.trace.summary = Array.from(o.summary ?? "").length;
  }
  if (o.summary) parts.push(`<earlier_conversation_summary>\n${o.summary}\n`
    + (o.tools?.includes("read_ref") && /#m\d+/.test(o.summary) ? "（括号里的 #m数字 是原话出处，要细节用 read_ref 读）\n" : "") + `</earlier_conversation_summary>`);
  for (const e of o.extra ?? []) if (e) parts.push(e);

  const ctx: string[] = [];
  const hint = CHANNEL_HINTS[o.voiceDelivery ? "device" : o.channel] ?? "";
  if (hint) ctx.push(hint.replace("{max}", String(o.agent.voice_max_chars)));
  if (o.voiceDelivery && o.channel !== "device") ctx.push("你的回复会被直接播报到设备上，只写要说的话本身。");
  ctx.push("每条用户消息前的 [时间…] 是系统自动附上的当时情况，不是用户说的话。");
  parts.push(`<context>\n${ctx.join("\n")}\n</context>`);
  return parts.join("\n\n");
}

/**
 * 每条用户消息前附的一行当时情况（时间、在家状态）。放在消息里而不是系统提示里：
 * 系统提示一变，服务商侧的前缀缓存就全部失效，而时间每分钟都在变。
 */
export function turnContext(localTime?: string, presence?: string): string {
  // 设备带了 X-Local-Time 就用设备的时间（与快捷指令口径一致）
  const d = parseLocalTime(localTime);
  const bits = [`时间 ${strftime("%Y-%m-%d %H:%M", d)} 周${"日一二三四五六"[d.getDay()]}`];
  if (presence) bits.push(`主人${presence}`);
  return `[${bits.join("｜")}]`;
}
