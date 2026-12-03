import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { discover, propose, fillVerified } from '../autoapply/generic_autofill.mjs';

function fixture(mode) {
  const radio = option => `<label><input type="radio" name="${randomBytes(8).toString('hex')}" ${option === 'Fresher' ? 'checked' : ''}>${option}</label>`;
  const work = `<fieldset role=radiogroup aria-label="Work status">${radio('Fresher')}${radio('Experienced')}</fieldset>`;
  const region = `<fieldset role=radiogroup aria-label="Current location">${radio('India')}${radio('Outside India')}</fieldset>`;
  const city = '<label>Current location<input name=suggestor class=sugInp aria-label="Current location"></label>';
  const questions = mode === 'sharedrow' ? `<section>${work}${region}${city}</section>` : `${work}<section>${region}${city}</section>`;
  const linked = mode === 'linked' ? '<section><label>City of residence<input role=combobox aria-autocomplete=list aria-controls=city-options></label><div id=city-options role=listbox hidden></div></section>' : '';
  return `<!doctype html><meta charset=utf-8><title>Controlled generic editor</title>
    <form><label>Name<input name="${randomBytes(8).toString('hex')}"></label>
    ${questions}
    ${linked}
    <button type=submit>Save</button></form><script>
    let saves=0;document.querySelector('form').onsubmit=event=>{event.preventDefault();saves++};window.saves=()=>saves;
    document.querySelectorAll('[role=radiogroup] input').forEach(input=>input.addEventListener('change',()=>{
      if(${JSON.stringify(mode)}!=='nonexclusive')input.closest('[role=radiogroup]').querySelectorAll('input').forEach(other=>other.checked=other===input);
    }));
    const combo=document.querySelector('[role=combobox]'),box=document.querySelector('[role=listbox]');
    if(combo)combo.addEventListener('input',()=>{box.hidden=false;box.innerHTML='<div role=option>Pune</div>';
      box.firstElementChild.onclick=()=>{combo.value='Pune';box.firstElementChild.setAttribute('aria-selected','true')};});
    </script>`;
}
let serverWrites = 0;
const server = createServer((request, response) => {
  if (request.method !== 'GET') { serverWrites++; response.writeHead(405); return response.end(); }
  response.writeHead(200, { 'Content-Type': 'text/html' }); response.end(fixture(request.url.slice(1)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const results = [];
let browser;
try {
  browser = await chromium.launch(browserOptions({ headless: true }));
  const context = await browser.newContext();
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  for (const mode of ['known', 'unknown', 'changed', 'nonexclusive', 'sharedrow', 'linked']) {
    const page = await context.newPage();
    try {
      await page.goto(base + '/' + mode);
      const form = await discover(page);
      const facts = { name: 'Synthetic Candidate', residence_region: 'India', city: 'Pune' };
      if (mode !== 'unknown') facts.work_status = 'Experienced';
      const proposals = propose(form, facts);
      assert.equal(proposals.find(item => item.field.type === 'text' && item.field.label === 'Current location').reason, 'unqualified_autocomplete');
      if (mode === 'changed') {
        await page.getByRole('radiogroup', { name: 'Work status' }).evaluate(group => group.insertAdjacentHTML('beforeend', '<label><input type=radio name=new>New option</label>'));
        await assert.rejects(fillVerified(page, form, proposals), /changed/);
        assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), '');
      } else if (mode === 'nonexclusive') {
        await assert.rejects(fillVerified(page, form, proposals), /exclusive/);
      } else {
        const result = await fillVerified(page, form, proposals);
        assert.ok(result.blocked.some(item => item.reason === 'unqualified_autocomplete'));
        assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), facts.name);
        if (mode === 'unknown') assert.ok(result.blocked.some(item => item.label === 'Work status'));
        else assert.ok(result.filled.some(item => item.label === 'Work status' && item.fact === 'work_status'));
        assert.ok(result.filled.some(item => item.label === 'Current location' && item.fact === 'residence_region'));
        if(mode==='linked'){
          assert.ok(result.filled.some(item=>item.label==='City of residence'&&item.fact==='city'));
          assert.equal(await page.getByRole('combobox').inputValue(),'Pune');
          assert.equal(await page.getByRole('option').getAttribute('aria-selected'),'true');
        }
      }
      assert.equal(await page.evaluate(() => window.saves()), 0);
      results.push({ mode, passed: true });
    } finally { await page.close(); }
  }
  assert.equal(serverWrites, 0);
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
const report = { passed: results.length === 6, cases: results, model_requests: 0, profile_saves: 0,
  real_origin_writes: 0, application_requests: serverWrites };
mkdirSync('private/validation', { recursive: true });
writeFileSync('private/validation/structured-generic-check.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify(report));
