// India-oriented synthetic fixture against unmodified Career-Ops prompt/normalizer.
import assert from "node:assert/strict";
import { readFileSync,writeFileSync } from "node:fs";
import { buildAnswerPrompt } from "../vendor/career_ops/web/src/lib/apply/answer-prompt.mjs";
import { toAnswers } from "../vendor/career_ops/web/src/lib/apply/planner-answers.mjs";
const root="private/career-ops-lab/fixtures";
const profiles=JSON.parse(readFileSync(root+"/profiles.json","utf8"));
const fields=[
 {id:"name",type:"text",label:"Full name",required:true},
 {id:"email",type:"email",label:"Email address",required:true},
 {id:"experience",type:"number",label:"Total years of experience",required:true},
 {id:"current_ctc",type:"number",label:"Current annual CTC in INR",required:true},
 {id:"expected_ctc",type:"number",label:"Expected annual CTC in INR",required:true},
 {id:"notice",type:"select",label:"Notice period",required:true,options:["Immediate","30 days","60 days","90 days"]},
 {id:"cert",type:"radio",label:"Do you have AWS certification?",required:true,options:["Yes","No"]},
 {id:"resume",type:"file",label:"Resume",required:true}
];
const prompt=buildAnswerPrompt({title:"TEST ONLY - Data Engineer - Pune",fields});
assert.ok(prompt.includes("Current annual CTC in INR") && prompt.includes("Notice period"));
assert.ok(prompt.includes("NEVER fill legal / visa / work-authorization / salary"));
for(const candidate of profiles){
 // Mocked response only, illustrating upstream review boundary. No model was called.
 const output=toAnswers({
  name:{value:candidate.name,needs_confirmation:false},
  email:{value:candidate.email,needs_confirmation:false},
  experience:{value:String(candidate.experience_years),needs_confirmation:false},
  current_ctc:{value:"",needs_confirmation:true},expected_ctc:{value:"",needs_confirmation:true},
  notice:{value:candidate.notice_days+" days",needs_confirmation:false},
  cert:{value:"",needs_confirmation:true}
 });
 assert.equal(output.current_ctc.needs_confirmation,true);
 assert.equal(output.expected_ctc.value,"");
 assert.equal(output.cert.needs_confirmation,true);
 assert.ok(fields.find(f=>f.id==="notice").options.includes(output.notice.value));
}
writeFileSync(root+"/india-fields.json",JSON.stringify(fields,null,2)+"\n");
console.log("Two synthetic Indian profiles: prompt construction and mocked answer normalization passed. Upstream salary confirmation rule is explicit; actual model accuracy and native portal forms not tested.");
