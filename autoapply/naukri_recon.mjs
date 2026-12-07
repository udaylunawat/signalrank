import {allowedUrl} from './portal_observer.mjs';
import {uniquePostings} from './naukri.mjs';

const profileConfig='https://www.naukri.com/cloudgateway-ccs/inventory-management-services/v2/page/pagename/ni-desktop-profile';
export function observationRequest({url,method,navigation=false}={}){
 let parsed;try{parsed=new URL(url);}catch{return {allow:false,reason:'invalid_url'};}
 if(parsed.protocol!=='https:')return {allow:false,reason:'invalid_protocol'};
 if(!['GET','HEAD','OPTIONS','POST','PUT','PATCH','DELETE'].includes(method))return {allow:false,reason:'invalid_method'};
 if(parsed.username||parsed.password)return {allow:false,reason:'embedded_credentials'};
 if(navigation&&[...parsed.searchParams.keys()].some(key=>['showlb','regtoapply','regtos2j','redirectto'].includes(key.toLowerCase())))return {allow:false,reason:'application_trigger_or_redirect_query'};
 if(navigation&&!allowedUrl(url))return {allow:false,reason:'external_navigation'};
 if(/^\/myapply\/showAcp(?:\/|$)/i.test(parsed.pathname)||/^\/cloudgateway-workflow\/workflow-services\/apply-workflow(?:\/|$)/i.test(parsed.pathname))return {allow:false,reason:'application_workflow_endpoint'};
 if(/\/(?:apply|savejob|unsavejob|generate-otp|verify-mobile|saveEmail|resumeParser)(?:\/|$)/i.test(parsed.pathname))return {allow:false,reason:'side_effect_endpoint'};
 if(method==='POST'&&url===profileConfig)return {allow:true,reason:'observed_profile_configuration_read'};
 return ['GET','HEAD','OPTIONS'].includes(method)?{allow:true,reason:'read_method'}:{allow:false,reason:'unqualified_write_method'};
}

export function createObservationPolicy(){
 let configurationReadUsed=false;
 return request=>{
  const decision=observationRequest(request);
  if(decision.reason==='observed_profile_configuration_read'){
   if(configurationReadUsed)return {allow:false,reason:'profile_configuration_budget_exhausted'};
   configurationReadUsed=true;
  }
  return decision;
 };
}

export async function inspectQueue(urls,inspect,{limit=3}={}){
 if(!Number.isInteger(limit)||limit<1||limit>3)throw Error('Inspection limit must be between one and three');
 const unique=uniquePostings(urls),jobs=[];
 for(const job of unique.slice(0,limit)){
  try{jobs.push({...await inspect(job),...job});}
  catch(error){jobs.push({...job,status:'inspection_failed',reason:error.name??'Error'});}
 }
 return {discovered:unique.length,duplicate_or_invalid_links_removed:urls.length-unique.length,jobs};
}
