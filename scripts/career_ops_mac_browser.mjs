// Controlled browser qualification. Synthetic loopback only; never employer apply.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {createHash,randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,mkdirSync,mkdtempSync,existsSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {chromium} from '../autoapply/browser_runtime.mjs';
import {browserOptions} from '../autoapply/browser_config.mjs';
import {validate} from './career_ops_free_probe.mjs';
const root='private/career-ops-lab';mkdirSync(root,{recursive:true});
const run=mkdtempSync(join(root,'mac-run-'));
const source=JSON.parse(readFileSync(join(root,'fixtures/profiles.json'),'utf8'))[0];
const pdf=readFileSync(join(root,'fixtures',source.resume));
const sha=b=>createHash('sha256').update(b).digest('hex');
assert.equal(sha(pdf),source.sha256,'Fixture artifact changed');
assert.ok(source.email.endsWith('@example.test'));
const facts={name:source.name,email:source.email,experience:source.experience_years,current_ctc:source.current_ctc_inr,expected_ctc:source.expected_ctc_inr,notice:source.notice_days};
let modelUsed=false,modelName=null;
if(process.argv[2]==='--model-result'){
 const result=JSON.parse(readFileSync(process.argv[3],'utf8'));
 assert.equal(result.status,'passed');assert.equal(result.reported_cost,0);
 validate({model:result.model,usage:{cost:result.reported_cost},choices:[{message:{content:JSON.stringify(result.mapping)}}]},result.model);
 const known={f1:facts.experience,f2:facts.current_ctc,f3:facts.expected_ctc,f4:facts.notice};
 facts.experience=known[result.mapping.q1];facts.current_ctc=known[result.mapping.q2];facts.expected_ctc=known[result.mapping.q3];facts.notice=known[result.mapping.q4];
 assert.equal(result.mapping.q5,null,'Unknown certification must remain unresolved');
 modelUsed=true;modelName=result.model;
}
const canonical=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const snapshot=sha(canonical({facts,resume_sha:sha(pdf),vacancy:'fixture-pune-data-engineer'}));
const db=new DatabaseSync(join(run,'fixture.sqlite'));
db.exec('CREATE TABLE receipts (job TEXT PRIMARY KEY, snapshot TEXT, receipt TEXT); CREATE TABLE executor (job TEXT PRIMARY KEY, snapshot TEXT, status TEXT, receipt TEXT)');
const sessions=new Map(),codes=new Map(),reviews=new Set();let finalActions=0;
const pageHtml=`<!doctype html><html lang="en"><meta charset="utf-8"><title>India local application lab</title>
<h1>Synthetic application — local test only</h1><p>No employer receives this form.</p>
<label>Email<input id="email"></label><button id="signup">Send code</button>
<label>Verification code<input id="code"></label><button id="verify">Verify</button><hr>
${['name','experience','current_ctc','expected_ctc'].map(id=>`<label>${id}<input id="${id}"></label>`).join('')}
<label>Notice period<select id="notice"><option>0</option><option>30</option><option>60</option><option>90</option></select></label>
<label>Resume<input type="file" id="resume"></label><button id="review">Review</button>
<button id="submit" disabled>Submit LOCAL fixture</button><pre id="result"></pre>
<script>const el=id=>document.getElementById(id);let requestId,reviewId;
async function post(path,data){const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const j=await r.json();el('result').textContent=JSON.stringify(j);if(!r.ok)throw Error('Rejected');return j}
el('signup').onclick=async()=>{requestId=(await post('/signup',{email:el('email').value})).request_id};
el('verify').onclick=()=>post('/verify',{email:el('email').value,request_id:requestId,code:el('code').value});
async function data(){const f=el('resume').files[0];const bytes=new Uint8Array(await f.arrayBuffer());let s='';for(const b of bytes)s+=String.fromCharCode(b);return {facts:{email:el('email').value,name:el('name').value,experience:+el('experience').value,current_ctc:+el('current_ctc').value,expected_ctc:+el('expected_ctc').value,notice:+el('notice').value},resume:btoa(s)}}
el('review').onclick=async()=>{reviewId=(await post('/review',await data())).snapshot;el('submit').disabled=false};
el('submit').onclick=async()=>{el('submit').disabled=true;await post('/submit',{...await data(),snapshot:reviewId})};</script></html>`;
const server=createServer(async(req,res)=>{
 const send=(status,data,cookie)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store',...(cookie?{'Set-Cookie':`session=${cookie}; HttpOnly; SameSite=Strict; Path=/`}:{})});res.end(JSON.stringify(data));};
 try{
  if(req.method==='GET'&&req.url==='/'){res.writeHead(200,{'Content-Type':'text/html'});return res.end(pageHtml);}
  if(req.method==='GET'&&req.url==='/inbox')return send(200,{messages:[...codes].map(([request_id,v])=>({request_id,email:v.email,code:v.code}))});
  const token=/session=([a-f0-9]+)/.exec(req.headers.cookie??'')?.[1];
  if(req.method==='GET'&&req.url==='/receipt'){
   if(!sessions.has(token))return send(403,{error:'verification required'});
   const receipt=db.prepare('SELECT * FROM receipts WHERE job=?').get('fixture-pune-data-engineer');return send(receipt?200:404,receipt??{});
  }
  if(req.method!=='POST')return send(404,{});
  if(req.headers.origin&&req.headers.origin!==`http://${req.headers.host}`)return send(403,{});
  const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>1000000)return send(413,{});chunks.push(chunk);}
  const data=JSON.parse(Buffer.concat(chunks));
  if(req.url==='/signup'){
   if(data.email!==facts.email)return send(400,{error:'fictional recipient only'});
   const id=randomBytes(12).toString('hex');codes.set(id,{email:data.email,code:String(Math.floor(Math.random()*1000000)).padStart(6,'0'),expires:Date.now()+60000,used:false,tries:0});return send(200,{request_id:id});
  }
  if(req.url==='/verify'){
   const entry=codes.get(data.request_id);
   if(!entry||entry.used||entry.expires<=Date.now()||entry.tries++>=5||entry.email!==data.email||entry.code!==data.code)return send(403,{error:'invalid code'});
   entry.used=true;const session=randomBytes(24).toString('hex');sessions.set(session,data.email);return send(200,{verified:true},session);
  }
  if(!sessions.has(token))return send(403,{error:'verification required'});
  if(!['/review','/submit'].includes(req.url))return send(404,{});
  if(data.unknown_required)return send(400,{error:'unknown required answer'});
  if(canonical(data.facts)!==canonical(facts)||sha(Buffer.from(data.resume,'base64'))!==sha(pdf))return send(400,{error:'changed answers or wrong PDF'});
  if(req.url==='/review'){reviews.add(token+snapshot);return send(200,{status:'reviewed',snapshot,resume_sha:sha(pdf)});}
  if(data.snapshot!==snapshot||!reviews.has(token+snapshot))return send(400,{error:'review invalidated'});
  if(db.prepare('SELECT 1 FROM receipts WHERE job=?').get('fixture-pune-data-engineer'))return send(409,{error:'already received'});
  finalActions++;db.prepare('INSERT INTO receipts VALUES(?,?,?)').run('fixture-pune-data-engineer',snapshot,'fixture-'+randomBytes(16).toString('hex'));
  return send(201,{status:'accepted'});
 }catch{return send(400,{error:'invalid fixture request'});}
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
let browser,result;
try{
 browser=await chromium.launch(browserOptions({headless:true}));
 const context=await browser.newContext();await context.route('**/*',route=>route.request().url().startsWith(base+'/')?route.continue():route.abort());
 const page=await context.newPage();await page.goto(base);
 await page.locator('#email').fill(facts.email);await page.locator('#signup').click();await page.waitForFunction(()=>document.querySelector('#result').textContent.includes('request_id'));
 const rid=JSON.parse(await page.locator('#result').innerText()).request_id;
 const inbox=await (await context.request.get(base+'/inbox')).json();const code=inbox.messages.find(m=>m.request_id===rid&&m.email===facts.email).code;
 await page.locator('#code').fill(code);await page.locator('#verify').click();await page.waitForFunction(()=>document.querySelector('#result').textContent.includes('verified'));
 assert.equal((await context.request.post(base+'/verify',{data:{email:facts.email,request_id:rid,code}})).status(),403,'OTP replay accepted');
 for(const id of ['name','experience','current_ctc','expected_ctc']){await page.locator('#'+id).fill(String(facts[id]));assert.equal(await page.locator('#'+id).inputValue(),String(facts[id]));}
 await page.locator('#notice').selectOption(String(facts.notice));await page.locator('#resume').setInputFiles(resolve(root,'fixtures',source.resume));
 const body={facts,resume:pdf.toString('base64')};
 assert.equal((await context.request.post(base+'/review',{data:{...body,unknown_required:true}})).status(),400);
 assert.equal((await context.request.post(base+'/review',{data:{...body,resume:Buffer.from('%PDF wrong').toString('base64')}})).status(),400);
 await page.locator('#review').click();await page.waitForFunction(()=>document.querySelector('#result').textContent.includes('reviewed'));
 assert.equal(JSON.parse(await page.locator('#result').innerText()).snapshot,snapshot);
 assert.equal((await context.request.post(base+'/submit',{data:{...body,snapshot:'stale'}})).status(),400);
 db.prepare('INSERT INTO executor VALUES(?,?,?,NULL)').run('fixture-pune-data-engineer',snapshot,'reviewed');
 assert.equal(db.prepare("UPDATE executor SET status='sending' WHERE status='reviewed'").run().changes,1);
 assert.equal(db.prepare("UPDATE executor SET status='sending' WHERE status='reviewed'").run().changes,0);
 await page.locator('#submit').click();await page.waitForFunction(()=>document.querySelector('#result').textContent.includes('accepted'));
 // Treat the final response as lost; reconcile using a separate GET and durable state.
 db.prepare("UPDATE executor SET status='uncertain'").run();
 const receipt=await (await context.request.get(base+'/receipt')).json();assert.equal(receipt.snapshot,snapshot);assert.ok(receipt.receipt);
 db.prepare("UPDATE executor SET status='confirmed',receipt=? WHERE snapshot=? AND status='uncertain'").run(receipt.receipt,snapshot);
 assert.equal((await context.request.post(base+'/submit',{data:{...body,snapshot}})).status(),409);assert.equal(finalActions,1);
 result={status:'passed',browser:browser.version(),sandbox_requested:true,actual_browser_workflow:true,model_used:modelUsed,model:modelName,otp_replay_rejected:true,unknown_required_blocked:true,wrong_pdf_blocked:true,stale_review_blocked:true,duplicate_claim_blocked:true,lost_response_reconciled:true,duplicate_submit_rejected:true,final_actions:finalActions,real_applications:0};
}catch(e){result={status:'blocked',stage:browser?'browser_assertions':'sandboxed_chrome_launch',reason:String(e.message).slice(0,500),sandbox_requested:true,real_applications:0};process.exitCode=2;}
finally{if(browser)await browser.close();await new Promise(r=>server.close(r));db.close();}
writeFileSync(join(run,'result.json'),JSON.stringify(result,null,2)+'\n');
writeFileSync(join(root,'latest-browser-result.json'),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result,null,2));
