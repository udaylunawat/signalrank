import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {eligible,payload,validate,probe,retryDelay} from '../autoapply/openrouter_free_probe.mjs';
const model={id:'fixture/test:free',architecture:{output_modalities:['text']},supported_parameters:['response_format'],pricing:{prompt:'0',completion:'0'}};
const mapping={q1:'f1',q2:'f2',q3:'f3',q4:'f4',q5:null};
test('reject paid/unknown/nonzero ancillary pricing',()=>{
 assert.ok(eligible(model));
 for(const patch of [{id:'fixture/paid'},{pricing:{prompt:'0'}},{pricing:{prompt:'0',completion:'0',request:'0.01'}},{pricing:{prompt:false,completion:'0'}},{supported_parameters:[]}])assert.ok(!eligible({...model,...patch}));
});
test('zero caps and no fallback',()=>{const p=payload(model);assert.deepEqual(p.provider.max_price,{prompt:0,completion:0});assert.equal(p.provider.allow_fallbacks,false);assert.equal(p.models,undefined);});
test('cost identity and semantic oracle',()=>{
 const reply={model:model.id,usage:{cost:0},choices:[{message:{content:JSON.stringify(mapping)}}]};
 assert.deepEqual(validate(reply,model.id),mapping);
 assert.deepEqual(validate({...reply,model:'fixture/test'},model.id),mapping);
 for(const patch of [{model:'other:free'},{usage:{}},{usage:{cost:0.01}},{choices:[{message:{content:JSON.stringify({...mapping,q5:'f1'})}}]}])assert.throws(()=>validate({...reply,...patch},model.id));
});
test('single 429 request persists cooldown across calls',async()=>{
 const root=mkdtempSync(join(tmpdir(),'free-probe-'));let requests=0;
 try{
  const fetcher=async url=>{requests++;return url.endsWith('/models')?new Response(JSON.stringify({data:[model]})):new Response('{}',{status:429,headers:{'Retry-After':'120'}});};
  const args={key:'SYNTHETIC',statePath:join(root,'cooldown.json'),fetcher,now:1000};
  assert.equal((await probe(args)).reason,'rate_limited');assert.equal((await probe({...args,now:2000})).reason,'cooldown_active');assert.equal(requests,2);
 }finally{rmSync(root,{recursive:true});}
});
test('missing key sends no traffic',async()=>assert.equal((await probe({key:null,fetcher:()=>assert.fail('network called')})).inference_requests,0));
test('retry-after parses date and malformed input',()=>{assert.equal(retryDelay(new Headers({'retry-after':'broken'})),60);assert.equal(retryDelay(new Headers({'retry-after':'Thu, 01 Jan 1970 00:03:20 GMT'}),100000),100);});
