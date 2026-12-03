// Interpret manually observed or automatically captured structure without sending
// candidate values, full HTML, scripts, cookies, or network payloads to the model.
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {parseEnv} from 'node:util';
import {mapUnfamiliar} from '../autoapply/generic_autofill.mjs';
import {categories,buildActions,safeFields} from '../autoapply/portal_observer.mjs';
const snapshotPath=process.argv[2],keyPath=process.argv[3];
if(!snapshotPath||!keyPath)throw Error('Usage: node scripts/career_ops_interpret_observation.mjs structure.json private-key.env');
const raw=JSON.parse(readFileSync(snapshotPath,'utf8'));
const snapshot={fields:safeFields(raw),controls:raw.controls.map(({id,label,type,href,kind})=>({id,label,type,href,kind}))};
const limitIndex=process.argv.indexOf('--limit');const limit=limitIndex>=0?Number(process.argv[limitIndex+1]):8;
if(!Number.isInteger(limit)||limit<1||limit>20)throw Error('Limit must be 1..20');
const onlyIndex=process.argv.indexOf('--only');const selected=onlyIndex>=0?new Set((process.argv[onlyIndex+1]??'').split(',')):null;
const observed=[...snapshot.fields,...snapshot.controls];
if(selected&&[...selected].some(id=>!observed.some(item=>item.id===id)))throw Error('Unknown observed control ID');
const items=observed.filter(item=>!selected||selected.has(item.id)).slice(0,limit).map(({id,label,type,options})=>({id,label,type,options}));
const key=parseEnv(readFileSync(keyPath,'utf8')).OPENROUTER_API_KEY;
const model=await mapUnfamiliar(items,categories,{key,purpose:'requirements',statePath:'private/career-ops-lab/portal-planning-cooldown.json'});
const result={source:snapshotPath,model_items:items.length,model:{...model,mapping:undefined},actions:buildActions(snapshot,model.mapping??{}),executed_actions:0};
mkdirSync('private/career-ops-lab',{recursive:true});writeFileSync('private/career-ops-lab/requirements-and-interactions.json',JSON.stringify(result,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(result,null,2));process.exitCode=model.status==='passed'?0:2;
