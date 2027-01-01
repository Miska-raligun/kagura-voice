import { it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policy, saveCharge, readCharge, chargeSamples } from "../src/charge.ts";

it("validates bands, isolates devices and keeps a stable revision", () => {
  const dir = mkdtempSync(join(tmpdir(), "charge-"));
  try {
    expect(policy({mode:"custom",low:85,high:89})).toBeNull();
    expect(policy({mode:"custom",low:60,high:101})).toBeNull();
    expect(policy({mode:"desk",low:0})).toEqual({mode:"desk",low:60,high:80});
    expect(saveCharge(dir,"../bad",{mode:"desk"},false)).toBeNull();
    const p = saveCharge(dir,"dev",{mode:"protect"},true)!;
    expect(readCharge(dir,"dev")).toMatchObject({rev:p.rev,low:80,high:90,once:true});
    expect(readCharge(dir,"Dev")).toBeNull();
    expect(chargeSamples("dev",{bat:82,charge:{v:1,mv:4050}}).at(-1)?.bat).toBe(82);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});
