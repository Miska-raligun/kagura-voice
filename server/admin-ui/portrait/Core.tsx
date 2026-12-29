import {useState} from "preact/hooks";
import {Btn} from "../ui.tsx";
import {sample,type Reaction,type Activity} from "../../src/visual/driver.ts";
import {validateRig,type Rig} from "../../src/visual/rig.ts";
import {picture,surface,RigRenderer} from "./rig.ts";
import type {Skin} from "../../src/appearance.ts";

export type Frames=Record<string,string>;
export async function bake(url:string,scene:string,r:Rig){
 validateRig(r);
 const im=await picture(url),bg=scene?await picture(scene):null;
 const c=surface(320,240),gl=document.createElement("canvas");
 const [cx,cy,z]=r.crop,w=320/z,h=w*im.height/im.width;
 gl.width=Math.round(w);gl.height=Math.min(1536,Math.round(h));
 const model=new RigRenderer(gl,im,r);
 const frames:Frames={};
 try{
  let t=0;
  function take(key:string,a:Activity="idle",voice=0,reaction?:Reaction){
   const p=sample(0,a,17,voice,0,0,reaction,550);
   for(let i=0;i<20;i++)model.spring.advance(t+=1000/60,p.headRoll+p.headX);
   model.render(p,t);
   c.fillStyle="#efe9f5";c.fillRect(0,0,320,240);
   if(bg){const k=Math.max(320/bg.width,240/bg.height);c.drawImage(bg,(320-k*bg.width)/2,(240-k*bg.height)/2,k*bg.width,k*bg.height)}
   c.drawImage(gl,160-cx*w,116-cy*h,w,h);
   frames[key]=c.canvas.toDataURL("image/jpeg",.86).split(",")[1]
  }
  take("idle");take("blink","sleep");take("listen","recording");take("think","think");
  take("speak");take("half","playing",.5);take("open","playing",1);
  take("petted","idle",0,"pet");take("held","idle",0,"hold");take("poked","idle",0,"poke");take("shake","idle",0,"shake");
  return frames;
 }finally{model.dispose();gl.getContext("webgl2")?.getExtension("WEBGL_lose_context")?.loseContext()}
}
export function Core({s,src,update,onBake}:{s:Skin;src:(s:string)=>string;update:(r:Rig)=>void;onBake?:(f:Frames)=>void}){
 const r=s.rig!;
 const [frames,set]=useState<Frames>({}),[key,choose]=useState("idle");
 return <details><summary>CoreS3 · 320 × 240 · JPEG</summary>
 {["横向","纵向","视野"].map((name,i)=><label>{name}<input type="range" min={i===2?.25:0} max={i===2?3:1} step=".01" value={r.crop[i]} onChange={e=>{const crop=r.crop.slice() as Rig["crop"];crop[i]=+e.currentTarget.value;update({...r,crop})}}/></label>)}
 <Btn onClick={async()=>{const f=await bake(src(s.portrait),src(s.scene),r);set(f);onBake?.(f)}}>烘焙设备预览</Btn>
 {frames[key]&&<><div style={{position:"relative",width:320,color:"white",background:"#000"}}>
 <img width="320" height="240" alt="设备预览" src={"data:image/jpeg;base64,"+frames[key]}/>
 <span style={{position:"absolute",top:4,left:8,textShadow:"0 1px 2px black"}}>{s.name} · {key}　▂▃▅</span>
 <div style={{position:"absolute",bottom:4,width:"100%",background:"#0008",padding:10}}>聊天字幕安全区</div></div>
 {Object.keys(frames).map(k=><Btn small onClick={()=>choose(k)}>{k} {Math.ceil(atob(frames[k]).length/1024)}K</Btn>)}
 <p>去重后 {[...new Set(Object.values(frames))].reduce((n,f)=>n+atob(f).length,0)} 字节 · 固件未经实测，自动使用 JPEG</p></>}
 </details>
}
