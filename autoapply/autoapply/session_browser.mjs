// Dedicated, local browser state. No personal Chrome-profile copying or CDP port.
import {mkdirSync,realpathSync,existsSync,chmodSync} from 'node:fs';
import {resolve,dirname,isAbsolute,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from './browser_runtime.mjs';
import {browserOptions,getLowMemoryChromiumArgs,resolveLowMemoryMode} from './browser_config.mjs';

export const AUTOAPPLY_PACKAGE_ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'..');

export function privateProfile(profileDir='private/naukri-playwright-profile',{rootDir}={}){
 const baseDir=rootDir?resolve(rootDir):AUTOAPPLY_PACKAGE_ROOT;
 const root=resolve(baseDir,'private');mkdirSync(root,{recursive:true,mode:0o700});const actualRoot=realpathSync(root);
 const target=isAbsolute(profileDir)?resolve(profileDir):resolve(baseDir,profileDir);
 if(!target.startsWith(root+sep))throw Error('Browser profile must be under project private/');
 let parent=target;while(!existsSync(parent))parent=dirname(parent);
 const actualParent=realpathSync(parent);
 if(actualParent!==actualRoot&&!actualParent.startsWith(actualRoot+sep))throw Error('Profile symlink escapes project private/');
 mkdirSync(target,{recursive:true,mode:0o700});
 try{chmodSync(target,0o700);}catch{}
 return target;
}

export async function openSession({profileDir,rootDir,storageState,headless=false,serviceWorkers='allow',lowMemory,env=process.env,totalMemBytes}={}){
 const lowMemoryMode=resolveLowMemoryMode({lowMemory,env,totalMemBytes});
 const effectiveServiceWorkers=lowMemoryMode.enabled?'block':serviceWorkers;
 const options=browserOptions({headless,env,lowMemory:lowMemoryMode.enabled,totalMemBytes});
 if(lowMemoryMode.enabled){
  options.args=[...new Set([...(options.args??[]),...getLowMemoryChromiumArgs()])];
 }
 if(storageState){
  // An explicitly supplied Playwright state file is consumed locally by the API.
  const browser=await chromium.launch(options);
  try{const context=await browser.newContext({storageState,serviceWorkers:effectiveServiceWorkers});return {context,version:browser.version(),mode:'provided_storage_state',lowMemoryMode,close:()=>browser.close()};}
  catch(error){await browser.close();throw error;}
 }
 const path=privateProfile(profileDir,{rootDir});
 const context=await chromium.launchPersistentContext(path,{...options,serviceWorkers:effectiveServiceWorkers});
 return {context,version:context.browser()?.version()??'unknown',mode:'dedicated_persistent_profile',lowMemoryMode,close:()=>context.close()};
}

export async function authenticated(page){
 try{
  const url=new URL(page.url());
  return ['naukri.com','www.naukri.com'].includes(url.hostname)&&url.pathname.startsWith('/mnjuser/')&&
   await page.getByRole('button',{name:'Open profile menu',exact:true}).isVisible();
 }catch{return false;}
}
