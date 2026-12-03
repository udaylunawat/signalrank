import test from 'node:test';
import assert from 'node:assert/strict';
import {browserOptions,headlessMode,naukriState} from '../autoapply/browser_config.mjs';
test('Linux uses installed Playwright browser with sandbox and no Mac path',()=>{
 assert.deepEqual(browserOptions({platform:'linux',env:{},headless:true}),{headless:true,chromiumSandbox:true});
 assert.equal(headlessMode([],'linux'),true);assert.equal(headlessMode(['--headed'],'linux'),false);
});
test('Mac defaults to existing Chrome; overrides must exist',()=>{
 assert.equal(browserOptions({platform:'darwin',env:{},pathExists:()=>true}).executablePath,'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
 assert.throws(()=>browserOptions({env:{AUTOAPPLY_CHROMIUM_EXECUTABLE:'/missing'},pathExists:()=>false}),/missing/);
 assert.equal(browserOptions({env:{AUTOAPPLY_CHROMIUM_EXECUTABLE:'/chosen'},pathExists:()=>true}).executablePath,'/chosen');
 assert.throws(()=>headlessMode(['--headless','--headed']),/either/);
});
test('state export excludes unrelated login domains and preserves private state only in memory',()=>{
 const state=naukriState({cookies:[{domain:'.naukri.com',value:'SYNTHETIC'},{domain:'naukri.com.evil.test',value:'DROP'},{domain:'.google.com',value:'DROP'}],origins:[{origin:'https://www.naukri.com',localStorage:[{name:'session',value:'SYNTHETIC'}]},{origin:'http://www.naukri.com'},{origin:'https://unrelated.test'}]});
 assert.equal(state.cookies.length,1);assert.equal(state.origins.length,1);assert.equal(state.cookies[0].value,'SYNTHETIC');
});
