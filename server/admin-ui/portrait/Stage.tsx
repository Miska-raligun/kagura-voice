import {useEffect,useRef,useState} from "preact/hooks";
import type {Skin} from "../../src/appearance.ts";
import {sample,type Activity} from "../../src/visual/driver.ts";
export type StageProps={skin:Skin;src:(k:string)=>string;state:Activity;name:string};
export function Stage(p:StageProps){
 const {skin:s,state}=p;
 const ref=useRef<HTMLImageElement>(null);
 const still=p.src(s.portrait);
 const frame=p.src(s[state==="tool"||state==="approval"?"think":state==="recording"?"listen":state==="playing"?"speak":state==="sleep"?"idle":state]||s.portrait);
 const [bad,setBad]=useState("");
 const [reduce,setReduce]=useState(()=>typeof matchMedia!=="undefined"&&matchMedia("(prefers-reduced-motion: reduce)").matches);
 const sprite=s.motion && s.motion!=="static"&&!reduce&&s.closed&&frame===still;
 useEffect(()=>{
   if(!sprite||!ref.current)return;
   const img=ref.current;let stop=false,timer=0;
   const closed=new Image();closed.src=p.src(s.closed!);
   const tick=()=>{if(stop)return;
     if(!document.hidden&&img.offsetWidth)img.src=sample(performance.now(),state).eyeOpenL<.5?closed.src:still;
     timer=window.setTimeout(tick,48)};
   closed.decode().then(tick).catch(()=>{});
   return ()=>{stop=true;clearTimeout(timer);img.src=still};
 },[sprite,still,state,s.closed]);
 const url=frame===bad?still:frame;
 return <>{url && <img ref={ref} class="art" src={url} alt={p.name} onError={()=>setBad(url)}/>}
 {s.motion&&<button class="engine" title="切换减弱动效" onClick={()=>setReduce(!reduce)}>{sprite?"动态插画":"静态"}{reduce?" · 减弱":""}</button>}</>
}
