import test from 'node:test';
import assert from 'node:assert/strict';
import {browserOptions,headlessMode,naukriState,resolveWindowsChromeCandidates} from '../autoapply/browser_config.mjs';
const GIB=1024**3;
test('Linux uses installed Playwright browser with sandbox and no Mac path',()=>{
 assert.deepEqual(browserOptions({platform:'linux',env:{},headless:true,totalMemBytes:16*GIB,freeMemBytes:8*GIB}),{headless:true,chromiumSandbox:true});
 assert.equal(headlessMode([],'linux'),true);assert.equal(headlessMode(['--headed'],'linux'),false);
});
test('Mac defaults to existing Chrome; overrides must exist',()=>{
 assert.equal(browserOptions({platform:'darwin',env:{},pathExists:()=>true}).executablePath,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
 assert.throws(()=>browserOptions({env:{AUTOAPPLY_CHROMIUM_EXECUTABLE:'/missing'},pathExists:()=>false}),/missing/);
 assert.equal(browserOptions({env:{AUTOAPPLY_CHROMIUM_EXECUTABLE:'/chosen'},pathExists:()=>true}).executablePath,'/chosen');
 assert.throws(()=>headlessMode(['--headless','--headed']),/either/);
});
test('Windows auto-discovers Chrome across env overrides and standard install paths, falling back to channel chrome with sandbox',()=>{
 const env={
  CHROME_PATH:'D:\\Custom\\chrome.exe',
  PLAYWRIGHT_CHROME_PATH:'E:\\PW\\chrome.exe',
  PROGRAMFILES:'C:\\Program Files',
  'PROGRAMFILES(X86)':'C:\\Program Files (x86)',
  LOCALAPPDATA:'C:\\Users\\demo\\AppData\\Local',
 };
 const candidates=resolveWindowsChromeCandidates(env);
 assert.deepEqual(candidates,[
  'D:\\Custom\\chrome.exe',
  'E:\\PW\\chrome.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
 ]);

 const byEnv=browserOptions({platform:'win32',env,pathExists:p=>p==='D:\\Custom\\chrome.exe',totalMemBytes:16*GIB,freeMemBytes:8*GIB});
 assert.equal(byEnv.executablePath,'D:\\Custom\\chrome.exe');
 assert.equal(byEnv.channel,undefined);
 assert.equal(byEnv.chromiumSandbox,true);

 const byProgramFiles=browserOptions({platform:'win32',env:{PROGRAMFILES:'C:\\Program Files'},pathExists:p=>p==='C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',totalMemBytes:16*GIB,freeMemBytes:8*GIB});
 assert.equal(byProgramFiles.executablePath,'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
 assert.equal(byProgramFiles.chromiumSandbox,true);

 const byLocalAppData=browserOptions({platform:'win32',env:{LOCALAPPDATA:'C:\\Users\\demo\\AppData\\Local'},pathExists:p=>p==='C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',totalMemBytes:16*GIB,freeMemBytes:8*GIB});
 assert.equal(byLocalAppData.executablePath,'C:\\Users\\demo\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
 assert.equal(byLocalAppData.chromiumSandbox,true);

 const fallbackChannel=browserOptions({platform:'win32',env:{},pathExists:()=>false,totalMemBytes:16*GIB,freeMemBytes:8*GIB});
 assert.equal(fallbackChannel.executablePath,undefined);
 assert.equal(fallbackChannel.channel,'chrome');
 assert.equal(fallbackChannel.chromiumSandbox,true);
});
test('state export excludes unrelated login domains and preserves private state only in memory',()=>{
 const state=naukriState({cookies:[{domain:'.naukri.com',value:'SYNTHETIC'},{domain:'naukri.com.evil.test',value:'DROP'},{domain:'.google.com',value:'DROP'}],origins:[{origin:'https://www.naukri.com',localStorage:[{name:'session',value:'SYNTHETIC'}]},{origin:'http://www.naukri.com'},{origin:'https://unrelated.test'}]});
 assert.equal(state.cookies.length,1);assert.equal(state.origins.length,1);assert.equal(state.cookies[0].value,'SYNTHETIC');
});
