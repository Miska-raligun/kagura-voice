import {expect,it} from "vitest";
import {Director, sample} from "../src/visual/driver.ts";
import {validateSkin,preset} from "../src/appearance.ts";
it("no implicit animation; foreign sessions, duplicates and old completions ignored",()=>{
 expect(validateSkin(preset()).motion).toBeUndefined();
 const d=new Director("a","s");
 const e={agentId:"a",sessionKey:"s",source:"local",runId:"2",seq:2,type:"think"} as const;
 d.push(e,0);d.push({...e,sessionKey:"b",type:"speak",seq:3},1);
 d.push({...e,runId:"1",type:"end",seq:4},2);
 expect(d.at(140)).toBe("idle");expect(d.at(160)).toBe("think");
 d.push({...e,type:"end",seq:5},170);d.push(e,180);expect(d.at(300)).toBe("idle");
 expect(sample(300,"speak",42).mouthOpen).toBe(0);
 expect(sample(300,"speak",42)).toEqual(sample(300,"speak",42));
});
