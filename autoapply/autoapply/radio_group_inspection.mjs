// Read-only analysis of explicit ARIA radio groups missed by name-based extraction.
// Do not retag controls, choose answers, or allow writes on a real origin.
const normalize=s=>String(s??'').trim().replace(/\s+/g,' ').toLowerCase();

export function describeSplitRadioGroups(fields, members){
 const byId=new Map(fields.map(f=>[f.id,f]));
 const groups=new Map();
 for(const m of members){
  if(!Number.isInteger(m.group_index)||m.group_index<0)continue;
  if(!groups.has(m.group_index))groups.set(m.group_index,[]);
  groups.get(m.group_index).push(m);
 }
 const observed=[];
 for(const [group_index,rows] of groups){
  if(rows.length<2)continue;
  const ids=rows.map(m=>m.field_id);
  if(new Set(ids).size!==ids.length)continue; // already grouped or ambiguous
  const controls=ids.map(id=>byId.get(id));
  if(controls.some(f=>!f||f.type!=='radio'||f.options?.length!==1))continue;
  const labels=new Set(controls.map(f=>normalize(f.label)));
  if(labels.size!==1||labels.has(''))continue;
  const options=controls.map(f=>f.options[0]);
  if(options.some(o=>!normalize(o))||new Set(options.map(normalize)).size!==options.length)continue;
  if(rows.some((m,i)=>normalize(m.option_label)!==normalize(options[i])))continue;
  observed.push({group_index,label:controls[0].label,member_ids:ids,options,
   same_label_other_controls:fields.filter(f=>!ids.includes(f.id)&&normalize(f.label)===normalize(controls[0].label)).map(f=>f.id),
   status:'observed_split_group',interaction_authorized:false});
 }
 return observed;
}

export async function inspectSplitRadioGroups(page,fields){
 const members=await page.evaluate(()=>{
  const groups=[...document.querySelectorAll('[role="radiogroup"]')];
  return groups.flatMap((group,group_index)=>[...group.querySelectorAll('input[type=radio]')]
   .filter(el=>el.closest('[role="radiogroup"]')===group)
   .map(el=>({group_index,field_id:el.getAttribute('data-co-field'),option_label:el.getAttribute('data-co-option')})));
 });
 return describeSplitRadioGroups(fields,members);
}
