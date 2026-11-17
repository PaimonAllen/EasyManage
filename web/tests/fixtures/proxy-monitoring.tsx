// Synthetic API state only; served by the private browser regression runner.
import React from "react";
import {createRoot} from "react-dom/client";
import ProxyAnalysis from "../../src/components/ProxyAnalysis";
import "../../src/styles.css";

const stamp=new Date().toISOString();
const profile=(id:string,name:string,enabled=true)=>({id,name,enabled,revision:1,source:"fixture",node_count:0,last_check:null,warnings:[]});
const state={
 monitoring:{enabled:true,local_enabled:true,default_enabled:true,revision:1,global_epoch:1,local_epoch:1},
 profiles:[profile("first","Fixture one"),profile("second","Fixture two")],
 providers:[],check_seconds:180,window_hours:24,core_available:false,checking:false,
 checking_profile_ids:[],score_busy:false,test_url:"https://fixture.invalid",round:null,
};
window.fixtureState=state;
window.fixtureCalls=[];
const original=window.fetch;
window.fetch=async(url,options={})=>{
 if(!String(url).startsWith("/api/v1/proxy-lab"))return original(url,options);
 const path=String(url).slice("/api/v1/proxy-lab".length),method=options.method??"GET";
 const body=options.body?JSON.parse(String(options.body)):null;
 window.fixtureCalls.push({path,method,body});
 const result=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{"Content-Type":"application/json"}});
 if(method==="GET"){
  if(!path)return result(state);
  if(path==="/sources")return result({sources:[]});
  if(path==="/local")return result({source:"local_network",enabled:state.monitoring.enabled&&state.monitoring.local_enabled,
   monitoring:state.monitoring,configured_enabled:state.monitoring.local_enabled,global_enabled:state.monitoring.enabled,
   operator_enabled:true,window_start:stamp,generated_at:stamp,check_seconds:180,retention_days:7,nodes:[],
   round:{started_at:null,finished_at:null,next_run_at:null,duration_ms:null,expected_sites:20,completed_sites:0,saved_sites:0,error:null}});
  if(path.startsWith("/profiles/"))return result({profile_id:path.split("/")[2],window_start:stamp,generated_at:stamp,slot_seconds:180,nodes:[]});
 }
 if(method==="PUT"){
  if(path==="/monitoring"||path==="/local/monitoring"){
   if(body.expected_revision!==state.monitoring.revision)return result({message:"检测开关已变化，请刷新后重试"},409);
   if(path==="/monitoring"){
    if(!body.confirmed)return result({message:"需要确认"},400);
    state.profiles.forEach(profile=>profile.enabled=body.enabled);
    state.monitoring.default_enabled=body.enabled;
    state.monitoring.global_epoch++;
   }
   state.monitoring.local_enabled=body.enabled;
   state.monitoring.local_epoch++;
  }else if(path.startsWith("/profiles/")){
   const target=state.profiles.find(profile=>profile.id===path.split("/")[2]);
   if(!target||body.expected_monitoring_revision!==state.monitoring.revision||body.expected_enabled!==target.enabled)return result({message:"检测开关已变化，请刷新后重试"},409);
   target.enabled=body.enabled;
  }else throw new Error("Unexpected fixture mutation");
  state.monitoring.enabled=state.monitoring.local_enabled||state.profiles.some(profile=>profile.enabled);
  state.monitoring.revision++;
  return result({monitoring:state.monitoring,profiles:state.profiles.map(({id,enabled})=>({id,enabled})),message:"Fixture monitoring saved"});
 }
 if(method==="POST"&&path==="/profiles"){
  const value=profile("uploaded-"+state.profiles.length,body.name,state.monitoring.default_enabled&&body.enable);
  state.profiles.push(value);state.monitoring.revision++;
  return result({id:value.id,enabled:value.enabled,message:"Fixture imported"});
 }
 throw new Error("Unexpected fixture request "+method+" "+path);
};
createRoot(document.getElementById("root")!).render(<ProxyAnalysis/>);
