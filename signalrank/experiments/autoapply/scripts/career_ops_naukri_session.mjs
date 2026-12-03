import {writeFileSync,mkdirSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {openSession,authenticated,privateProfile} from '../autoapply/session_browser.mjs';
import {headlessMode,naukriState} from '../autoapply/browser_config.mjs';
import {createObservationPolicy} from '../autoapply/naukri_recon.mjs';
const mode=process.argv[2]??'status';
if(!['login','status','export'].includes(mode))throw Error('Use login, status or export');
const headless=headlessMode();
if(mode==='login'&&headless)throw Error('Interactive login requires --headed; status/export can run headlessly');
const stateIndex=process.argv.indexOf('--state');
if(stateIndex>=0&&!process.argv[stateIndex+1])throw Error('Missing --state file');
let session,result,stage='launch_session';
try{
 session=await openSession({headless,storageState:stateIndex>=0?process.argv[stateIndex+1]:undefined,serviceWorkers:mode==='login'?'allow':'block'});
 if(mode!=='login'){
  const observationPolicy=createObservationPolicy();
  await session.context.route('**/*',route=>{
   const request=route.request();
   return observationPolicy({url:request.url(),method:request.method(),navigation:request.isNavigationRequest()}).allow?route.continue():route.abort();
  });
  await session.context.routeWebSocket('**/*',socket=>socket.close());
 }
 stage='navigate_homepage';
 const page=session.context.pages()[0]??await session.context.newPage();
 const response=await page.goto('https://www.naukri.com/mnjuser/homepage',{waitUntil:'domcontentloaded',timeout:45000});
 if(!response?.ok())throw Object.assign(Error('Document refused'),{name:'DocumentHTTP'+response?.status()});
 stage='verify_authentication';
 await page.getByRole('button',{name:'Open profile menu',exact:true}).waitFor({state:'visible',timeout:15000}).catch(()=>{});
 let ready=await authenticated(page);
 if(mode==='login'&&!ready){
  await page.goto('https://www.naukri.com/nlogin/login',{waitUntil:'domcontentloaded',timeout:45000});
  console.log(JSON.stringify({status:'waiting_for_user_login',browser:'dedicated visible Chrome',profile_reused:true,instructions:'Sign in once in this window. The runner retains the local session and closes after authentication is detected.'}));
  const until=Date.now()+600000;
  while(Date.now()<until&&!ready){
   for(const candidate of session.context.pages())if(await authenticated(candidate)){ready=true;break;}
   if(!ready)await new Promise(resolve=>setTimeout(resolve,2000));
  }
 }
 result={status:ready?'authenticated':'login_required',authenticated:ready,mode,headless,platform:process.platform,session_mode:session.mode,browser:session.version,credentials_printed:false,application_actions:0};
 if(mode==='export'&&ready){
  stage='export_authentication';
  const state=naukriState(await session.context.storageState({indexedDB:true}));
  const dir=privateProfile('private/auth');const path=join(dir,'naukri-state.json'),temporary=path+'.'+randomUUID()+'.tmp';
  writeFileSync(temporary,JSON.stringify(state),{mode:0o600,flag:'wx'});renameSync(temporary,path);
  result.exported_state_path=path;result.exported_cookie_count=state.cookies.length;result.exported_origin_count=state.origins.length;
  result.export_scope='naukri.com only; sessionStorage not included';
 }
 if(!ready)process.exitCode=2;
}catch(error){result={status:'blocked',reason:error.name,stage,mode,headless,platform:process.platform,credentials_printed:false,application_actions:0};process.exitCode=2;}
finally{if(session)await session.close();}
mkdirSync('private/career-ops-lab',{recursive:true});
const report=JSON.stringify(result,null,2)+'\n';
writeFileSync(`private/career-ops-lab/naukri-session-${mode}-${headless?'headless':'headed'}.json`,report,{mode:0o600});
console.log(report);
