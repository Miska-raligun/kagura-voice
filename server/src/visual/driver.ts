export const modes=["static","auto","rig2d","sprites","cubism"] as const;
export type Mode=typeof modes[number];
export type Activity="idle"|"think"|"listen"|"speak"|"tool"|"recording"|"approval"|"sleep"|"playing";
export type Reaction="pet"|"poke"|"hold"|"shake"|"success"|"failure"|"wake";
type Event={agentId:string;sessionKey:string;runId:string;seq:number;source:string;type:Activity|"end"|"cancel"};
export class Director {
 private seq=new Map<string,number>();
 private run="";
 private since=0;
 private activity:Activity="idle";
 readonly agent:string;readonly session:string;
 constructor(agent:string,session:string){this.agent=agent;this.session=session}
 push(e:Event,t:number){
  if(e.agentId!==this.agent||e.sessionKey!==this.session||e.seq<=(this.seq.get(e.source)??-1))return;
  this.seq.set(e.source,e.seq);
  if(e.type==="end"||e.type==="cancel"){
   if(e.runId!==this.run)return;
   this.activity="idle";this.run="";return;
  }
  if(e.runId!==this.run||this.activity!==e.type)this.since=t;
  this.run=e.runId;this.activity=e.type;
 }
 at(t:number):Activity{return this.activity==="think"&&t-this.since<150?"idle":this.activity}
}
export const clamp=(x:number,min=-1,max=1)=>Math.min(max,Math.max(min,x));
export function sample(t:number,a:Activity,seed=17,voice=0,x=0,y=0,reaction?:Reaction,age=0){
 const period=3000+((Math.imul(seed,2654435761)>>>0)%4001);
 const b=t%period-(period-200);
 let eye=b<=0?1:b<65?1-b/65:b<100?0:(b-100)/100;
 const pulse=Math.sin(Math.PI*clamp(age/1100,0,1));
 const happy=reaction==="pet"||reaction==="success"||reaction==="hold";
 const shock=reaction==="poke"||reaction==="failure";
 if(happy)eye*=1-pulse;
 if(a==="sleep")eye=0;
 const gazeX=clamp(x+.06*Math.sin(t*.002)),gazeY=clamp(y+(a==="think"?-.48:a==="listen"?.46:0));
 return {gazeX,gazeY,headX:gazeX*.65,headY:gazeY*.55,headRoll:clamp(.06*Math.sin(t*.0016)+(a==="recording"?.42:0)+(reaction==="shake"?Math.sin(age*.024)*pulse:happy?pulse*.45:0)),
 eyeOpenL:eye,eyeOpenR:eye,browL:shock?pulse:0,browR:shock?pulse:0,
 mouthOpen:clamp(voice,0,1),smile:happy?pulse:a==="speak"?.4:0,breath:(1-Math.cos(t*Math.PI/2000))*.5,blush:happy?pulse:0,hairSwing:0,bodyLean:.15*Math.sin(t*.001)};
}
export type Pose=ReturnType<typeof sample>;

export class Envelope {
 peak=.05; level=0;
 update(rms:number,ms:number){
  this.peak=Math.max(.05,rms,this.peak*Math.exp(-ms/1200));
  const v=clamp((rms-.012)/(this.peak-.012),0,1);
  this.level+=(v-this.level)*(1-Math.exp(-ms/(v>this.level?35:100)));
  return this.level;
 }
 reset(){this.peak=.05;this.level=0}
}
