// Dedicated, local browser state. No personal Chrome-profile copying or CDP port.
import {mkdirSync,realpathSync,existsSync,chmodSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {chromium} from './browser_runtime.mjs';
import {browserOptions} from './browser_config.mjs';

export function privateProfile(profileDir='private/naukri-playwright-profile', { rootDir = process.cwd() } = {}){
 const base=resolve(rootDir);
 const root=resolve(base,'private');mkdirSync(root,{recursive:true,mode:0o700});const actualRoot=realpathSync(root);
 const target=resolve(base,profileDir);
 if(!target.startsWith(root+sep))throw Error('Browser profile must be under project private/');
 let parent=target;while(!existsSync(parent))parent=dirname(parent);
 const actualParent=realpathSync(parent);
 if(actualParent!==actualRoot&&!actualParent.startsWith(actualRoot+sep))throw Error('Profile symlink escapes project private/');
 mkdirSync(target,{recursive:true,mode:0o700});chmodSync(target,0o700);return target;
}

export async function openSession({profileDir,storageState,headless=false,serviceWorkers='allow'}={}){
 const options=browserOptions({headless});
 if(storageState){
  // An explicitly supplied Playwright state file is consumed locally by the API.
  const browser=await chromium.launch(options);
  try{const context=await browser.newContext({storageState,serviceWorkers});return {context,version:browser.version(),mode:'provided_storage_state',close:()=>browser.close()};}
  catch(error){await browser.close();throw error;}
 }
 const path=privateProfile(profileDir);
 const context=await chromium.launchPersistentContext(path,{...options,serviceWorkers});
 return {context,version:context.browser()?.version()??'unknown',mode:'dedicated_persistent_profile',close:()=>context.close()};
}

export async function authenticated(page){
 try{
  const url=new URL(page.url());
  return ['naukri.com','www.naukri.com'].includes(url.hostname)&&url.pathname.startsWith('/mnjuser/')&&
   await page.getByRole('button',{name:'Open profile menu',exact:true}).isVisible();
 }catch{return false;}
}
