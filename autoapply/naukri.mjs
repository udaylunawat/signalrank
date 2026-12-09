// Read-only contracts derived from observed public and signed-in Naukri controls.
const NAUKRI_EXTERNAL_APPLY_RE = /^(?:apply\s+on\s+(?:company|employer|career)(?:'s)?\s+(?:web)?site|apply\s+externally|visit\s+company\s+(?:web)?site(?:\s+to\s+apply)?|go\s+to\s+company\s+(?:web)?site)$/i;
const NAUKRI_NATIVE_APPLY_RE = /^(?:apply|apply\s+now|quick\s+apply|easy\s+apply)$/i;
const NAUKRI_CLOSED_HEADING_RE = /job.*(?:expired|closed|no longer available|no longer accepting)|position.*(?:closed|filled)/i;
const NAUKRI_CLOSED_BODY_RE = /\b(?:this job has expired|job (?:has )?(?:expired|closed)|job is no longer available|no longer accepting applications|posting (?:is )?closed|position has been filled)\b/i;

function isExternalHrefOffNaukri(rawHref) {
  if (typeof rawHref !== 'string' || !/^https?:\/\//i.test(rawHref.trim())) return false;
  try {
    const host = new URL(rawHref.trim()).hostname.toLowerCase();
    return host !== 'naukri.com' && !host.endsWith('.naukri.com');
  } catch {
    return false;
  }
}

export function postingIdentity(url){
 const parsed=new URL(url);
 if(parsed.protocol!=='https:'||!['www.naukri.com','naukri.com'].includes(parsed.hostname)||parsed.username||parsed.password)throw Error('Unsupported Naukri URL');
 const match=/^\/job-listings-.+-(\d{12})\/?$/.exec(parsed.pathname);
 if(!match)throw Error('Missing observed posting identity');
 return {portal:'naukri',posting_id:match[1],key:'naukri:'+match[1],canonical_url:'https://www.naukri.com'+parsed.pathname.replace(/\/$/,'')};
}
export function classifyObservedPage({headings=[],buttons=[],links=[],inputs=[],bodyText='',hasExternalApplyLink=false}={}){
 const normLinks=Array.isArray(links)?links.map(l=>typeof l==='string'?{text:l.trim(),href:''}:{text:String(l?.text??'').trim(),href:String(l?.href??'').trim()}):[];
 const allActionTexts=[...buttons.map(t=>String(t??'').trim()),...normLinks.map(l=>l.text)].filter(Boolean);
 const body=String(bodyText??'');
 if(inputs.some(f=>f.type==='password')||buttons.some(t=>/^get otp$|^use otp to login$/i.test(String(t??'').trim())))return {status:'authentication_required',auto_submit:false};
 if(buttons.some(t=>/^(?:already )?applied(?:\s+on\b.*)?$/i.test(String(t??'').trim()))||headings.some(t=>/\b(?:you have |you've )?already applied\b/i.test(String(t??'')))||/\b(?:you have |you've )?already applied\b/i.test(body))return {status:'already_applied_observed',reconciliation_required:true,auto_submit:false};
 if(headings.some(t=>NAUKRI_CLOSED_HEADING_RE.test(String(t??'')))||NAUKRI_CLOSED_BODY_RE.test(body))return {status:'closed',auto_submit:false};
 const hasExternalControl=Boolean(hasExternalApplyLink)||allActionTexts.some(t=>NAUKRI_EXTERNAL_APPLY_RE.test(t))||normLinks.some(l=>NAUKRI_NATIVE_APPLY_RE.test(l.text)&&isExternalHrefOffNaukri(l.href));
 if(hasExternalControl)return {status:'employer_redirect_entry',final_action_semantics:'unverified',possible_side_effects:['follow_company','application_workflow_redirect'],auto_submit:false};
 if(allActionTexts.some(t=>/^(?:login|sign\s*in|register)\s+to\s+apply$/i.test(t)))return {status:'authentication_entry_observed',auto_submit:false};
 if(buttons.some(t=>NAUKRI_NATIVE_APPLY_RE.test(String(t??'').trim())))return {status:'native_apply_entry',final_action_semantics:'unverified',possible_side_effects:['follow_company','application_workflow_start'],auto_submit:false};
 if(buttons.some(t=>/^continue with google$/i.test(String(t??'').trim())))return {status:'authentication_entry_observed',auto_submit:false};
 return {status:'public_page_only',auto_submit:false};
}
export function uniquePostings(urls){
 const seen=new Set(),result=[];
 for(const url of urls){try{const job=postingIdentity(url);if(!seen.has(job.key)){seen.add(job.key);result.push(job);}}catch{}}
 return result;
}
