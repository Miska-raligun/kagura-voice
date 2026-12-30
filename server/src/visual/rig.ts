import { clamp, type Pose } from "./driver.ts";
export type Point = [number, number];
export const planes = ["back", "fringe", "ornament"] as const;
export type Plane = (typeof planes)[number];
export type Stroke = { part: string; erase: boolean; radius: number; points: Point[] };
export interface Rig {
  planes?: Partial<Record<Plane, string>>;
  strokes?: Stroke[];
  feather?: number;
  locked?: string[];
  version: 1;
  left: Point;
  right: Point;
  mouth: Point;
  neck: Point;
  width: number;
  turn: number;
  confidence: number;
  crop: [number, number, number];
  disabled: string[];
}
export function validateRig(r: Rig): Rig {
  const point = (p: Point): Point => {
    if (!Array.isArray(p) || p.length !== 2 || p.some((x) => !Number.isFinite(x) || x < 0 || x > 1)) throw Error("锚点越界");
    return [p[0], p[1]];
  };
  const left = point(r.left),
    right = point(r.right),
    mouth = point(r.mouth),
    neck = point(r.neck);
  if (
    r.version !== 1 ||
    right[0] - left[0] < 0.055 ||
    right[0] - left[0] > 0.52 ||
    mouth[1] <= (left[1] + right[1]) / 2 ||
    neck[1] <= mouth[1]
  )
    throw Error("请检查双眼顺序、嘴和颈部");
  if (
    !Number.isFinite(r.width) ||
    r.width < 0.1 ||
    r.width > 0.92 ||
    !Number.isFinite(r.turn) ||
    r.turn < 0 ||
    r.turn > 1 ||
    !Number.isFinite(r.confidence)
  )
    throw Error("动作范围无效");
  const [x, y, z] = r.crop;
  point([x, y]);
  if (!Number.isFinite(z) || z < 0.25 || z > 4) throw Error("裁切比例无效");
  const extra: Partial<Rig> = {};
  if (r.planes) {
    extra.planes = {};
    for (const k of planes) {
      const h = r.planes[k];
      if (h !== undefined) {
        if (typeof h !== "string" || !/^[a-f0-9]{64}$/.test(h)) throw Error("图层摘要无效");
        extra.planes[k] = h;
      }
    }
  }
  if (r.locked) extra.locked = ["left", "right", "mouth", "neck"].filter((k) => r.locked!.includes(k));
  if (r.feather !== undefined) {
    if (!Number.isFinite(r.feather) || r.feather < 0 || r.feather > 1) throw Error("羽化范围无效");
    extra.feather = r.feather;
  }
  if (r.strokes) {
    if (!Array.isArray(r.strokes) || r.strokes.length > 48) throw Error("最多 48 笔");
    extra.strokes = r.strokes.map((v) => {
      if (
        !["left", "right", "mouth"].includes(v.part) ||
        !Array.isArray(v.points) ||
        v.points.length > 96 ||
        !Number.isFinite(v.radius) ||
        v.radius < 0.001 ||
        v.radius > 0.08
      )
        throw Error("遮罩笔画无效");
      return { part: v.part, radius: v.radius, erase: !!v.erase, points: v.points.map(point) };
    });
  }
  return {
    ...extra,
    version: 1,
    left,
    right,
    mouth,
    neck,
    width: r.width,
    turn: r.turn,
    confidence: clamp(r.confidence, 0, 1),
    crop: [x, y, z],
    disabled: ["left", "right", "mouth", "hair"].filter((k) => r.disabled.includes(k)),
  };
}
// 在固定分析分辨率寻找有深色睫毛、彩色虹膜和下方肤色的成对区域。拒绝低对比度、透明和单眼。
export function detect(d: Uint8ClampedArray | Uint8Array): Rig {
  if (d.length !== 320 * 480 * 4) throw Error("需要 320×480 分析图");
  const skin = (x: number, y: number) => {
    const i = 4 * (Math.round(y) * 320 + Math.round(x));
    return d[i + 3] > 160 &&
      d[i] > 181 &&
      d[i + 1] > 103 &&
      d[i + 1] < 248 &&
      d[i] > d[i + 1] + 8 &&
      d[i + 2] > 80 &&
      d[i + 2] < 247
      ? 1
      : 0;
  };
  const dark = (x: number, y: number) => {
    const i = 4 * (Math.round(y) * 320 + Math.round(x));
    return d[i + 3] > 180 ? clamp((155 - (d[i] + 2 * d[i + 1] + d[i + 2]) / 4) / 100, 0, 1) : 0;
  };
  const candidates: { x: number; y: number; score: number }[] = [];
  for (let y = 70; y < 248; y += 2)
    for (let x = 45; x < 276; x += 2) {
      if (!dark(x, y)) continue;
      let score = 0;
      for (let j = -9; j <= 9; j += 3) {
        score +=
          dark(x + j, y - 4) +
          0.65 * dark(x + j, y - 2) +
          0.65 * dark(x + j, y) +
          0.9 * skin(x + j, y + 12) +
          0.6 * skin(x + j, y + 18) -
          dark(x + j, y + 9);
      }
      if (score > 13) candidates.push({ x, y, score });
    }
  candidates.sort((a, b) => b.score - a.score);
  let best = 0,
    l = 0,
    r = 0;
  const top = candidates.slice(0, 500);
  for (const [i, a] of top.entries())
    for (const [j, b] of top.entries()) {
      const dx = b.x - a.x,
        dy = b.y - a.y;
      if (dx < 32 || dx > 91 || Math.abs(dy) > dx * 0.57) continue;
      let score = a.score + b.score - Math.abs(dx - 48) * 0.12 - Math.abs((a.x + b.x) / 2 - 160) * 0.055;
      for (let u = 0.25; u <= 0.76; u += 0.125)
        for (let v = 0.04; v < 0.55; v += 0.11) score += 0.52 * skin(a.x + u * dx - v * dy, a.y + u * dy + v * dx);
      if (score > best) {
        best = score;
        l = i;
        r = j;
      }
    }
  if (best < 43) throw Error("双眼或脸部被遮挡，请手动标记");
  const a = top[l],
    b = top[r],
    dx = b.x - a.x,
    dy = b.y - a.y;
  const pos = (u: number, v: number): Point => [(a.x + dx * u - dy * v) / 320, (a.y + dy * u + dx * v) / 480];
  let value = -Infinity,
    mouth = pos(0.5, 0.62);
  for (let v = 0.45; v < 0.88; v += 0.02)
    for (let u = 0.29; u <= 0.71; u += 0.02) {
      let sum = -Math.abs(u - 0.5) * 25 - Math.abs(v - 0.62) * 15;
      for (let j = -0.14; j < 0.15; j += 0.035) {
        const [x, y] = pos(u + j, v);
        const i = 4 * (Math.round(480 * y) * 320 + Math.round(320 * x));
        sum += (d[i] - d[i + 1]) / 32 + dark(x * 320, y * 480) + skin(x * 320, y * 480 + 5);
      }
      if (sum > value) {
        value = sum;
        mouth = pos(u, v);
      }
    }
  return validateRig({
    version: 1,
    left: pos(0, 0),
    right: pos(1, 0),
    mouth,
    neck: pos(0.5, 1.33),
    width: 0.46,
    turn: 0.55,
    confidence: Math.min(1, best / 60),
    crop: [(a.x + b.x) / 640, (a.y + b.y) / 960, 0.93],
    disabled: value < 12 || Math.abs(a.y - b.y) > 0.5 * (b.x - a.x) ? ["mouth"] : [],
  });
}
export class Spring {
  t = -1;
  speed = 0;
  x = 0;
  prev = 0;
  advance(now: number, target: number) {
    if (this.t < 0 || now - this.t > 150 || now < this.t) {
      this.t = now;
      this.prev = target;
      this.speed = this.x = 0;
    }
    for (let i = 0; i < 8 && this.t + 1000 / 60 <= now; i++) {
      this.speed = clamp(this.speed + ((this.prev - target) * 150 - this.x * 45 - this.speed * 8) / 60, -4, 4);
      this.x = clamp(this.x + this.speed / 60);
      this.prev = target;
      this.t += 1000 / 60;
    }
    return this.x;
  }
}
// Skin the torso from the waist up. The head rides on the shoulders and
// pivots at the neck. In a separated scene the head contour can move freely.
export function weights(r: Rig, x: number, y: number, fringe = false, aspect = 2/3, separated = false) {
  const [nx, ny] = r.neck, dx = x - nx, dy = y - ny;
  const span = r.right[0] - r.left[0];
  const smooth = (n: number) => {
    const u = clamp(n, 0, 1);
    return u*u*(3 - 2*u);
  };
  const width = span * aspect;
  const edge = separated ? 1 : smooth(2.6 - Math.abs(dx) / span);
  const pin = separated ? 1 : smooth(Math.min(x,1-x,y,1-y)*8);
  const head = smooth(0.82 - dy / width) * edge;
  const body = smooth(1 - Math.max(0, dy) / Math.max(0.1, 0.94-ny)) * edge;
  const tip = r.disabled.includes("hair") ? 0 :
    smooth((y - r.left[1]) / width) * smooth(Math.abs(dx) / span - 0.52) * edge;
  const roll = pin * head * r.turn * (separated ? 0.105 : 0.06);
  const brow = (eye: Point) => {
    const u = (x - eye[0]) / (span * 0.34), v = (y - eye[1] + 0.19 * span) / (span * 0.11);
    return Math.max(0, 1 - u * u - v * v);
  };
  const lift = -pin * width * 0.032;
  // Coefficients for the X and Y dot products in the vertex shader.
  return [
    -dy * roll / aspect, pin * head * span * 0.095 * r.turn,
    pin * tip * 0.012 + (fringe ? 0.024 * smooth((y - r.left[1] + 0.13) / 0.4) : 0),
    pin * body * (separated ? 0.035 : 0.016),
    dx * roll * aspect, pin * head * width * 0.095 * r.turn, -pin * body * 0.005,
    lift * brow(r.left), lift * brow(r.right),
  ];
}

export function deform(r: Rig, p: Pose, x: number, y: number, aspect = 2/3, separated = false): Point {
  const w = weights(r, x, y, false, aspect, separated);
  return [
    x + w[0]*p.headRoll + w[1]*p.headX + w[2]*p.hairSwing + w[3]*p.bodyLean,
    y + w[4]*p.headRoll + w[5]*p.headY + w[6]*p.breath + w[7]*p.browL + w[8]*p.browR,
  ];
}
