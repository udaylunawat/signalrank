// Bounded read-only search-to-detail recipe. No application controls activated.
import {mkdirSync,writeFileSync} from 'node:fs';
import {openSession,authenticated} from '../autoapply/session_browser.mjs';
import {classifyObservedPage} from '../autoapply/naukri.mjs';
import {cleanEndpoint} from '../autoapply/portal_observer.mjs';
import {createObservationPolicy,inspectQueue} from '../autoapply/naukri_recon.mjs';
import {headlessMode} from '../autoapply/browser_config.mjs';

const search='https://www.naukri.com/data-engineer-jobs-in-pune?k=data%20engineer&l=pune';
const headless=headlessMode(),stateIndex=process.argv.indexOf('--state');
if(stateIndex>=0&&!process.argv[stateIndex+1])throw Error('Missing --state file');
const report={status:'started',stage:'launch_session',headless,platform:process.platform,session_mode:null,authenticated:false,search,discovered:0,jobs:[],blocked_requests:0,application_actions:0};
let session;
async function load(page,url){
 const response=await page.goto(url,{waitUntil:'domcontentloaded',timeout:45000});
 if(!response?.ok())throw Object.assign(Error('Document request failed'),{name:'DocumentHTTP'+response?.status()});
 return response.status();
}
try{
 session=await openSession({serviceWorkers:'block',headless,storageState:stateIndex>=0?process.argv[stateIndex+1]:undefined});report.session_mode=session.mode;
 const context=session.context;
 const observationPolicy=createObservationPolicy();
 await context.route('**/*',route=>{
  const r=route.request(),decision=observationPolicy({url:r.url(),method:r.method(),navigation:r.isNavigationRequest()});
  if(!decision.allow){report.blocked_requests++;return route.abort();}
  return route.continue();
 });
 await context.routeWebSocket('**/*',socket=>socket.close());
 const page=await context.newPage();
 report.stage='verify_authentication';
 await load(page,'https://www.naukri.com/mnjuser/homepage');
 await page.getByRole('button',{name:'Open profile menu',exact:true}).waitFor({timeout:15000});
 report.authenticated=await authenticated(page);
 if(!report.authenticated)throw Object.assign(Error('No authenticated session'),{name:'LoginRequired'});
 report.stage='search';report.search_http_status=await load(page,search);
 await page.locator('a[href*="/job-listings-"]').first().waitFor({state:'visible',timeout:20000});
 const links=await page.locator('a[href*="/job-listings-"]').evaluateAll(nodes=>nodes.map(n=>n.href));
 report.stage='inspect_jobs';Object.assign(report,await inspectQueue(links,async job=>{
  const document_status=await load(page,job.canonical_url);
  await page.locator('h1').first().waitFor({state:'visible',timeout:15000});
  await page.waitForLoadState('networkidle',{timeout:8000}).catch(()=>{});
  const observed=await page.evaluate(()=>{
   const visible=e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
   const text=e=>(e.innerText||e.value||'').replace(/\s+/g,' ').trim();
   return {headings:[...document.querySelectorAll('h1,h2')].filter(visible).map(text),
    buttons:[...document.querySelectorAll('button,a,[role=button]')].filter(visible).map(text).filter(t=>/^(apply|apply on company site|applied|get otp|use otp to login|continue with google)$/i.test(t)),
    inputs:[...document.querySelectorAll('input')].filter(visible).map(e=>({type:e.type})),
    follow_options:[...document.querySelectorAll('label')].filter(visible).map(text).filter(t=>/follow.*compan/i.test(t)).slice(0,3)};
  });
  return {document_status,title:observed.headings[0]??null,application_controls:observed.buttons,follow_options:observed.follow_options,...classifyObservedPage(observed),url:cleanEndpoint(page.url())};
 }));
 report.status=report.jobs.some(j=>['native_apply_entry','employer_redirect_entry'].includes(j.status))?'entry_points_verified':'inspection_incomplete';
 report.stage='complete';
}catch(error){report.status='blocked';report.reason=error.name;process.exitCode=2;}
finally{if(session)await session.close();}
mkdirSync('private/career-ops-lab',{recursive:true});
writeFileSync('private/career-ops-lab/naukri-recon-result.json',JSON.stringify(report,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(report,null,2));
