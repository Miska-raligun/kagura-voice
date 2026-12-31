import { it, expect } from "vitest";
import { Jobs } from "../src/visual/jobs.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
it("deduplicates confirmed jobs, retains partial results and ignores late responses", async () => {
  let calls = 0;
  const jobs = new Jobs(mkdtempSync(path.join(tmpdir(), "job-")), async (input) => {
    calls++;
    expect(Object.keys(input).sort()).toEqual(["confirmed", "model", "price", "prompt", "provider", "reference"]);
    if (input.prompt === "bad") throw Error("failure");
    return { image: "ok" };
  });
  const a = {
    generationId: randomUUID(),
    draftId: randomUUID(),
    price: "?",
    provider: "test",
    model: "test",
    confirmed: true,
    steps: [
      { slot: "listen" as const, prompt: "ok" },
      { slot: "think" as const, prompt: "bad" },
    ],
  };
  jobs.start(a);
  jobs.start(a);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toBe(2);
  expect(jobs.get(a.generationId).state).toBe("partial");
  expect(() => jobs.start({ ...a, price: "2" })).toThrow();
  a.generationId = randomUUID();
  jobs.start(a);
  jobs.cancel(a.generationId);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(jobs.get(a.generationId).steps[0].image).toBeUndefined();
  expect(calls).toBe(3);
});
