// Verify persistent cookies and local storage through a complete browser restart.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';
import {openSession} from '../autoapply/session_browser.mjs';
mkdirSync('private/career-ops-lab',{recursive:true});
const profileDir=mkdtempSync('private/career-ops-lab/persistent-smoke-');
const server=createServer((req,res)=>{res.writeHead(200,{'Content-Type':'text/html'});res.end('<title>Session persistence fixture</title><p>Local only</p>');});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
let session,result;
try{
 session=await openSession({profileDir,headless:true});let page=await session.context.newPage();await page.goto(base);
 await session.context.addCookies([{name:'fixture_session',value:'SYNTHETIC',url:base,httpOnly:true,expires:Date.now()/1000+3600}]);
 await page.evaluate(()=>localStorage.setItem('fixture_state','SYNTHETIC'));
 await session.close();session=await openSession({profileDir,headless:true});page=await session.context.newPage();await page.goto(base);
 assert.ok((await session.context.cookies(base)).some(c=>c.name==='fixture_session'&&c.value==='SYNTHETIC'));
 assert.equal(await page.evaluate(()=>localStorage.getItem('fixture_state')),'SYNTHETIC');
 result={status:'passed',persistent_cookie_survived_restart:true,local_storage_survived_restart:true,chrome_sandbox:true,real_authentication_tested:false};
}finally{if(session)await session.close();await new Promise(resolve=>server.close(resolve));}
writeFileSync('private/career-ops-lab/session-persistence-result.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
