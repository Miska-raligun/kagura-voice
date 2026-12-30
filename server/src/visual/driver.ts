export const modes = ["static", "auto", "rig2d", "sprites", "cubism"] as const;
export type Mode = (typeof modes)[number];
export type Activity = "idle" | "think" | "listen" | "speak" | "tool" | "recording" | "approval" | "sleep" | "playing";
export type Reaction = "pet" | "poke" | "hold" | "shake" | "success" | "failure" | "wake";
type Event = {
  agentId: string;
  sessionKey: string;
  runId: string;
  seq: number;
  source: string;
  type: Activity | "end" | "cancel";
};
export class Director {
  private seq = new Map<string, number>();
  private run = "";
  private since = 0;
  private activity: Activity = "idle";
  readonly agent: string;
  readonly session: string;
  constructor(agent: string, session: string) {
    this.agent = agent;
    this.session = session;
  }
  push(e: Event, t: number) {
    if (e.agentId !== this.agent || e.sessionKey !== this.session || e.seq <= (this.seq.get(e.source) ?? -1)) return;
    this.seq.set(e.source, e.seq);
    if (e.type === "end" || e.type === "cancel") {
      if (e.runId !== this.run) return;
      this.activity = "idle";
      this.run = "";
      return;
    }
    if (e.runId !== this.run || this.activity !== e.type) this.since = t;
    this.run = e.runId;
    this.activity = e.type;
  }
  at(t: number): Activity {
    return this.activity === "think" && t - this.since < 150 ? "idle" : this.activity;
  }
}
export const clamp = (x: number, min = -1, max = 1) => Math.min(max, Math.max(min, x));
export function sample(t: number, a: Activity, seed = 17, voice = 0, x = 0, y = 0, reaction?: Reaction, age = 0) {
  const period = 3000 + ((Math.imul(seed, 2654435761) >>> 0) % 4001);
  const b = (t % period) - (period - 200);
  let eye = b <= 0 ? 1 : b < 65 ? 1 - b / 65 : b < 100 ? 0 : (b - 100) / 100;
  const pulse = Math.sin(Math.PI * clamp(age / 1100, 0, 1));
  const happy = reaction === "pet" || reaction === "success" || reaction === "hold";
  const shock = reaction === "poke" || reaction === "failure";
  if (happy) eye *= 1 - pulse * (reaction === "hold" ? 0.46 : 1);
  if (a === "sleep") eye = 0;
  const listening = a === "recording" || a === "listen";
  const thinking = a === "think";
  const answering = a === "speak" || a === "playing";
  const focused = a === "tool" || a === "approval";
  const gazeX = clamp(x * (thinking ? 0.4 : 1) + (thinking ? 0.52 : 0.07 * Math.sin(t * 0.002)));
  const gazeY = clamp(y * 0.75 + (focused ? -0.32 : thinking ? -0.65 : listening ? 0.53 : 0));
  const tilt = listening ? 0.62 : thinking ? -0.55 : focused ? -0.18 : answering ? 0.22 : 0;
  const smile = happy ? pulse : shock ? -pulse : answering ? 0.88 : listening ? 0.32 : thinking ? -0.55 : focused ? -0.34 : 0;
  const brow = shock ? pulse : focused ? -0.8 : listening ? 0.65 : answering ? 0.35 : 0;
  eye *= thinking ? 0.75 : focused ? 0.8 : answering ? 0.87 : 1;
  return {
    gazeX, gazeY,
    headX: gazeX * 0.84,
    headY: clamp(gazeY * 0.75 + (answering ? 0.28 * Math.sin(t * 0.005) : shock ? -pulse * 0.6 : 0)),
    headRoll: clamp(tilt + 0.10 * Math.sin(t * 0.0016) + x * 0.23 +
      (reaction === "shake" ? Math.sin(age * 0.024) * pulse : reaction === "hold" ? -pulse * 0.42 : happy ? pulse * 0.68 : 0)),
    eyeOpenL: eye,
    eyeOpenR: eye,
    browL: thinking ? -0.45 : brow,
    browR: thinking ? 0.85 : brow,
    mouthOpen: clamp(voice, 0, 1),
    smile,
    breath: (1 - Math.cos((t * Math.PI) / 2000)) * 0.5,
    blush: happy ? pulse : answering ? 0.55 : 0,
    hairSwing: 0,
    bodyLean: clamp(0.13 * Math.sin(t * 0.001) + tilt * 0.42 + gazeX * 0.48 + (happy ? pulse * 0.26 : 0)),
  };
}
export type Pose = ReturnType<typeof sample>;

export class Envelope {
  peak = 0.05;
  level = 0;
  update(rms: number, ms: number) {
    this.peak = Math.max(0.05, rms, this.peak * Math.exp(-ms / 1200));
    const v = clamp((rms - 0.012) / (this.peak - 0.012), 0, 1);
    this.level += (v - this.level) * (1 - Math.exp(-ms / (v > this.level ? 35 : 100)));
    return this.level;
  }
  reset() {
    this.peak = 0.05;
    this.level = 0;
  }
}
