import test from 'node:test';
import assert from 'node:assert/strict';
import {observationRequest,inspectQueue,createObservationPolicy} from '../autoapply/naukri_recon.mjs';
const root='https://www.naukri.com';
const config=root+'/cloudgateway-ccs/inventory-management-services/v2/page/pagename/ni-desktop-profile';
test('action-bearing job query flags cannot enter the read-only browser',()=>{
 for(const query of ['showLB=1','regToApply=1','regToS2J=1','redirectTo=https%3A%2F%2Fexample.invalid','ShowLB=0']){
  assert.equal(createObservationPolicy()({url:root+'/job-listings-example-271126010696?'+query,method:'GET',navigation:true}).allow,false);
 }
 assert.equal(createObservationPolicy()({url:root+'/data-engineer-jobs-in-pune?k=data%20engineer&l=pune',method:'GET',navigation:true}).allow,true);
});
test('observed apply response redirect and workflow initialization are not read-only navigation',()=>{
 for(const [method,path] of [['GET','/myapply/showAcp?jquery=1&file=123'],['GET','/cloudgateway-workflow/workflow-services/apply-workflow/v1/status'],['POST','/cloudgateway-workflow/workflow-services/apply-workflow/v1/apply'],['PUT','/cloudgateway-mynaukri/jobseeker-follow-services/v0/companygroups/123/followers/self'],['DELETE','/cloudgateway-mynaukri/jobseeker-follow-services/v0/companygroups/123/followers/self']]){
  assert.equal(createObservationPolicy()({url:root+path,method,navigation:method==='GET'}).allow,false);
 }
});
test('only one exact profile configuration read is permitted per context',()=>{
 const policy=createObservationPolicy();
 assert.equal(policy({url:config+'?sync=1',method:'POST'}).allow,false);
 assert.equal(policy({url:config,method:'POST'}).allow,true);
 assert.deepEqual(policy({url:config,method:'POST'}),{allow:false,reason:'profile_configuration_budget_exhausted'});
 assert.equal(policy({url:root+'/',method:'GET'}).allow,true);
 assert.equal(createObservationPolicy()({url:config,method:'POST'}).allow,true);
});
test('profile configuration exception cannot authorize update variants or lookalikes',()=>{
 assert.equal(observationRequest({url:config,method:'POST'}).allow,true);
 for(const url of [config+'?partial=true',config+'/',config.replace('www.naukri.com','www.naukri.com.evil.test'),config.replace('ni-desktop-profile','other-page')])assert.equal(observationRequest({url,method:'POST'}).allow,false);
 assert.equal(observationRequest({url:config,method:'PUT'}).allow,false);
});
test('application, uploads, verification and arbitrary writes remain blocked',()=>{
 for(const [method,path] of [['POST','/cloudgateway-workflow/workflow-services/apply-workflow/v1/apply'],['GET','/api/apply'],['POST','/api/upload'],['POST','/api/users/self'],['GET','/api/generate-otp']])assert.equal(observationRequest({url:root+path,method}).allow,false);
 assert.equal(observationRequest({url:'https://employer.example/',method:'GET',navigation:true}).allow,false);
});
test('queue deduplicates before inspection and continues after an individual failure',async()=>{
 const job=id=>root+'/job-listings-example-'+id;
 const urls=[job('111111111111'),job('111111111111')+'?source=duplicate',job('222222222222'),job('333333333333'),job('444444444444')];
 const visited=[];
 const result=await inspectQueue(urls,async job=>{visited.push(job.posting_id);if(visited.length===1)throw Error('broken page');return {status:'native_apply_entry'};});
 assert.deepEqual(visited,['111111111111','222222222222','333333333333']);
 assert.equal(result.discovered,4);assert.equal(result.duplicate_or_invalid_links_removed,1);
 assert.equal(result.jobs[0].status,'inspection_failed');assert.equal(result.jobs[2].status,'native_apply_entry');
});
