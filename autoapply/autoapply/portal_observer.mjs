// Browser-visible structure only. Never capture request headers, cookies or bodies.
import {createHash} from 'node:crypto';
import {protectedField} from './generic_autofill.mjs';
import {inspectSplitRadioGroups} from './radio_group_inspection.mjs';
export const categories={
 candidate_name:'The candidate full name.',email:'An email address controlled by the candidate.',
 new_password:'A new secret credential; user entry required.',mobile:'A mobile telephone number; verification may be required.',
 otp:'A one-time email or SMS verification code.',work_status:'An explicit experienced/fresher selection.',
 experience:'Verified employment experience, with the requested units.',notice_period:'Verified notice period, with the requested units.',
 compensation:'Salary/CTC expectations or history; requires explicit candidate review.',resume_file:'A reviewed candidate resume artifact.',
 consent:'A contractual/privacy/consent decision requiring review.',
 navigation:'Ordinary read-only navigation or opening a panel.',job_search:'A job search query or filter.',
 login:'Authentication, including password/OTP/SSO.',verification_request:'Send or resend a verification code.',
 registration:'Create or register an account; may accept terms.',
 possible_application_submission:'Apply, submit or send an employment application; may be final.',
 profile_update:'Create or modify stored candidate profile information.',notification_preference:'Opt in/out of messages, alerts or following a company.'
};
export function allowedUrl(raw){
 try{const u=new URL(raw);return u.protocol==='https:'&&!u.username&&!u.password&&['www.naukri.com','naukri.com','login.naukri.com'].includes(u.hostname)&&![...u.searchParams.keys()].some(key=>['showlb','regtoapply','regtos2j','redirectto'].includes(key.toLowerCase()));}catch{return false;}
}
export function cleanEndpoint(raw){
 try{const u=new URL(raw);if(!['http:','https:'].includes(u.protocol))return '[non-http-url]';return u.origin+u.pathname.split('/').map(s=>/^[a-f0-9]{20,}$/i.test(s)||/^\d{7,}$/.test(s)?'[id]':s).join('/');}catch{return '[invalid-url]';}
}
export function schemaOnly(value,depth=0){
 if(value===null)return 'null';if(depth>3)return Array.isArray(value)?'array':typeof value;
 if(Array.isArray(value))return value.length?[schemaOnly(value[0],depth+1)]:[];
 if(typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,40).map(([k,v])=>[k,schemaOnly(v,depth+1)]));
 return typeof value;
}
export function safeFields(form){return form.fields.map(({id,type,label,required,options,maxLength,combobox})=>({id,type,label,required,options,maxLength,combobox}));}
export function actionPolicy(control,modelCategory){
 const text=String(control.label??'').trim();const role=control.type;
 if(role==='password'||modelCategory==='new_password')return {action:'manual_credential_entry',can_execute:false};
 if(/\b(apply|submit|register|save|upload|send|verify|follow|accept|agree|enable|delete)\b/i.test(text))return {action:'review_side_effect',can_execute:false};
 if(['possible_application_submission','registration','consent','profile_update','resume_file','verification_request','notification_preference','otp','compensation'].includes(modelCategory))return {action:'review_side_effect',can_execute:false};
 if(control.kind==='field')return {action:protectedField(control)?'review_required':'resolve_verified_fact',can_execute:false};
 if(control.href){
  if(!allowedUrl(control.href))return {action:'inspect_external_destination',can_execute:false};
  // Only known observed GET destinations, never arbitrary action URLs.
  const path=new URL(control.href).pathname;
  if(/^\/$|^\/job-listings-|^\/registration\/createAccount$|^\/nlogin\/login$/.test(path))return {action:'read_only_navigation',can_execute:true};
 }
 return {action:'inspect_control',can_execute:false};
}
export function buildActions(snapshot,mapping={}){
 return [...snapshot.fields.map(f=>({...f,kind:'field'})),...snapshot.controls].map(c=>({id:c.id,label:c.label,type:c.type,category:mapping[c.id]??null,...actionPolicy(c,mapping[c.id])}));
}
export const sha=data=>createHash('sha256').update(data).digest('hex');

export async function observePage(page,extractForm){
 const form=await extractForm(page);
 const split_radio_groups=await inspectSplitRadioGroups(page,form.fields);
 const observed=await page.evaluate(()=>{
  const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
  const normalize=s=>String(s??'').replace(/\s+/g,' ').trim();
  const controls=[...document.querySelectorAll('button,a[href],input[type=submit],[role=button]')].filter(visible).map((el,index)=>({
   id:'action'+index,kind:'control',type:el.tagName.toLowerCase(),label:normalize(el.getAttribute('aria-label')||el.innerText||el.value).slice(0,160),
   href:el.tagName==='A'?el.href:null,disabled:el.disabled===true
  })).filter(c=>c.label).slice(0,100);
  const scripts=[...document.scripts].filter(s=>s.src).map(s=>s.src);
  const copy=document.documentElement.cloneNode(true);
  copy.querySelectorAll('input').forEach(e=>{e.removeAttribute('value');e.removeAttribute('checked')});
  copy.querySelectorAll('textarea').forEach(e=>{e.textContent=''});
  copy.querySelectorAll('script').forEach(e=>{e.textContent='[inline content omitted]'});
  copy.querySelectorAll('*').forEach(e=>{for(const a of [...e.attributes])if(a.name.startsWith('data-')||a.name.startsWith('on'))e.removeAttribute(a.name)});
  return {controls,scripts,html:'<!doctype html>\n'+copy.outerHTML};
 });
 // Account values and arbitrary page body text never enter the model snapshot.
 const controls=observed.controls.map(c=>({...c,href:c.href&&/^https?:\/\//i.test(c.href)?cleanEndpoint(c.href):null}));
 return {snapshot:{url:cleanEndpoint(page.url()),title:form.title,fields:safeFields(form),controls,split_radio_groups},scripts:observed.scripts,html:observed.html};
}
