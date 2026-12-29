import {Core} from "./Core.tsx";
import {useState} from "preact/hooks";
import {Btn,ask} from "../ui.tsx";
import {bind} from "./rig.ts";
import {validateRig,type Rig} from "../../src/visual/rig.ts";
import type {Skin} from "../../src/appearance.ts";
import {Stage} from "./Stage.tsx";
const keys=["left","right","mouth","neck"] as const;
const names=["左眼","右眼","嘴","颈部"];
const poses={"中性":{eyeOpenL:1,eyeOpenR:1},"闭眼":{eyeOpenL:0,eyeOpenR:0},"开口":{mouthOpen:1},"左转":{headX:-1,gazeX:-1},"右转":{headX:1,gazeX:1},"播放":{}};
export function Calibrate({skin:s,patch,src,id,onBake}:{onBake:(f:Record<string,string>)=>void;skin:Skin;patch:(a:Partial<Skin>)=>void;src:(s:string)=>string;id:string}){
 const [selected,select]=useState<typeof keys[number]>("left");
 const [history,record]=useState<Rig[]>([]),[redo,forward]=useState<Rig[]>([]);
 const [manual,edit]=useState(false),[zoom,scale]=useState(1);
 const [pose,setPose]=useState<keyof typeof poses>("播放");
 const r=s.rig,url=src(s.portrait);
 const update=(rig:Rig)=>{if(r)record([...history.slice(-24),r]);forward([]);patch({rig,motion:"rig2d"})};
 return <div class="calibrate">
 <div class="actions"><Btn disabled={!url} onClick={async()=>{
  if(r&&!await ask("重新检测会覆盖眼、嘴、颈部、局部开关和裁切，可撤销。继续？"))return;
  update(await bind(url));edit(false)
 }}>自动拆层与绑定</Btn>
 <Btn disabled={!url} onClick={()=>{if(!r)update({version:1,left:[.4,.3],right:[.6,.3],mouth:[.5,.38],neck:[.5,.47],width:.45,turn:.5,confidence:0,crop:[.5,.32,1],disabled:[]});edit(!manual)}}>{manual?"预览绑定":"手工校准"}</Btn>
 {r&&<>检测评分 {Math.round(100*r.confidence)}%
 <Btn disabled={!history.length} onClick={()=>{forward([r,...redo]);patch({rig:history.at(-1)});record(history.slice(0,-1))}}>撤销</Btn>
 <Btn disabled={!redo.length} onClick={()=>{record([...history,r]);patch({rig:redo[0]});forward(redo.slice(1))}}>重做</Btn></>}
 </div>
 {r&&<><div class="rig-grid">
 <div>{keys.map((k,i)=><div><Btn kind={k===selected?"primary":"ghost"} onClick={()=>{select(k);edit(true)}}>{names[i]}</Btn>
 {k!=="neck"&&<input type="checkbox" checked={!r.disabled.includes(k)} onChange={()=>update({...r,disabled:r.disabled.includes(k)?r.disabled.filter(x=>x!==k):[...r.disabled,k]})}/>}</div>)}</div>
 <div style={{maxHeight:410,overflow:"auto"}}><div class="rig-view" style={{width:manual?zoom*100+"%":"100%"}}>
 {manual?<div style={{position:"relative"}} onClick={e=>{
  const b=e.currentTarget.getBoundingClientRect();update({...r,[selected]:[(e.clientX-b.left)/b.width,(e.clientY-b.top)/b.height]});
 }}><img src={url} style={{display:"block",width:"100%"}}/>{keys.map((k,i)=><i style={{left:r[k][0]*100+"%",top:r[k][1]*100+"%"}}>{i+1}</i>)}</div>:
 <Stage id={id} skin={s} src={src} state="idle" name={s.name} override={poses[pose]}/>}</div></div>
 <div>
 <label>放大<input type="range" min="1" max="4" step=".2" value={zoom} onInput={e=>scale(+e.currentTarget.value)}/></label>
 <label>嘴宽<input type="range" min=".1" max=".9" step=".01" value={r.width} onChange={e=>update({...r,width:+e.currentTarget.value})}/></label>
 <label>转头幅度<input type="range" min="0" max="1" step=".05" value={r.turn} onChange={e=>update({...r,turn:+e.currentTarget.value})}/></label>
 <Btn onClick={()=>update({...r,right:[2*r.mouth[0]-r.left[0],r.left[1]]})}>镜像左眼</Btn>
 <Btn onClick={()=>{validateRig(r);edit(false)}}>检查锚点</Btn>
 </div></div>
 <div class="actions">{Object.keys(poses).map(k=><Btn small onClick={()=>{setPose(k as keyof typeof poses);edit(false)}}>{k}</Btn>)}</div>
 <Core onBake={onBake} key={JSON.stringify([r,s.scene])} s={s} src={src} update={update}/>
 </>}
 </div>
}
