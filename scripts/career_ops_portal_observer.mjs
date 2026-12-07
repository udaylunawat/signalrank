// Observe public Naukri pages with isolated Playwright, capture front-end assets,
// and ask free OpenRouter to classify input requirements and interaction risks.
import {chromium} from '../autoapply/browser_runtime.mjs';
import {browserOptions,headlessMode} from '../autoapply/browser_config.mjs';
import {mkdirSync,writeFileSync,readFileSync,mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {parseEnv} from 'node:util';
import {extractForm} from '../vendor/career_ops/web/src/lib/apply/extract.ts';
import {mapUnfamiliar} from '../autoapply/generic_autofill.mjs';
import {categories,allowedUrl,cleanEndpoint,schemaOnly,buildActions,observePage,sha} from '../autoapply/portal_observer.mjs';
import {openSession} from '../autoapply/session_browser.mjs';
import {createObservationPolicy} from '../autoapply/naukri_recon.mjs';

const arg=flag=>{const i=process.argv.indexOf(flag);return i>=0?process.argv[i+1]:null};
const target=arg('--url')??'https://www.naukri.com/registration/createAccount';
if(!allowedUrl(target))throw Error('Only the observed Naukri origins are allowed');
const inspectBasic=process.argv.includes('--inspect-basic-details');
if(inspectBasic&&new URL(target).pathname!=='/mnjuser/profile')throw Error('Basic-details inspection requires the observed profile route');
const root='private/career-ops-lab';mkdirSync(root,{recursive:true});const dir=mkdtempSync(join(root,'portal-observation-'));mkdirSync(join(dir,'assets'));
let key;if(arg('--key-file'))key=parseEnv(readFileSync(arg('--key-file'),'utf8')).OPENROUTER_API_KEY;
let browser;const events=[],assets=[],jsonSchemas=[],pending=[];let bytesSaved=0;
const report={target:cleanEndpoint(target),mode:'isolated public browser; no imported login session',final_actions:0,private_values_sent_to_model:false,blocked_requests:0,profile_configuration_reads:0,page_error_types:[],console_error_count:0};
try{
 let context;
 if(process.argv.includes('--session')||arg('--state')){
  const session=await openSession({storageState:arg('--state')??undefined,serviceWorkers:'block',headless:headlessMode()});
  context=session.context;browser={version:()=>session.version,close:session.close};report.mode=session.mode;
 }else{
  browser=await chromium.launch(browserOptions({headless:!process.argv.includes('--headed')}));
  context=await browser.newContext({serviceWorkers:'block'});
 }
 const observationPolicy=createObservationPolicy();
 await context.route('**/*',route=>{
  const request=route.request();
  const decision=observationPolicy({url:request.url(),method:request.method(),navigation:request.isNavigationRequest()});
  if(!decision.allow){
   report.blocked_requests++;
   if(events.length<300)events.push({endpoint:cleanEndpoint(request.url()),method:request.method(),blocked:true,reason:decision.reason,query_keys:[...new URL(request.url()).searchParams.keys()]});
   return route.abort();
  }
  if(decision.reason==='observed_profile_configuration_read')report.profile_configuration_reads++;
  return route.continue();
 });
 await context.routeWebSocket('**/*',socket=>socket.close());
 const page=await context.newPage();
 page.on('pageerror',error=>{if(report.page_error_types.length<20)report.page_error_types.push(error.name);});
 page.on('console',message=>{if(message.type()==='error')report.console_error_count++;});
 page.on('requestfailed',request=>{if(events.length<300)events.push({endpoint:cleanEndpoint(request.url()),method:request.method(),type:request.resourceType(),failed:true});});
 page.on('response',response=>{
  const task=(async()=>{
   const request=response.request(),endpoint=cleanEndpoint(response.url());
   const type=response.headers()['content-type']??'';
   if(events.length<300)events.push({endpoint,method:request.method(),type:request.resourceType(),status:response.status()});
   if(request.method()!=='GET'||!response.ok())return;
   if(request.resourceType()==='script'&&assets.length<24&&bytesSaved<20_000_000){
    const host=new URL(response.url()).hostname;
    if(!/(^|\.)(naukri\.com|naukimg\.com)$/.test(host))return;
    if(new URL(response.url()).pathname.startsWith('/akam/'))return;
    const data=await response.body();if(data.length>5_000_000||bytesSaved+data.length>20_000_000||assets.length>=24)return;
    const hash=sha(data);const file=hash.slice(0,16)+'.js';
    writeFileSync(join(dir,'assets',file),data,{mode:0o600});bytesSaved+=data.length;
    if(!assets.some(a=>a.sha256===hash))assets.push({endpoint,file,sha256:hash,bytes:data.length});
   }else if(/application\/json/i.test(type)&&jsonSchemas.length<15){
    const raw=await response.body();if(raw.length>1_000_000)return;
    try{jsonSchemas.push({endpoint,schema:schemaOnly(JSON.parse(raw))});}catch{}
   }
  })().catch(()=>{});pending.push(task);
 });
 const response=await page.goto(target,{waitUntil:'domcontentloaded',timeout:45000});report.document_status=response?.status();
 if(response&&response.status()>=400){report.status='access_blocked';report.reason='document_http_'+response.status();throw Object.assign(new Error('Page request was refused; no retry or evasion'),{name:'AccessBlocked'});}
 // Wait for actual controls or a recognizable loading/error state, not a fixed sleep.
 await page.locator('input,button,a[href]').first().waitFor({state:'visible',timeout:15000});
 await page.waitForLoadState('networkidle',{timeout:10000}).catch(()=>{});
 if(new URL(target).pathname==='/mnjuser/profile')await page.getByRole('button',{name:'Edit basic details',exact:true}).waitFor({state:'visible',timeout:15000}).catch(()=>{});
 if(inspectBasic){
  // Open the observed editor only. Save/verification/application controls are never activated.
  await page.getByRole('button',{name:'Edit basic details',exact:true}).click({timeout:10000});
  report.opened_control='Edit basic details';
  await page.locator('input:not([type=file]):not([type=hidden]):visible').first().waitFor({state:'visible',timeout:10000});
 }
 const observed=await observePage(page,extractForm);
 report.render_state=observed.snapshot.fields.length?'fields_observed':'no_fields_observed';
 writeFileSync(join(dir,'dom.html'),observed.html,{mode:0o600});
 writeFileSync(join(dir,'structure.json'),JSON.stringify(observed.snapshot,null,2)+'\n',{mode:0o600});
 writeFileSync(join(dir,'script-inventory.json'),JSON.stringify(observed.scripts.map(cleanEndpoint),null,2)+'\n',{mode:0o600});
 const items=[...observed.snapshot.fields,...observed.snapshot.controls.filter(c=>c.type==='button'||/login|register|terms|privacy|apply/i.test(c.label))].slice(0,45);
 report.model_items=items.length;
 const model=process.argv.includes('--no-model')?{status:'skipped',reason:'capture_only'}:await mapUnfamiliar(items,categories,{key,purpose:'requirements',statePath:join(root,'portal-planning-cooldown.json')});
 report.model={...model,mapping:undefined};report.fields=observed.snapshot.fields;
 report.actions=buildActions(observed.snapshot,model.status==='passed'?model.mapping:{});
 report.status=model.status==='passed'?'observed_and_interpreted':model.status==='skipped'?'observed':'observed_model_blocked';
 await Promise.allSettled(pending);
 report.assets=assets;report.network_events=events.length;report.json_schemas=jsonSchemas.length;
 writeFileSync(join(dir,'network.json'),JSON.stringify({events,jsonSchemas},null,2)+'\n',{mode:0o600});
 // Source hints, not instructions or proof of click semantics.
 const hints=[];
 for(const asset of assets){const source=readFileSync(join(dir,'assets',asset.file),'utf8');
  const candidates=source.match(/(?:https?:\/\/[^\s"'<>`\\]{1,180}|["']\/[^"'\s]{0,140}(?:apply|resume|profile|login|register|otp)[^"'\s]{0,80}["'])/gi)??[];
  for(const text of [...new Set(candidates)].slice(0,25)){try{hints.push({file:asset.file,text:cleanEndpoint(new URL(text.replace(/^["']|["']$/g,''),target).href)});}catch{}}
 }
 writeFileSync(join(dir,'source-hints.json'),JSON.stringify(hints,null,2)+'\n',{mode:0o600});
 report.browser=browser.version();report.source_directory=dir;
}catch(error){report.status='blocked';report.reason=error.name;report.message=String(error.message).slice(0,250);process.exitCode=2;}
finally{if(browser)await browser.close();}
writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
writeFileSync(join(root,'latest-portal-observation.json'),JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(report,null,2));
