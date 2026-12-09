import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mapUnfamiliar} from '../autoapply/generic_autofill.mjs';
import {isFieldEligibleForCrystallization, resolveFieldsWithProgressiveCrystallization} from '../autoapply/crystallizer.mjs';

const model={id:'fixture/privacy:free',architecture:{output_modalities:['text']},supported_parameters:['response_format'],pricing:{prompt:'0',completion:'0'}};
const field=(id,label,type='text')=>({id,label,type,required:true});

async function mappingCase(fields,facts,mapping,assertPayload,options={}){
 const root=mkdtempSync(join(tmpdir(),'model-privacy-'));
 const requests=[];
 try{
  const fetcher=async(url,request)=>{
   requests.push(url);
   if(url.endsWith('/models'))return new Response(JSON.stringify({data:[model]}));
   const body=JSON.parse(request.body);
   assertPayload(body);
   return new Response(JSON.stringify({model:model.id,usage:{cost:0},choices:[{message:{content:JSON.stringify(mapping)}}]}));
  };
  const result=await mapUnfamiliar(fields,facts,{key:'SYNTHETIC_ONLY',modelId:model.id,statePath:join(root,'cooldown.json'),fetcher,...options});
  return {result,requests};
 }finally{rmSync(root,{recursive:true,force:true});}
}

test('fact mapping sends schema only and preserves local values',async()=>{
 const sentinel='DO_NOT_TRANSMIT_CANDIDATE_SENTINEL_349ef5';
 const facts={name:sentinel,email:sentinel+'@example.invalid',city:sentinel,experience:9,notice_days:30,nested:{answer:sentinel}};
 const before=structuredClone(facts);
 const {result,requests}=await mappingCase([field('q1','Which city do you presently call home?')],facts,{q1:'city'},body=>{
  assert.ok(!JSON.stringify(body).includes(sentinel));
  const content=JSON.parse(body.messages[1].content);
  assert.equal(content.facts,undefined);
  assert.deepEqual(content.fact_schema.city,{type:'string',description:'Verified current city of residence.'});
  assert.equal(content.fact_schema.experience.type,'number');
  assert.equal(content.fact_schema.nested.type,'unsupported');
  assert.ok(!JSON.stringify(content.fact_schema).includes('349ef5'));
 });
 assert.equal(result.status,'passed');
 assert.deepEqual(result.mapping,{q1:'city'});
 assert.equal(requests.length,2);
 assert.deepEqual(facts,before);
});

test('known and protected facts do not invoke a model',async()=>{
 const result=await mapUnfamiliar([
  field('name','Full name'),field('email','Email address','email'),
  field('salary','Expected annual CTC'),field('resume','Upload resume','file'),
  field('missing','Notice period')
 ],{name:'Synthetic Candidate',email:'candidate@example.invalid'},{fetcher:()=>assert.fail('Known fields must stay local')});
 assert.equal(result.status,'passed');
 assert.equal(result.inference_requests,0);
 assert.deepEqual(result.mapping,{name:'name',email:'email',salary:null,resume:null,missing:null});
});

test('mixed facts send only unfamiliar fields and merge deterministic answers',async()=>{
 const {result}=await mappingCase([field('known','Full name'),field('unknown','Which city do you presently call home?')],{name:'PRIVATE_NAME_SENTINEL',city:'PRIVATE_CITY_SENTINEL'},{unknown:'city'},body=>{
  const content=JSON.parse(body.messages[1].content);
  assert.deepEqual(content.fields.map(item=>item.id),['unknown']);
  assert.ok(!JSON.stringify(body).includes('PRIVATE_'));
 });
 assert.deepEqual(result.mapping,{known:'name',unknown:'city'});
});

test('requirements expose structural category descriptions rather than caller values',async()=>{
 const sentinel='DO_NOT_TRANSMIT_REQUIREMENT_SENTINEL';
 const {result}=await mappingCase([field('edit','Edit basic details')],{profile_update:sentinel,experience:{answer:sentinel}},{edit:'profile_update'},body=>{
  assert.ok(body.messages[0].content.startsWith('Classify each observed field'));
  const content=JSON.parse(body.messages[1].content);
  assert.equal(content.fact_schema,undefined);
  assert.equal(content.facts,undefined);
  assert.equal(content.category_schema.profile_update.type,'requirement_category');
  assert.match(content.category_schema.profile_update.description,/Edit or save candidate profile/);
  assert.ok(!JSON.stringify(body).includes(sentinel));
 },{purpose:'requirements'});
 assert.equal(result.status,'passed');
 assert.equal(result.mapping.edit,'profile_update');
});

test('mapping rejects invented references and missing or extra pending keys',async()=>{
 for(const mapping of [{q1:'invented'},{},{q1:'city',extra:'city'}]){
  const {result}=await mappingCase([field('q1','Where do you reside?')],{city:'LOCAL_VALUE'},mapping,()=>{});
  assert.equal(result.status,'blocked');
  assert.ok(['invalid_mapping_references','wrong_mapping_keys'].includes(result.reason));
 }
});

test('empty fact registry and invalid registry IDs send no model traffic',async()=>{
 const noNetwork={key:'SYNTHETIC_ONLY',fetcher:()=>assert.fail('No model request expected')};
 assert.deepEqual((await mapUnfamiliar([field('q1','Unknown certification')],{},noNetwork)).mapping,{q1:null});
 assert.equal((await mapUnfamiliar([field('q1','Unknown')],{'not a schema ID':'PRIVATE'},noNetwork)).reason,'invalid_fact_id');
 assert.equal((await mapUnfamiliar([field('q1','Unknown')],{},{...noNetwork,purpose:'execute'})).reason,'unsupported_purpose');
});

test('outbound PII scrubber redacts local facts, emails, phones, IDs, URLs, and caps lengths before OpenRouter and onCacheStore',async()=>{
 const facts={name:'Aarav Sharma',city:'Bengaluru'};
 const longLabel='Describe your work for aarav sharma at alice@example.invalid call +91 98765 43210 ref ABCDE1234F id 123-45-6789 code 1234 5678 9012 https://private.example.invalid/profile '+'x'.repeat(300);
 const longOption='Option for Bengaluru via bob@example.invalid 9876543210 www.example.invalid/doc '+'y'.repeat(160);
 const storedFields=[];
 const {result}=await mappingCase(
  [{id:'q1',label:longLabel,type:'select',required:true,options:[longOption]}],
  facts,
  {q1:'city'},
  body=>{
   const serialized=JSON.stringify(body);
   for(const secret of ['aarav sharma','Aarav Sharma','Bengaluru','alice@example.invalid','bob@example.invalid','98765 43210','9876543210','ABCDE1234F','123-45-6789','1234 5678 9012','https://private.example.invalid','www.example.invalid']){
    assert.ok(!serialized.includes(secret),`leaked ${secret}`);
   }
   const content=JSON.parse(body.messages[1].content);
   assert.ok(content.fields[0].label.length<=240);
   assert.ok(content.fields[0].options[0].length<=120);
   assert.ok(content.fields[0].label.includes('[REDACTED]'));
   assert.ok(content.fields[0].options[0].includes('[REDACTED]'));
  },
  {onCacheStore:scrubbedField=>storedFields.push(scrubbedField)}
 );
 assert.equal(result.status,'passed');
 assert.equal(storedFields.length,1);
 assert.ok(!storedFields[0].label.includes('alice@example.invalid'));
 assert.ok(!storedFields[0].label.includes('ABCDE1234F'));
 assert.ok(!storedFields[0].options[0].includes('Bengaluru'));
 assert.ok(storedFields[0].label.length<=240);
 assert.ok(storedFields[0].options[0].length<=120);
});

test('requirements purpose also scrubs PII from labels and options before sending',async()=>{
 const {result}=await mappingCase(
  [{id:'btn1',label:'Verify alice.req@example.invalid via +1 (555) 123-4567 https://portal.example.invalid/auth',type:'button',required:false,options:['Send to 123-45-6789']}],
  {verification_request:'Request verification'},
  {btn1:'verification_request'},
  body=>{
   const serialized=JSON.stringify(body);
   for(const secret of ['alice.req@example.invalid','555','123-4567','https://portal.example.invalid','123-45-6789']){
    assert.ok(!serialized.includes(secret),`leaked ${secret}`);
   }
  },
  {purpose:'requirements'}
 );
 assert.equal(result.status,'passed');
 assert.equal(result.mapping.btn1,'verification_request');
});


test('Fix #8 privacy: EEO/password/OTP/gov-ID stay blocked while non-PII CTC/work-auth reach Type 2', async () => {
  const fields = [
    { id: 'f_ctc', label: 'Expected CTC in LPA', type: 'select', options: ['15-20 LPA', '20-25 LPA'] },
    { id: 'f_auth', label: 'Are you legally authorized to work in India?', type: 'select', options: ['Yes', 'No'] },
    { id: 'f_eeo', label: 'Race / Ethnicity (EEO)', type: 'select', options: ['Prefer not to say'] },
    { id: 'f_pwd', label: 'Account Password', type: 'password' },
    { id: 'f_otp', label: 'Enter 6-digit OTP', type: 'text' },
    { id: 'f_pan', label: 'PAN Card Number', type: 'text' },
  ];

  assert.equal(isFieldEligibleForCrystallization(fields[0]), true);
  assert.equal(isFieldEligibleForCrystallization(fields[1]), true);
  for (const blocked of fields.slice(2)) {
    assert.equal(isFieldEligibleForCrystallization(blocked), false);
  }

  let sentLabels = [];
  const res = await resolveFieldsWithProgressiveCrystallization({
    fields,
    atsFacts: {
      name: 'Nikita Synthetic',
      email: 'nikita@example.test',
      expected_ctc_lpa: 18,
      work_authorization: 'Yes',
    },
    apiKey: 'SYNTHETIC_ONLY',
    fetcher: async (_url, req) => {
      const body = JSON.parse(req.body);
      const userPayload = JSON.parse(body.messages[1].content);
      sentLabels = userPayload.fields.map(f => f.label);
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify({
                resolutions: [
                  { field_id: 'f_ctc', mode: 'option_select', selected_option: '15-20 LPA', grounded_fact_keys: ['expected_ctc_lpa'], confidence: 0.95 },
                  { field_id: 'f_auth', mode: 'option_select', selected_option: 'Yes', grounded_fact_keys: ['work_authorization'], confidence: 0.95 },
                ],
              }),
            },
          }],
        }),
      };
    },
  });

  assert.deepEqual(sentLabels, ['Expected CTC in LPA', 'Are you legally authorized to work in India?']);
  assert.equal(res.resolved.get('f_ctc').value, '15-20 LPA');
  assert.equal(res.resolved.get('f_auth').value, 'Yes');
  assert.equal(res.stats.skipped_ineligible, 4);
});


test('Fix #8 compound guard: blocks compound sensitive/legal/demographic fields even when mixed with salary/work-auth', () => {
  assert.equal(isFieldEligibleForCrystallization({ id: 'c1', label: 'Expected salary and security clearance level', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'c2', label: 'Medical condition affecting compensation', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'c3', label: 'Nationality and work authorization', type: 'select', options: ['Yes', 'No'] }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'c4', label: 'Driver\'s license and sponsorship requirement', type: 'text' }), false);
  assert.equal(isFieldEligibleForCrystallization({ id: 'c5', label: 'Expected CTC in LPA', type: 'select', options: ['15-20 LPA'] }), true);
  assert.equal(isFieldEligibleForCrystallization({ id: 'c6', label: 'Do you require visa sponsorship?', type: 'select', options: ['Yes', 'No'] }), true);
});
