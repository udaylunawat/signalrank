import {existsSync,readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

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
