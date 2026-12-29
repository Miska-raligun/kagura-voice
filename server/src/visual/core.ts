import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {decode} from "jpeg-js";
import type {Skin} from "../appearance.ts";
export const sha=(b:Buffer|string)=>createHash("sha256").update(b).digest("hex");
export const coreKey=(s:Skin)=>sha(JSON.stringify([1,s.portrait,s.scene,s.rig]));
const names=["idle","blink","listen","think","speak","half","open","petted","held","poked","shake"];
export type Core={manifestHash:string;bytes:number;key:string};
export function compile(dir:string,s:Skin,frames:Record<string,string>):Core{
 const files:Record<string,[string,number,number]>={};
 const seen=new Set<string>();let bytes=0;
 if(!frames.idle||Object.keys(frames).length>names.length)throw Error("缺待机或帧数过多");
 for(const [k,v] of Object.entries(frames)){
  if(!names.includes(k)||typeof v!=="string"||v.length>135000)throw Error("非法动作帧");
  const buf=Buffer.from(v,"base64"),hash=sha(buf);
  files[k]=[hash,buf.length,k==="idle"?4000:k==="blink"?140:800];
  if(seen.has(hash))continue;
  const im=decode(buf,{maxResolutionInMP:.08,maxMemoryUsageInMB:10,tolerantDecoding:false});
  if(im.width!==320||im.height!==240||buf.readUInt16BE(buf.length-2)!==0xffd9)throw Error("需要 320×240 JPEG");
  bytes+=buf.length;seen.add(hash);fs.writeFileSync(path.join(dir,hash),buf);
 }
 const body=JSON.stringify({profile:"jpeg-320x240-v1",files});
 const manifestHash=sha(body);fs.writeFileSync(path.join(dir,manifestHash+".json"),body);
 return {manifestHash,bytes,key:coreKey(s)};
}
export function rgb565(data:Uint8Array,be=false){
 if(data.length%4||data.length>320*240*4)throw Error("RGBA");
 const raw=Buffer.alloc(data.length/2);
 for(let i=0;i<data.length;i+=4){
 const v=((data[i]>>3)<<11)|((data[i+1]>>2)<<5)|(data[i+2]>>3);
 if(be)raw.writeUInt16BE(v,i/2);else raw.writeUInt16LE(v,i/2)
 }
 return raw
}
export function validateRect(r:{x:number;y:number;w:number;h:number;stride:number;offset:number;length:number;durationMs:number;format:string},raw:Uint8Array){
 const {x,y,w,h,stride,offset,length,durationMs,format}=r;
 if(![x,y,w,h,stride,offset,length,durationMs].every(Number.isSafeInteger)||x<0||y<0||w<=0||h<=0||x+w>320||y+h>240||
 stride!==w*2||offset!==0||length!==stride*h||raw.length!==length||durationMs<30||durationMs>60000||!["rgb565le","rgb565be"].includes(format))throw Error("RGB565 帧无效");
}
