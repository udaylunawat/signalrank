import {chmodSync,existsSync,mkdirSync,readdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {spawn} from 'node:child_process';
import {freemem,homedir,totalmem} from 'node:os';
import {join,resolve} from 'node:path';

export const SIMPLIFY_EXTENSION_ID='pbanhockgagggenencehbnadejlgchfc';

function chromeUserDataRoots({platform=process.platform,env=process.env,homeDir=homedir()}={}){
 if(platform==='darwin'){
  return [
   join(homeDir,'Library','Application Support','Google','Chrome'),
   join(homeDir,'Library','Application Support','Google','Chrome Beta'),
   join(homeDir,'Library','Application Support','Chromium'),
  ];
 }
 if(platform==='win32'){
  const localAppData=env.LOCALAPPDATA||join(homeDir,'AppData','Local');
  return [join(localAppData,'Google','Chrome','User Data')];
 }
 return [
  join(homeDir,'.config','google-chrome'),
  join(homeDir,'.config','chromium'),
 ];
}

/**
 * Read-only check for whether Simplify Copilot Chrome extension is installed locally.
 * Never copies or mutates personal Chrome profiles and never reads cookies/credentials.
 */
export function detectInstalledSimplifyExtension({
 platform=process.platform,
 env=process.env,
 homeDir=homedir(),
 pathExists=existsSync,
 listDir=readdirSync,
 extensionId=SIMPLIFY_EXTENSION_ID,
}={}){
 const envPath=String(env?.AUTOAPPLY_SIMPLIFY_EXTENSION_PATH??'').trim();
 if(envPath&&pathExists(envPath)){
  return {
   installed:true,
   extensionId,
   source:'env_path',
   version:null,
   profileName:null,
  };
 }
 const profileNames=['Default','Profile 1','Profile 2','Profile 3','Profile 4','Profile 5'];
 for(const root of chromeUserDataRoots({platform,env,homeDir})){
  if(!pathExists(root))continue;
  for(const profileName of profileNames){
   const extDir=join(root,profileName,'Extensions',extensionId);
   if(!pathExists(extDir))continue;
   let version=null;
   try{
    const versions=listDir(extDir).filter(v=>/^\d+(?:\.\d+)*$/.test(v)).sort();
    version=versions.at(-1)??null;
   }catch{}
   return {
    installed:true,
    extensionId,
    source:'chrome_profile',
    version,
    profileName,
   };
  }
 }
 return {
  installed:false,
  extensionId,
  source:null,
  version:null,
  profileName:null,
 };
}

export function browserOptions({headless=false,platform=process.platform,env=process.env,pathExists=existsSync,extensionPaths=null}={}){
 const options={headless,chromiumSandbox:true};
 const configured=env.AUTOAPPLY_CHROMIUM_EXECUTABLE;
 if(configured){if(!pathExists(configured))throw Error('Configured Chromium executable is missing');options.executablePath=configured;}
 else if(platform==='darwin'&&pathExists('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))options.executablePath='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
 if(Array.isArray(extensionPaths)&&extensionPaths.length>0&&!headless){
  const validPaths=extensionPaths.map(p=>String(p??'').trim()).filter(Boolean);
  for(const p of validPaths){
   if(!pathExists(p))throw Error(`Configured extension path is missing: ${p}`);
  }
  if(validPaths.length>0){
   const joined=validPaths.join(',');
   options.args=[`--disable-extensions-except=${joined}`,`--load-extension=${joined}`];
  }
 }
 // Other platforms use the Chromium installed for this exact Playwright version.
 return options;
}
export function headlessMode(argv=process.argv,platform=process.platform){
 if(argv.includes('--headless')&&argv.includes('--headed'))throw Error('Choose either --headless or --headed');
 return argv.includes('--headless')||(platform==='linux'&&!argv.includes('--headed'));
}
export function naukriState(state){
 const domainAllowed=domain=>typeof domain==='string'&&/(^|\.)naukri\.com$/.test(domain.replace(/^\./,''));
 return {
  cookies:state.cookies.filter(cookie=>domainAllowed(cookie.domain)),
  origins:state.origins.filter(origin=>{try{const url=new URL(origin.origin);return url.protocol==='https:'&&domainAllowed(url.hostname);}catch{return false;}})
 };
}


export function resolveChromeExecutable({platform=process.platform,env=process.env,pathExists=existsSync}={}){
 const envPath=String(env?.AUTOAPPLY_CHROME_PATH??'').trim();
 if(envPath&&pathExists(envPath))return envPath;
 let candidates=[];
 if(platform==='darwin'){
  candidates=[
   '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
   '/Applications/Chromium.app/Contents/MacOS/Chromium',
   '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  ];
 }else if(platform==='win32'){
  const pf=env?.PROGRAMFILES||'C:\\Program Files';
  const pf86=env?.['PROGRAMFILES(X86)']||'C:\\Program Files (x86)';
  const local=env?.LOCALAPPDATA||join(homedir(),'AppData','Local');
  candidates=[
   join(pf,'Google','Chrome','Application','chrome.exe'),
   join(pf86,'Google','Chrome','Application','chrome.exe'),
   join(local,'Google','Chrome','Application','chrome.exe'),
  ];
 }else{
  candidates=[
   '/usr/bin/google-chrome',
   '/usr/bin/google-chrome-stable',
   '/usr/bin/chromium',
   '/usr/bin/chromium-browser',
  ];
 }
 for(const candidate of candidates){
  if(pathExists(candidate))return candidate;
 }
 return null;
}

export function getDedicatedProfileDir(pilotDir){
 return join(resolve(pilotDir),'chrome-profile');
}

export function getDedicatedBrowserMetaPath(pilotDir){
 return join(getDedicatedProfileDir(pilotDir),'.autoapply-browser.json');
}

function defaultIsPidAlive(pid){
 if(!Number.isInteger(pid)||pid<=0)return false;
 try{
  process.kill(pid,0);
  return true;
 }catch(err){
  return err?.code==='EPERM';
 }
}

export function readDedicatedBrowserMeta(pilotDir){
 if(!pilotDir)return null;
 const metaPath=getDedicatedBrowserMetaPath(pilotDir);
 if(!existsSync(metaPath))return null;
 try{
  return JSON.parse(readFileSync(metaPath,'utf8'));
 }catch{
  return null;
 }
}

export function resolveEffectiveCdpUrl({
 pilotDir,
 explicitCdpUrl=null,
 defaultCdpUrl='ws://127.0.0.1:9222/devtools/browser',
 isPidAliveFn=defaultIsPidAlive,
}={}){
 if(typeof explicitCdpUrl==='string'&&explicitCdpUrl.trim().length>0){
  return {cdpUrl:explicitCdpUrl,source:'explicit',managedPort:null};
 }
 const meta=readDedicatedBrowserMeta(pilotDir);
 const hasValidPort=typeof meta?.port==='number'&&Number.isFinite(meta.port)&&meta.port>0;
 const pid=Number.isInteger(meta?.pid)?meta.pid:null;
 if(hasValidPort&&pid!==null&&isPidAliveFn(pid)){
  return {
   cdpUrl:`http://127.0.0.1:${meta.port}`,
   source:'dedicated_profile',
   managedPort:meta.port,
   pid,
  };
 }
 return {cdpUrl:defaultCdpUrl,source:'default',managedPort:null};
}

export async function getDedicatedChromeStatus({
 pilotDir,
 port=9222,
 checkCdpFn,
 probeSimplifyFn,
 isPidAliveFn=defaultIsPidAlive,
}={}){
 const profileDir=getDedicatedProfileDir(pilotDir);
 const meta=readDedicatedBrowserMeta(pilotDir);
 const pid=Number.isInteger(meta?.pid)?meta.pid:null;
 const pidAlive=pid!==null?Boolean(isPidAliveFn(pid)):false;
 const cdp=checkCdpFn
  ?await checkCdpFn(`http://127.0.0.1:${port}`)
  :{reachable:false,mode:'unreachable'};
 const relayPort=Number(process.env.AUTOAPPLY_CDP_RELAY_PORT||9228)||9228;
 let relayRunning=false;
 if(cdp?.mode==='chrome_136_ws_only'&&checkCdpFn){
  const relayProbe=await checkCdpFn(`http://127.0.0.1:${relayPort}`).catch(()=>null);
  relayRunning=Boolean(relayProbe?.reachable&&relayProbe?.mode==='cdp_http');
 }
 const shouldSkipRawWsProbe=cdp?.mode==='chrome_136_ws_only'&&!relayRunning;
 const probeTargetUrl=relayRunning
  ?`http://127.0.0.1:${relayPort}`
  :`ws://127.0.0.1:${port}/devtools/browser`;
 const simplifyCopilot=(probeSimplifyFn&&!shouldSkipRawWsProbe)
  ?await probeSimplifyFn({cdpUrl:probeTargetUrl,timeoutMs:1200})
  :{installed:false,activeInCdp:false,cdpReachable:Boolean(cdp?.reachable)};
 const running=Boolean(cdp?.reachable)||pidAlive;
 return {
  running,
  pid:pidAlive?pid:null,
  profile_dir:profileDir,
  port,
  cdp,
  persistent_relay:relayRunning?{running:true,port:relayPort}:{running:false,port:relayPort},
  simplify_copilot:simplifyCopilot,
  approval_prompt_expected:cdp?.mode==='chrome_136_ws_only'&&!relayRunning,
 };
}

export async function launchDedicatedChrome({
 pilotDir,
 port=9222,
 autoFallbackPort=true,
 executablePath,
 platform=process.platform,
 env=process.env,
 pathExists=existsSync,
 spawnFn=spawn,
 checkCdpFn,
 probeSimplifyFn,
 waitMs=8000,
}={}){
 const profileDir=getDedicatedProfileDir(pilotDir);
 mkdirSync(profileDir,{recursive:true,mode:0o700});
 chmodSync(profileDir,0o700);
 let selectedPort=port;
 let portFallbackReason=null;

 if(checkCdpFn){
  const existingCdp=await checkCdpFn(`http://127.0.0.1:${port}`);
  if(existingCdp?.reachable&&existingCdp?.mode==='cdp_http'){
   const cdpUrl=`ws://127.0.0.1:${port}/devtools/browser`;
   const simplifyCopilot=probeSimplifyFn
    ?await probeSimplifyFn({cdpUrl,timeoutMs:1200})
    :{installed:false,activeInCdp:false};
   return {
    status:'already_running',
    port,
    profile_dir:profileDir,
    cdp:existingCdp,
    simplify_copilot:simplifyCopilot,
    approval_prompt_expected:false,
   };
  }
  if(existingCdp?.reachable&&existingCdp?.mode==='chrome_136_ws_only'&&autoFallbackPort!==false){
   for(let offset=1;offset<=10;offset+=1){
    const candidatePort=port+offset;
    const probe=await checkCdpFn(`http://127.0.0.1:${candidatePort}`);
    if(probe?.reachable&&probe?.mode==='cdp_http'){
     const candidateCdpUrl=`ws://127.0.0.1:${candidatePort}/devtools/browser`;
     const simplifyCopilot=probeSimplifyFn
      ?await probeSimplifyFn({cdpUrl:candidateCdpUrl,timeoutMs:1200})
      :{installed:false,activeInCdp:false};
     return {
      status:'already_running',
      port:candidatePort,
      profile_dir:profileDir,
      cdp:probe,
      simplify_copilot:simplifyCopilot,
      approval_prompt_expected:false,
     };
    }
    if(!probe?.reachable){
     selectedPort=candidatePort;
     portFallbackReason=`port_${port}_occupied_by_chrome_136_ws_only`;
     break;
    }
   }
  }
 }

 const cdpUrl=`ws://127.0.0.1:${selectedPort}/devtools/browser`;
 const resolvedExe=executablePath||resolveChromeExecutable({platform,env,pathExists});
 if(!resolvedExe){
  throw new Error('Chrome executable not found. Set AUTOAPPLY_CHROME_PATH or install Google Chrome/Chromium.');
 }

 const args=[
  `--remote-debugging-port=${selectedPort}`,
  '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${profileDir}`,
  '--no-first-run',
  '--no-default-browser-check',
 ];
 const child=spawnFn(resolvedExe,args,{detached:true,stdio:'ignore'});
 child?.unref?.();

 const meta={
  pid:child?.pid??null,
  port:selectedPort,
  profile_dir:profileDir,
  executable:resolvedExe,
  started_at:new Date().toISOString(),
 };
 const metaPath=getDedicatedBrowserMetaPath(pilotDir);
 writeFileSync(metaPath,`${JSON.stringify(meta,null,2)}\n`,{mode:0o600});

 let cdp={reachable:false,mode:'unreachable'};
 if(checkCdpFn){
  const deadline=Date.now()+Math.max(0,Number(waitMs)||0);
  do{
   cdp=await checkCdpFn(`http://127.0.0.1:${selectedPort}`);
   if(cdp?.reachable)break;
   if(Date.now()>=deadline)break;
   await new Promise(r=>setTimeout(r,200));
  }while(Date.now()<deadline);
 }

 const simplifyCopilot=probeSimplifyFn
  ?await probeSimplifyFn({cdpUrl,timeoutMs:1200})
  :{installed:false,activeInCdp:false};

 const result={
  status:'launched',
  pid:meta.pid,
  port:selectedPort,
  profile_dir:profileDir,
  executable:resolvedExe,
  cdp,
  simplify_copilot:simplifyCopilot,
  approval_prompt_expected:cdp?.mode==='chrome_136_ws_only',
 };
 if(portFallbackReason){
  result.port_fallback_reason=portFallbackReason;
 }
 if(!simplifyCopilot?.installed&&!simplifyCopilot?.activeInCdp){
  result.one_time_setup_steps=[
   'In the newly opened AutoApply Chrome window, install the Simplify Copilot extension from the Chrome Web Store.',
   'Sign in to your Simplify account and job portals (Naukri, LinkedIn, Greenhouse, etc.) once inside this dedicated profile.',
  ];
 }
 return result;
}

export function stopDedicatedChrome({pilotDir,killFn=process.kill,isPidAliveFn=defaultIsPidAlive}={}){
 const metaPath=getDedicatedBrowserMetaPath(pilotDir);
 const meta=readDedicatedBrowserMeta(pilotDir);
 const pid=Number.isInteger(meta?.pid)?meta.pid:null;
 let status='not_running';
 if(pid!==null&&isPidAliveFn(pid)){
  try{
   killFn(pid,'SIGTERM');
   status='stopped';
  }catch(err){
   if(err?.code!=='ESRCH')throw err;
  }
 }
 if(existsSync(metaPath)){
  try{
   unlinkSync(metaPath);
  }catch{}
 }
 return {status,pid};
}

const LOW_MEMORY_RAM_THRESHOLD_BYTES = 8.5 * (1024 ** 3);
const LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES = 2 * (1024 ** 3);

export function resolveLowMemoryMode({ lowMemory, env = process.env, totalMemBytes, freeMemBytes } = {}) {
  const effectiveTotal = totalMemBytes !== undefined ? Number(totalMemBytes) : totalmem();
  const effectiveFree = freeMemBytes !== undefined
    ? Number(freeMemBytes)
    : (totalMemBytes !== undefined ? effectiveTotal : freemem());
  const totalRamGb = Number.isFinite(effectiveTotal) && effectiveTotal > 0
    ? Math.round((effectiveTotal / (1024 ** 3)) * 10) / 10
    : 0;
  const freeRamGb = Number.isFinite(effectiveFree) && effectiveFree >= 0
    ? Math.round((effectiveFree / (1024 ** 3)) * 100) / 100
    : 0;
  if (typeof lowMemory === 'boolean') {
    return { enabled: lowMemory, reason: 'explicit', totalRamGb, freeRamGb };
  }
  const rawEnv = env?.AUTOAPPLY_LOW_MEMORY;
  if (typeof rawEnv === 'string' && rawEnv.trim() !== '') {
    const normalized = rawEnv.trim().toLowerCase();
    if (['1', 'true', 'on'].includes(normalized)) return { enabled: true, reason: 'env', totalRamGb, freeRamGb };
    if (['0', 'false', 'off'].includes(normalized)) return { enabled: false, reason: 'env', totalRamGb, freeRamGb };
  }
  const lowTotal = Number.isFinite(effectiveTotal) && effectiveTotal > 0 && effectiveTotal <= LOW_MEMORY_RAM_THRESHOLD_BYTES;
  const lowFree = Number.isFinite(effectiveFree) && effectiveFree >= 0 && effectiveFree < LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES;
  if (lowTotal || lowFree) {
    return { enabled: true, reason: 'auto_ram', totalRamGb, freeRamGb };
  }
  return { enabled: false, reason: 'disabled', totalRamGb, freeRamGb };
}

export function getLowMemoryChromiumArgs() {
  return [
    '--renderer-process-limit=2',
    '--disable-background-networking',
    '--disable-dev-shm-usage',
    '--disable-extensions-http-throttling',
  ];
}
