import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { generate } from "../skins.ts";
import { layers, type Layer } from "../appearance.ts";

type Input = Omit<Parameters<typeof generate>[0], "prompt"> & {
  draftId: string;
  generationId: string;
  steps: { slot: Layer; prompt: string }[];
};
type Step = { slot: Layer; prompt: string; image?: string; error?: string };
type Job = {
  draftId: string;
  generationId: string;
  digest: string;
  provider: string;
  model: string;
  price: string;
  steps: Step[];
  state: string;
};
const key = (id: string) => {
  if (typeof id !== "string" || !/^[-a-z0-9]{12,64}$/i.test(id)) throw Error("任务编号无效");
  return id;
};

export class Jobs {
  private active = new Set<string>();
  constructor(
    readonly dir: string,
    readonly run = generate,
  ) {}
  private file(id: string) {
    return path.join(this.dir, key(id) + ".json");
  }
  private save(j: Job) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = path.join(this.dir, randomUUID());
    fs.writeFileSync(tmp, JSON.stringify(j), { mode: 0o600 });
    fs.renameSync(tmp, this.file(j.generationId));
  }
  get(id: string) {
    const j: Job = JSON.parse(fs.readFileSync(this.file(id), "utf8"));
    if (["queued", "running"].includes(j.state) && !this.active.has(id)) {
      j.state = "interrupted";
      this.save(j);
    }
    return j;
  }
  cancel(id: string) {
    const j = this.get(id);
    if (["running", "queued"].includes(j.state)) {
      j.state = "cancelled";
      this.save(j);
    }
    return j;
  }
  start(data: Input) {
    const { draftId, generationId: id, steps, price, provider, model, reference, confirmed } = data;
    key(draftId);
    key(id);
    if (
      confirmed !== true ||
      !Array.isArray(steps) ||
      !steps.length ||
      steps.length > 7 ||
      new Set(steps.map((s) => s.slot)).size !== steps.length ||
      steps.some((s) => !layers.includes(s.slot) || typeof s.prompt !== "string" || s.prompt.length > 1600) ||
      [provider, price, model].some((s) => typeof s !== "string" || s.length > 500) ||
      (reference !== undefined &&
        (typeof reference !== "string" || reference.length > 2000000 || !reference.startsWith("/9j/")))
    )
      throw Error("请检查生成范围并重新确认");
    const digest = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    if (fs.existsSync(this.file(id))) {
      const job = this.get(id);
      if (job.digest !== digest) throw Error("生成编号已使用");
      return job;
    }
    if (this.active.size >= 2) throw Error("已有两个任务运行中");
    const j: Job = {
      draftId,
      generationId: id,
      steps: steps.map(({ slot, prompt }) => ({ slot, prompt })),
      price,
      provider,
      model,
      digest,
      state: "queued",
    };
    this.save(j);
    this.active.add(id);
    void this.process(j, reference)
      .catch((e) => console.error("appearance persistence", e))
      .finally(() => this.active.delete(id));
    return this.get(id);
  }
  private async process(j: Job, reference?: string) {
    j.state = "running";
    this.save(j);
    for (const s of j.steps) {
      try {
        const { image } = await this.run({
          provider: j.provider,
          model: j.model,
          price: j.price,
          prompt: s.prompt,
          confirmed: true,
          reference,
        });
        if (image.length > 8000000) throw Error("单图超过存储限制");
        s.image = image;
      } catch (e) {
        s.error = String(e).slice(0, 250);
      }
      if (this.get(j.generationId).state === "cancelled") return;
      this.save(j);
    }
    j.state = j.steps.every((s) => s.image)
      ? j.steps.some((s) => s.slot === "portrait")
        ? "awaiting_review"
        : "ready"
      : j.steps.some((s) => s.image)
        ? "partial"
        : "failed";
    this.save(j);
  }
}
