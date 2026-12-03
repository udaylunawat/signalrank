import test from 'node:test';
import assert from 'node:assert/strict';
import {describeSplitRadioGroups} from '../autoapply/radio_group_inspection.mjs';
const fields=[
 {id:'co2',type:'radio',label:'Work status',options:['Fresher']},
 {id:'co3',type:'radio',label:'Work status',options:['Experienced']},
 {id:'co4',type:'radio',label:'Current location',options:['India']},
 {id:'co5',type:'radio',label:'Current location',options:['Outside India']},
 {id:'co6',type:'text',label:'Current location'}
];
const member=(group_index,field_id,option_label)=>({group_index,field_id,option_label});
const rows=[member(0,'co2','Fresher'),member(0,'co3','Experienced'),member(1,'co4','India'),member(1,'co5','Outside India')];
test('captured Naukri split-group schema: two explicit groups, separate location input',()=>{
 const result=describeSplitRadioGroups(fields,rows);
 assert.equal(result.length,2);
 assert.deepEqual(result[0].options,['Fresher','Experienced']);
 assert.deepEqual(result[1].options,['India','Outside India']);
 assert.deepEqual(result[1].same_label_other_controls,['co6']);
 assert.ok(result.every(x=>x.interaction_authorized===false));
});
test('same label in different structural groups is never merged',()=>{
 assert.deepEqual(describeSplitRadioGroups(fields,[member(0,'co2','Fresher'),member(1,'co3','Experienced')]),[]);
});
test('unmapped group member blocks incomplete grouping',()=>{
 assert.deepEqual(describeSplitRadioGroups(fields,[...rows.slice(0,2),member(0,null,null)]),[]);
});
test('option mismatch and repeated member fail closed',()=>{
 assert.deepEqual(describeSplitRadioGroups(fields,[member(0,'co2','wrong'),rows[1]]),[]);
 assert.deepEqual(describeSplitRadioGroups(fields,[rows[0],rows[0]]),[]);
});
test('distinct questions sharing a fieldset do not merge',()=>{
 assert.deepEqual(describeSplitRadioGroups(fields,[rows[0],member(0,'co4','India')]),[]);
});
