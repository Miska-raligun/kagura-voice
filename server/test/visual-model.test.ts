import { it, expect } from "vitest";
import { zip } from "../src/util/zip.ts";
import { inspectModel } from "../src/visual/model.ts";
it("rejects code, linked, remote and incomplete models without running an SDK", () => {
  const bundle = (name: string) => zip([{ name, data: Buffer.from("{}") }]);
  for (const bad of ["../t.png", "t.js", "test.model3.json", "a\\b.png"]) expect(() => inspectModel(bundle(bad))).toThrow();
  const linked = bundle("model.model3.json");
  linked.writeUInt16LE(0xa000, linked.indexOf(Buffer.from("504b0102", "hex")) + 40);
  expect(() => inspectModel(linked)).toThrow(/链接/);
  expect(() =>
    inspectModel(
      zip([
        { name: "test.model3.json", data: Buffer.from('{"FileReferences":{"Motions":[{"File":"https://example.org"}]}}') },
      ]),
    ),
  ).toThrow();
});
