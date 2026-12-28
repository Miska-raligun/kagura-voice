// 看改动时逐行写意见：解析 git 的改动、意见钉在哪几行、攒成一条消息。只有纯函数，不碰 DOM（单测直接 import）
export interface DiffLine { text: string; kind: "h" | "k" | "a" | "d" | "c" | "n"; hunk: number; old?: number; now?: number }
/** code 是当时看到的那几行（带行首的 + / - / 空格）；改动变了以后靠它重新找位置 */
export interface Note { id: string; file: string; code: string[]; old?: [number, number]; now?: [number, number]; /** 里面有删掉的行 */ del?: boolean; text: string }

/** 按 @@ 里写的行数往下数，不看行首猜：删掉的「-- 注释」在改动里是「--- 注释」，和文件头长得一样 */
export function parsePatch(text: string): DiffLine[] {
  let hunk = -1, o = 0, n = 0, oLeft = 0, nLeft = 0;
  return text.split("\n").map((t): DiffLine => {
    if (oLeft > 0 || nLeft > 0) {
      if (t[0] === "+") { nLeft--; return { text: t, kind: "a", hunk, now: n++ }; }
      if (t[0] === "-") { oLeft--; return { text: t, kind: "d", hunk, old: o++ }; }
      if (t[0] === " " || t === "") { oLeft--; nLeft--; return { text: t, kind: "c", hunk, old: o++, now: n++ }; }
      if (t[0] === "\\") return { text: t, kind: "n", hunk };
      oLeft = nLeft = 0;                                                             // 太长被截断了
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(t);
    if (m) { hunk++; o = +m[1]; oLeft = +(m[2] ?? 1); n = +m[3]; nLeft = +(m[4] ?? 1); return { text: t, kind: "k", hunk }; }
    return { text: t, kind: t[0] === "\\" ? "n" : "h", hunk };
  });
}

/** 普通文字（她的回复）按行批注 */
export const parseText = (text: string): DiffLine[] => text.split("\n").map((t, i) => ({ text: t, kind: "c", hunk: 0, now: i + 1 }));

export const canNote = (l?: DiffLine) => !!l && (l.kind === "a" || l.kind === "d" || l.kind === "c");

/** 选区收在起点那一段里：跨段的行号不连着，说不清是哪几行 */
export function clampRange(lines: DiffLine[], from: number, to: number): [number, number] {
  let end = from;
  for (const step = to < from ? -1 : 1; end !== to; end += step) if (lines[end + step]?.hunk !== lines[from].hunk || lines[end + step].kind === "k" || lines[end + step].kind === "h") break;
  return from <= end ? [from, end] : [end, from];
}

const span = (xs: (number | undefined)[]): [number, number] | undefined => { const v = xs.filter((x) => x !== undefined); return v.length ? [v[0], v[v.length - 1]] : undefined; };
export function makeNote(id: string, file: string, lines: DiffLine[], [a, b]: [number, number], text: string): Note {
  const part = lines.slice(a, b + 1);
  return { id, file, code: part.map((l) => l.text), old: span(part.map((l) => l.old)), now: span(part.map((l) => l.now)), del: part.some((l) => l.kind === "d"), text: text.trim() };
}

/** 意见现在钉在哪几行；那段代码已经不在了就是 null。有几处一样的取离原来最近的 */
export function locate(lines: DiffLine[], n: Note): [number, number] | null {
  let best: [number, number] | null = null, far = Infinity;
  for (let i = 0; i + n.code.length <= lines.length; i++) {
    if (!canNote(lines[i]) || !n.code.every((c, k) => lines[i + k].text === c && lines[i + k].hunk === lines[i].hunk)) continue;
    const at = span(lines.slice(i, i + n.code.length).map((l) => (n.now ? l.now : l.old)))?.[0] ?? 0, d = Math.abs(at - (n.now ?? n.old ?? [0])[0]);
    if (d < far) { far = d; best = [i, i + n.code.length - 1]; }
  }
  return best;
}

const range = ([a, b]: [number, number]) => (a === b ? `第 ${a} 行` : `第 ${a}–${b} 行`);
export const where = (n: Note) => (n.now ? range(n.now) + (n.del ? "（连同你删掉的）" : "") : n.old ? `原来的${range(n.old)}（你删掉的）` : "");

const QUOTE = 12;
const DIFF_INTRO = (n: number) => `我看了你的改动，有 ${n} 条意见，一起处理。行号是我看的那一版的，对不上就按引用的代码找（+ 是你加的，- 是你删的）。`;
/** 待办、定时任务：回复和文件改动都能批注 */
export const RESULT_INTRO = (n: number) => `我看了你做的，有 ${n} 条意见，一起处理。行号是我看的那一版的，对不上就按引用的内容找（文件里 + 是你加的，- 是你删的）。`;
/** 攒的意见拼成一条消息 */
export function compose(notes: Note[], extra = "", intro = DIFF_INTRO): string {
  const sorted = [...notes].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : (a.now ?? a.old ?? [0])[0] - (b.now ?? b.old ?? [0])[0]));
  const items = sorted.map((n, i) => {
    const code = n.code.slice(0, QUOTE).map((c) => `| ${c.replace(/\r$/, "")}`);
    if (n.code.length > QUOTE) code.push(`| …（还有 ${n.code.length - QUOTE} 行）`);
    return `${i + 1}. ${n.file} ${where(n)}\n${code.join("\n")}\n意见：${n.text}`;
  });
  return [intro(notes.length),
    ...items, ...(extra.trim() ? [`另外：${extra.trim()}`] : []), "改完逐条说一下怎么处理的；不同意的不用硬改，说明原因。"].join("\n\n");
}
