import test from 'node:test';
import assert from 'node:assert/strict';
import {allowedUrl,cleanEndpoint,schemaOnly,safeFields,actionPolicy,buildActions} from '../autoapply/portal_observer.mjs';
import {mapUnfamiliar} from '../autoapply/generic_autofill.mjs';
test('only exact observed origins accepted',()=>{
 assert.ok(allowedUrl('https://www.naukri.com/registration/createAccount'));
 for(const url of ['https://naukri.com.evil.test/','https://user:pass@naukri.com/','http://naukri.com/'])assert.equal(allowedUrl(url),false);
});
test('request metadata strips query and opaque identifiers',()=>{
 const clean=cleanEndpoint('https://www.naukri.com/api/123456789?email=secret@example.test&token=SECRET');
 assert.equal(clean,'https://www.naukri.com/api/[id]');assert.ok(!clean.includes('SECRET'));
});
test('observed javascript placeholders cannot crash or authorize navigation',()=>{
 for(const href of ['javascript:void(0)','javascript:;','nullvoid(0)','null;','[non-http-url]']){
  assert.equal(allowedUrl(href),false);
  assert.equal(actionPolicy({label:'Add missing details',href},'navigation').can_execute,false);
 }
 assert.equal(cleanEndpoint('javascript:void(0)'),'[non-http-url]');
});
test('JSON capture keeps types without response values',()=>{
 const schema=schemaOnly({email:'PRIVATE',token:'SECRET',count:42,records:[{name:'PRIVATE NAME'}]});
 assert.deepEqual(schema,{email:'string',token:'string',count:'number',records:[{name:'string'}]});
 assert.ok(!JSON.stringify(schema).includes('PRIVATE'));
});
test('model snapshot omits values and native identifiers',()=>{
 const fields=safeFields({fields:[{id:'co1',label:'Email',type:'email',value:'PRIVATE',nativeId:'private-id'}]});
 assert.equal(fields[0].value,undefined);assert.equal(fields[0].nativeId,undefined);
});
test('model navigation label never overrides a final-action guard',()=>{
 for(const label of ['Apply','Apply on company site','Register now','Send OTP','Save profile','I agree'])assert.equal(actionPolicy({label,type:'button'},'navigation').can_execute,false);
 assert.equal(actionPolicy({label:'Password',type:'password'},'navigation').action,'manual_credential_entry');
});
test('read-only destinations do not authorize unrelated profile actions',()=>{
 assert.equal(actionPolicy({label:'Login',href:'https://www.naukri.com/nlogin/login'},'navigation').can_execute,true);
 assert.equal(actionPolicy({label:'Profile',href:'https://www.naukri.com/mnjuser/profile'},'navigation').can_execute,false);
 assert.equal(actionPolicy({label:'Company',href:'https://employer.example/'},'navigation').can_execute,false);
});
test('model uses requirement-classification instructions without candidate values',async()=>{
 const model={id:'test/model:free',architecture:{output_modalities:['text']},supported_parameters:['response_format'],pricing:{prompt:'0',completion:'0'}};
 const fetcher=async(url,args)=>{
  if(url.endsWith('/models'))return new Response(JSON.stringify({data:[model]}));
  const body=JSON.parse(args.body);assert.ok(body.messages[0].content.startsWith('Classify each observed field'));
  return new Response(JSON.stringify({model:model.id,usage:{cost:0},choices:[{message:{content:'{"co0":"mobile"}'}}]}));
 };
 const result=await mapUnfamiliar([{id:'co0',label:'Mobile number',type:'tel'}],{mobile:'Candidate mobile number'},{key:'SYNTHETIC',purpose:'requirements',modelId:model.id,statePath:'/tmp/nonexistent-portal-observer-test-state',fetcher});
 assert.equal(result.status,'passed');assert.equal(result.mapping.co0,'mobile');
});
