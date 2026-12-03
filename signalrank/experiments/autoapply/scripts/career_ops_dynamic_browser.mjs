// A bounded acceptance run for the new generic path, using upstream extraction.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {chromium} from '../autoapply/browser_runtime.mjs';
import {browserOptions} from '../autoapply/browser_config.mjs';
import {discover,propose,mapUnfamiliar,fillVerified,knownFact,protectedField} from '../autoapply/generic_autofill.mjs';
const source=JSON.parse(readFileSync('private/career-ops-lab/fixtures/profiles.json','utf8'))[0];
const facts={name:source.name,email:source.email,experience:source.experience_years,notice_days:source.notice_days,city:source.city};
const forms=new Map();
function html(kind){
 const id=()=>randomBytes(8).toString('hex');
 const field=(label,type='text')=>`<label>${label}<input id="${id()}" name="${id()}" type="${type}" required></label>`;
 const controls=[field('Your full name'),field('Contact email','email'),field('Total professional experience in years','number'),
 `<label>Notice period<select id="${id()}" required><option value="">Choose an option</option><option value="n30">30 days</option><option value="n60">60 days</option></select></label>`,
 field('Which Indian city do you presently call home?')];
 if(kind==='unknown')controls.unshift(field('Which AWS certification do you hold?'));
 if(kind==='radio')controls[3]=`<fieldset><legend>Notice period</legend><label><input type="radio" name="${kind}" value="n30" required>30 days</label><label><input type="radio" name="${kind}" value="n60">60 days</label></fieldset>`;
 controls.reverse();
 return `<!doctype html><html><meta charset="utf-8"><title>Unfamiliar India-oriented application</title><style>label,fieldset{display:block;margin:15px}</style><h1>Local application fixture</h1><form>${controls.join('')}<button type="submit">Send application</button></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();fetch('/final-action',{method:'POST'})}</script></html>`;
}
let finalActions=0;
const server=createServer((req,res)=>{
 if(req.method==='POST'){finalActions++;res.writeHead(400);return res.end('Final actions outside this experiment');}
 const kind=req.url.slice(1);if(!['unknown','select','radio'].includes(kind)){res.writeHead(404);return res.end();}
 if(!forms.has(kind))forms.set(kind,html(kind));res.writeHead(200,{'Content-Type':'text/html'});res.end(forms.get(kind));
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
let browser;const results=[];const report={scope:'dynamic discovery and verified filling; no final actions',model_calls:0,results};
try{
 browser=await chromium.launch(browserOptions({headless:true}));
 const context=await browser.newContext();await context.route('**/*',r=>r.request().url().startsWith(base+'/')?r.continue():r.abort());
 // One observed unfamiliar question is mapped once. The same answer is rebound
 // only by exact label, with control options validated anew on each page.
 const cache=new Map();let key;
 if(process.argv[2]==='--key-file')key=parseEnv(readFileSync(process.argv[3],'utf8')).OPENROUTER_API_KEY;
 for(const kind of ['unknown','select','radio']){
  const page=await context.newPage();
  try{
   await page.goto(base+'/'+kind);const form=await discover(page);
   assert.ok(form.fields.length>=5);assert.ok(form.fields.every(f=>!f.id.includes('fixture')));
   const pending=form.fields.filter(f=>!knownFact(f)&&!protectedField(f)&&f.type!=='file');
   const toAsk=pending.filter(f=>!cache.has(f.label));
   let model={status:'passed',mapping:{},inference_requests:0};
   if(toAsk.length){model=await mapUnfamiliar(toAsk,facts,{key});report.model_calls+=model.inference_requests??0;
    report.latest_model_diagnostic={...model,mapping:undefined};
    if(model.status==='passed')for(const f of toAsk)cache.set(f.label,model.mapping[f.id]);}
   const mapping=Object.fromEntries(pending.filter(f=>cache.has(f.label)).map(f=>[f.id,cache.get(f.label)]));
   const proposals=propose(form,facts,mapping);
   // Independent test oracle; this expectation is not supplied to the engine.
   assert.equal(proposals.find(p=>p.field.label==='Which Indian city do you presently call home?')?.value,facts.city);
   if(kind==='unknown')assert.equal(proposals.find(p=>p.field.label==='Which AWS certification do you hold?')?.value,null);
   const result=await fillVerified(page,form,proposals);
   results.push({job:kind,status:result.required_blocked?'blocked':'filled_to_review',...result,model_status:model.status,model_reason:model.reason,model_reported_cost:model.reported_cost??null,discovered_fields:form.fields.map(({id,label,type,required,options})=>({id,label,type,required,options}))});
  }catch(e){results.push({job:kind,status:'failed',reason:String(e.message).slice(0,250)});}
  finally{await page.close();}
 }
 report.browser=browser.version();report.final_actions=finalActions;
 report.passed=results[0]?.status==='blocked'&&results[1]?.status==='filled_to_review'&&results[2]?.status==='filled_to_review'&&finalActions===0;
 report.continued_after_block=results.length===3&&results.slice(1).every(r=>r.status==='filled_to_review');
 if(!report.passed)process.exitCode=2;
}catch(e){report.passed=false;report.reason=String(e.message).slice(0,250);process.exitCode=2;}
finally{if(browser)await browser.close();await new Promise(r=>server.close(r));}
mkdirSync('private/career-ops-lab',{recursive:true});writeFileSync('private/career-ops-lab/dynamic-browser-result.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
