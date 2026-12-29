import {clamp,type Pose} from "./driver.ts";
export type Point=[number,number];
export interface Rig { version:1; left:Point; right:Point; mouth:Point; neck:Point; width:number; turn:number; confidence:number; crop:[number,number,number]; disabled:string[] }
export function validateRig(r:Rig):Rig{
 const point=(p:Point):Point=>{
  if(!Array.isArray(p)||p.length!==2||p.some(x=>!Number.isFinite(x)||x<0||x>1))throw Error("锚点越界");
  return [p[0],p[1]];
 };
 const left=point(r.left),right=point(r.right),mouth=point(r.mouth),neck=point(r.neck);
 if(r.version!==1||right[0]-left[0]<.055||right[0]-left[0]>.52||mouth[1]<=(left[1]+right[1])/2||neck[1]<=mouth[1])throw Error("请检查双眼顺序、嘴和颈部");
 if(!Number.isFinite(r.width)||r.width<.1||r.width>.92||!Number.isFinite(r.turn)||r.turn<0||r.turn>1||!Number.isFinite(r.confidence))throw Error("动作范围无效");
 const [x,y,z]=r.crop;
 point([x,y]);if(!Number.isFinite(z)||z<.25||z>4)throw Error("裁切比例无效");
 return {version:1,left,right,mouth,neck,width:r.width,turn:r.turn,confidence:clamp(r.confidence,0,1),crop:[x,y,z],disabled:["left","right","mouth","hair"].filter(k=>r.disabled.includes(k))};
}
// 在固定分析分辨率寻找有深色睫毛、彩色虹膜和下方肤色的成对区域。拒绝低对比度、透明和单眼。
export function detect(d:Uint8ClampedArray|Uint8Array):Rig{
 if(d.length!==320*480*4)throw Error("需要 320×480 分析图");
 const skin=(x:number,y:number)=>{
  const i=4*(Math.round(y)*320+Math.round(x));
  return d[i+3]>160&&d[i]>181&&d[i+1]>103&&d[i+1]<248&&d[i]>d[i+1]+8&&d[i+2]>80&&d[i+2]<247?1:0
 };
 const dark=(x:number,y:number)=>{
  const i=4*(Math.round(y)*320+Math.round(x));
  return d[i+3]>180?clamp((155-(d[i]+2*d[i+1]+d[i+2])/4)/100,0,1):0
 };
 const candidates:{x:number;y:number;score:number}[]=[];
 for(let y=70;y<248;y+=2)for(let x=45;x<276;x+=2){
  if(!dark(x,y))continue;
  let score=0;
  for(let j=-9;j<=9;j+=3){
   score+=dark(x+j,y-4)+.65*dark(x+j,y-2)+.65*dark(x+j,y)+.9*skin(x+j,y+12)+.6*skin(x+j,y+18)-dark(x+j,y+9);
  }
  if(score>13)candidates.push({x,y,score});
 }
 candidates.sort((a,b)=>b.score-a.score);
 let best=0,l=0,r=0;
 const top=candidates.slice(0,500);
 for(const [i,a] of top.entries())for(const [j,b] of top.entries()){
  const dx=b.x-a.x,dy=b.y-a.y;
  if(dx<32||dx>91||Math.abs(dy)>dx*.57)continue;
  let score=a.score+b.score-Math.abs(dx-48)*.12-Math.abs((a.x+b.x)/2-160)*.055;
  for(let u=.25;u<=.76;u+=.125)for(let v=.04;v<.55;v+=.11)score+=.52*skin(a.x+u*dx-v*dy,a.y+u*dy+v*dx);
  if(score>best){best=score;l=i;r=j}
 }
 if(best<43)throw Error("双眼或脸部被遮挡，请手动标记");
 const a=top[l],b=top[r],dx=b.x-a.x,dy=b.y-a.y;
 const pos=(u:number,v:number):Point=>[(a.x+dx*u-dy*v)/320,(a.y+dy*u+dx*v)/480];
 let value=-Infinity, mouth=pos(.5,.62);
 for(let v=.45;v<.88;v+=.02)for(let u=.29;u<=.71;u+=.02){
   let sum=-Math.abs(u-.5)*25-Math.abs(v-.62)*15;
   for(let j=-.14;j<.15;j+=.035){
    const [x,y]=pos(u+j,v);
    const i=4*(Math.round(480*y)*320+Math.round(320*x));
    sum+=(d[i]-d[i+1])/32+dark(x*320,y*480)+skin(x*320,y*480+5);
   }
   if(sum>value){value=sum;mouth=pos(u,v)}
 }
 return validateRig({version:1,left:pos(0,0),right:pos(1,0),mouth,neck:pos(.5,1.33),width:.46,turn:.55,
 confidence:Math.min(1,best/60),crop:[(a.x+b.x)/640,(a.y+b.y)/960,.93],disabled:value<12||Math.abs(a.y-b.y)>.5*(b.x-a.x)?["mouth"]:[]});
}
export class Spring {
 t=-1; speed=0; x=0; prev=0;
 advance(now:number,target:number){
  if(this.t<0||now-this.t>150||now<this.t){this.t=now;this.prev=target;this.speed=this.x=0}
  for(let i=0;i<8&&this.t+1000/60<=now;i++){
   this.speed=clamp(this.speed+((this.prev-target)*150-this.x*45-this.speed*8)/60,-4,4);
   this.x=clamp(this.x+this.speed/60);this.prev=target;this.t+=1000/60;
  }return this.x
 }
}
export function deform(r:Rig,p:Pose,x:number,y:number):Point{
 const [nx,ny]=r.neck,dx=x-nx,dy=y-ny,span=r.right[0]-r.left[0];
 const face=clamp((ny-y)/(span*.44)+.35,0,1), edge=clamp(2.35-Math.abs(dx)/span,0,1);
 const head=face*edge,body=clamp(1-Math.abs(dy-span*.42)/(span*1.3),0,1)*edge;
 const tip=r.disabled.includes("hair")?0:clamp((y-r.left[1])/span,0,1)*clamp(Math.abs(dx)/span-.45,0,1)*edge;
 const roll=p.headRoll*r.turn*.12;
 return [x+head*(-dy*roll*1.5+span*.085*p.headX*r.turn)+tip*p.hairSwing*.02+body*p.bodyLean*.012,
 y+head*(dx*roll*.66+span*.04*p.headY*r.turn)-p.breath*body*.004];
}
