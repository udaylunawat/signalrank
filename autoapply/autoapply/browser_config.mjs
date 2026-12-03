import {existsSync} from 'node:fs';

export function browserOptions({headless=false,platform=process.platform,env=process.env,pathExists=existsSync}={}){
 const options={headless,chromiumSandbox:true};
 const configured=env.AUTOAPPLY_CHROMIUM_EXECUTABLE;
 if(configured){if(!pathExists(configured))throw Error('Configured Chromium executable is missing');options.executablePath=configured;}
 else if(platform==='darwin'&&pathExists('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))options.executablePath='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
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
