import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {freemem,totalmem} from 'node:os';

export const LOW_MEMORY_RAM_THRESHOLD_BYTES=8*1024**3;
export const LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES=Math.round(1.5*1024**3);
const AVAIL_MEM_CACHE_TTL_MS=2000;
let cachedAvailMem=null;

export function parseDarwinVmStat(text){
 if(typeof text!=='string'||!text.trim())return null;
 const pageSizeMatch=text.match(/page size of (\d+) bytes/i);
 const pageSize=pageSizeMatch?Number(pageSizeMatch[1]):4096;
 if(!Number.isFinite(pageSize)||pageSize<=0)return null;
 const readPages=label=>{
  const m=text.match(new RegExp(`Pages\\s+${label}:\\s*(\\d+)`,'i'));
  return m?Number(m[1]):null;
 };
 const free=readPages('free');
 const inactive=readPages('inactive');
 const speculative=readPages('speculative');
 const purgeable=readPages('purgeable');
 if(free===null&&inactive===null&&speculative===null&&purgeable===null)return null;
 return ((free??0)+(inactive??0)+(speculative??0)+(purgeable??0))*pageSize;
}

export function parseLinuxMeminfo(text){
 if(typeof text!=='string'||!text.trim())return null;
 const match=text.match(/^MemAvailable:\s*(\d+)\s*kB/mi);
 if(!match)return null;
 const kb=Number(match[1]);
 return Number.isFinite(kb)&&kb>=0?kb*1024:null;
}

export function detectAvailableMemoryBytes(platformOrOpts=process.platform){
 const opts=typeof platformOrOpts==='string'?{platform:platformOrOpts}:(platformOrOpts||{});
 const platform=opts.platform??process.platform;
 const hasOverrides=Boolean(opts.execVmStat||opts.readMeminfo||opts.getFreemem||opts.getTotalmem);
 const now=Date.now();
 if(!hasOverrides&&cachedAvailMem&&cachedAvailMem.platform===platform&&now-cachedAvailMem.at<AVAIL_MEM_CACHE_TTL_MS){
  return cachedAvailMem.bytes;
 }
 const getFreemem=opts.getFreemem??freemem;
 const getTotalmem=opts.getTotalmem??totalmem;
 let bytes;
 if(platform==='win32'){
  bytes=getFreemem();
 }else if(platform==='darwin'){
  try{
   const out=opts.execVmStat?opts.execVmStat():execFileSync('vm_stat',[],{encoding:'utf8',timeout:500});
   const parsed=parseDarwinVmStat(out);
   bytes=parsed!==null?parsed:getTotalmem();
  }catch{
   bytes=getTotalmem();
  }
 }else if(platform==='linux'){
  try{
   const text=opts.readMeminfo?opts.readMeminfo():readFileSync('/proc/meminfo','utf8');
   const parsed=parseLinuxMeminfo(text);
   bytes=parsed!==null?parsed:getFreemem();
  }catch{
   bytes=getFreemem();
  }
 }else{
  bytes=getFreemem();
 }
 if(!hasOverrides&&Number.isFinite(bytes)&&bytes>=0){
  cachedAvailMem={platform,at:now,bytes};
 }
 return bytes;
}

function winJoin(base,rel){
 return `${String(base).replace(/[\\/]+$/,'')}\\${String(rel).replace(/^[\\/]+/,'')}`;
}

export function resolveWindowsChromeCandidates(env=process.env){
 const candidates=[];
 for(const direct of [env?.CHROME_PATH,env?.PLAYWRIGHT_CHROME_PATH]){
  if(typeof direct==='string'&&direct.trim())candidates.push(direct.trim());
 }
 const programFiles=env?.PROGRAMFILES||env?.ProgramFiles||'C:\\Program Files';
 const programFilesX86=env?.['PROGRAMFILES(X86)']||env?.['ProgramFiles(x86)']||'C:\\Program Files (x86)';
 const localAppData=env?.LOCALAPPDATA||env?.LocalAppData||'';
 candidates.push(winJoin(programFiles,'Google\\Chrome\\Application\\chrome.exe'));
 candidates.push(winJoin(programFilesX86,'Google\\Chrome\\Application\\chrome.exe'));
 if(typeof localAppData==='string'&&localAppData.trim()){
  candidates.push(winJoin(localAppData.trim(),'Google\\Chrome\\Application\\chrome.exe'));
 }
 return [...new Set(candidates)];
}

export function resolveLowMemoryMode({lowMemory,env=process.env,totalMemBytes,freeMemBytes,platform=process.platform}={}){
 const effectiveTotal=totalMemBytes!==undefined?Number(totalMemBytes):totalmem();
 const effectiveFree=freeMemBytes!==undefined
  ? Number(freeMemBytes)
  : (totalMemBytes!==undefined?effectiveTotal:detectAvailableMemoryBytes({platform}));
 const totalRamGb=Number.isFinite(effectiveTotal)&&effectiveTotal>0
  ? Math.round((effectiveTotal/(1024**3))*10)/10
  : 0;
 const freeRamGb=Number.isFinite(effectiveFree)&&effectiveFree>=0
  ? Math.round((effectiveFree/(1024**3))*100)/100
  : 0;
 if(typeof lowMemory==='boolean'){
  return {enabled:lowMemory,reason:'explicit',totalRamGb,freeRamGb};
 }
 const rawEnv=env?.AUTOAPPLY_LOW_MEMORY;
 if(typeof rawEnv==='string'&&rawEnv.trim()!==''){
  const normalized=rawEnv.trim().toLowerCase();
  if(['1','true','on'].includes(normalized))return {enabled:true,reason:'env',totalRamGb,freeRamGb};
  if(['0','false','off'].includes(normalized))return {enabled:false,reason:'env',totalRamGb,freeRamGb};
 }
 const lowTotal=Number.isFinite(effectiveTotal)&&effectiveTotal>0&&effectiveTotal<=LOW_MEMORY_RAM_THRESHOLD_BYTES;
 const lowFree=Number.isFinite(effectiveFree)&&effectiveFree>=0&&effectiveFree<LOW_MEMORY_FREE_RAM_THRESHOLD_BYTES;
 if(lowTotal||lowFree){
  return {enabled:true,reason:'auto_ram',totalRamGb,freeRamGb};
 }
 return {enabled:false,reason:'disabled',totalRamGb,freeRamGb};
}

export function getLowMemoryChromiumArgs(){
 return [
  '--renderer-process-limit=2',
  '--disable-background-networking',
  '--disable-dev-shm-usage',
  '--disable-extensions-http-throttling',
 ];
}

export function browserOptions({headless=false,platform=process.platform,env=process.env,pathExists=existsSync,lowMemory,totalMemBytes,freeMemBytes}={}){
 const options={headless,chromiumSandbox:true};
 const configured=env?.AUTOAPPLY_CHROMIUM_EXECUTABLE;
 if(configured){
  if(!pathExists(configured))throw Error('Configured Chromium executable is missing');
  options.executablePath=configured;
 }else if(platform==='darwin'&&pathExists('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){
  options.executablePath='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
 }else if(platform==='win32'){
  const found=resolveWindowsChromeCandidates(env).find(candidate=>pathExists(candidate));
  if(found)options.executablePath=found;
  else options.channel='chrome';
 }
 // Other platforms use the Chromium installed for this exact Playwright version.
 const lowMem=resolveLowMemoryMode({lowMemory,env,totalMemBytes,freeMemBytes});
 if(lowMem.enabled){
  options.args=[...new Set([...(options.args??[]),...getLowMemoryChromiumArgs()])];
 }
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
