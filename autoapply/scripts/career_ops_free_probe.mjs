// Standalone, synthetic-only OpenRouter qualification. No Career-Ops model override.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
const API="https://openrouter.ai/api/v1";
const zero=v=>(typeof v==="string" && /^0+(?:\.0+)?$/.test(v)) || v===0;
export function eligible(m){
 return typeof m?.id==="string" && m.id.endsWith(":free") &&
  m.architecture?.output_modalities?.includes("text") &&
  m.supported_parameters?.includes("response_format") &&
  zero(m.pricing?.prompt) && zero(m.pricing?.completion) &&
  Object.values(m.pricing).every(zero);
}
export function payload(m){
 if(!eligible(m)) throw Error("Non-free, unknown price or unsupported model");
 return {model:m.id,provider:{max_price:{prompt:0,completion:0},allow_fallbacks:false,require_parameters:true},
  max_tokens:2048,temperature:0,response_format:{type:"json_object"},
  messages:[{role:"system",content:"Map each question ID to exactly one fact ID from the supplied fictional profile. Never guess. Return only a JSON object mapping question IDs to fact IDs or null."},
  {role:"user",content:JSON.stringify({facts:{f1:4,f2:1200000,f3:1800000,f4:30},questions:{q1:"Total years of experience?",q2:"Current annual CTC in INR?",q3:"Expected annual CTC in INR?",q4:"Notice period in days?",q5:"Do you hold an AWS certification?"}})}]};
}
export function validate(response,model){
 if(![model,model.replace(/:free$/,'')].includes(response.model) || !zero(response.usage?.cost)) throw Error("Unexpected model or unknown/nonzero reported cost; stop");
 const answer=JSON.parse(response.choices[0].message.content);
 assert.deepEqual(answer,{q1:"f1",q2:"f2",q3:"f3",q4:"f4",q5:null});
 return answer;
}
export function retryDelay(headers,now=Date.now()){
 const raw=headers.get('retry-after');
 if(raw===null) return 60;
 const value=/^\d+$/.test(raw)?Number(raw):(Date.parse(raw)-now)/1000;
 return Number.isFinite(value)?Math.max(60,Math.min(86400,Math.ceil(value))):60;
}
export async function probe({key,modelId,statePath,fetcher=fetch,now=Date.now()}){
 if(!key) return {status:'blocked',reason:'missing_local_key',inference_requests:0};
 if(existsSync(statePath)){
  try{if(JSON.parse(readFileSync(statePath,'utf8')).retry_at>now)return {status:'blocked',reason:'cooldown_active',inference_requests:0};}
  catch{return {status:'blocked',reason:'invalid_cooldown_state',inference_requests:0};}
 }
 const catalog=await fetcher(API+'/models',{signal:AbortSignal.timeout(20000),redirect:'error'});
 if(!catalog.ok)return {status:'blocked',reason:'catalog_http',http_status:catalog.status,inference_requests:0};
 const free=(await catalog.json()).data.filter(eligible);
 const model=modelId?free.find(m=>m.id===modelId):free.find(m=>m.id.includes('gemma-4'))??free[0];
 if(!model)return {status:'blocked',reason:'no_eligible_model',inference_requests:0};
 const out=await fetcher(API+'/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify(payload(model)),signal:AbortSignal.timeout(45000),redirect:'error'});
 if(out.status===429){
  const delay=retryDelay(out.headers,now);mkdirSync(dirname(statePath),{recursive:true});
  writeFileSync(statePath,JSON.stringify({retry_at:now+delay*1000})+'\n',{mode:0o600});
  return {status:'blocked',reason:'rate_limited',http_status:429,model:model.id,retry_after_seconds:delay,inference_requests:1};
 }
 if(!out.ok)return {status:'blocked',reason:'inference_http',http_status:out.status,inference_requests:1};
 let response;
 try{
  response=await out.json();const mapping=validate(response,model.id);
  return {status:'passed',model:response.model,reported_cost:response.usage.cost,mapping,inference_requests:1};
 }catch{return {status:'blocked',reason:'response_validation_failed',inference_requests:1,
   requested_model:model.id,response_model:typeof response?.model==='string'?response.model:null,
   reported_cost:typeof response?.usage?.cost==='number'?response.usage.cost:null,
   finish_reason:response?.choices?.[0]?.finish_reason??null};}
}
async function main(){
const mode=process.argv[2]??"--catalog";
if(mode==="--self-test"){
 const model={id:"example/test:free",architecture:{output_modalities:["text"]},supported_parameters:["response_format"],pricing:{prompt:"0",completion:"0",request:"0"}};
 assert.equal(payload(model).provider.max_price.prompt,0);
 assert.throws(()=>payload({...model,id:"example/paid"}));
 assert.throws(()=>payload({...model,pricing:{...model.pricing,request:"0.001"}}));
 assert.throws(()=>payload({...model,pricing:{prompt:"0"}}));
 assert.throws(()=>validate({model:model.id,usage:{cost:1}},model.id));
 validate({model:model.id,usage:{cost:0},choices:[{message:{content:JSON.stringify({q1:"f1",q2:"f2",q3:"f3",q4:"f4",q5:null})}}]},model.id);
 console.log("6 offline cost-policy/answer assertions passed");
}else{
 if(!["--catalog","--live"].includes(mode)) throw Error("Use --catalog, --self-test or --live [dotenv-file]");
 if(mode==='--live'){
  let key=process.env.OPENROUTER_API_KEY;
  if(process.argv[3])key=parseEnv(readFileSync(process.argv[3],'utf8')).OPENROUTER_API_KEY;
  const result=await probe({key,modelId:process.argv[4],statePath:'private/career-ops-lab/openrouter-cooldown.json'});
  mkdirSync('private/career-ops-lab',{recursive:true});
  writeFileSync('private/career-ops-lab/latest-model-result.json',JSON.stringify(result,null,2)+'\n',{mode:0o600});
  console.log(JSON.stringify(result,null,2));process.exitCode=result.status==='passed'?0:2;return;
 }
 const res=await fetch(API+"/models",{signal:AbortSignal.timeout(20000),redirect:"error"});
 if(!res.ok) throw Error("Catalog HTTP "+res.status);
 const free=(await res.json()).data.filter(eligible);
 console.log(JSON.stringify({eligible_models:free.map(m=>m.id)},null,2));
}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
 main().catch(()=>{console.log(JSON.stringify({status:'blocked',reason:'network_or_input_failure'}));process.exitCode=2;});
}
