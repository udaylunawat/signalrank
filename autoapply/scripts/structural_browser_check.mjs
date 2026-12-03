import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {mkdirSync, writeFileSync} from 'node:fs';
import {extractForm} from '../vendor/career_ops/web/src/lib/apply/extract.ts';
import {chromium} from '../autoapply/browser_runtime.mjs';
import {browserOptions} from '../autoapply/browser_config.mjs';
import {normalizeFormStructure, fillStructuredControl} from '../autoapply/field_structure.mjs';

const id = () => randomBytes(8).toString('hex');
function editor(mode) {
  const names = [id(), id(), id(), id()];
  const option = (label, name) => `<label><input type="radio" name="${name}" value="${label}">${label}</label>`;
  const work = `<section><fieldset role="radiogroup" aria-label="Work status">${option('Fresher', names[0])}${option('Experienced', names[1])}</fieldset></section>`;
  const region = `<fieldset role="radiogroup" aria-label="Current location">${option('India', names[2])}${option('Outside India', names[3])}</fieldset>`;
  const locationText = '<label>Current location<input name="suggestor" class="sugInp" placeholder="Tell us about your current location"></label>';
  const city = mode === 'unrelated' ? `<section>${region}</section><aside>${locationText}</aside>` : `<section class="location-question">${region}${locationText}</section>`;
  const controlled = `<section><label>Preferred city<input id="${id()}" role="combobox" aria-autocomplete="list" aria-controls="cities" autocomplete="off"></label><div id="cities" role="listbox" hidden></div></section>`;
  const body = mode === 'reordered' ? city + work + controlled : work + city + controlled;
  return `<!doctype html><meta charset="utf-8"><title>Controlled editor</title><style>section{margin:20px}label{display:block}[role=option]{padding:6px}</style><form>${body}<button type="submit">Save</button></form><script>
    let saves=0;document.querySelector('form').onsubmit=event=>{event.preventDefault();saves++};
    const mode=${JSON.stringify(mode)};
    document.querySelectorAll('[role=radiogroup] input').forEach(input=>input.addEventListener('change',()=>{
      if(mode!=='nonexclusive')input.closest('[role=radiogroup]').querySelectorAll('input').forEach(peer=>peer.checked=peer===input);
    }));
    const combo=document.querySelector('[role=combobox]'),list=document.querySelector('[role=listbox]');
    combo.addEventListener('input',()=>{
      list.hidden=false;list.innerHTML='';
      list.setAttribute('aria-busy',String(mode==='delayed'));
      const render=()=>{list.setAttribute('aria-busy','false');
      const choices=mode==='missing'?['Mumbai']:mode==='ambiguous'?['Pune','Pune']:['Pune','Mumbai'];
      choices.forEach((text,index)=>{const item=document.createElement('div');item.setAttribute('role','option');item.id='choice'+index;item.textContent=text;
        if(mode==='disabled'&&text==='Pune')item.setAttribute('aria-disabled','true');
        item.onclick=()=>{combo.value=text;if(mode!=='textonly'){list.querySelectorAll('[role=option]').forEach(option=>option.setAttribute('aria-selected',String(option===item)));combo.setAttribute('aria-activedescendant',item.id);}if(mode==='closed')list.remove();};
        list.append(item);
      });};
      if(mode==='delayed')setTimeout(render,150);else if(mode!=='empty')render();
    });
    window.finalActions=()=>saves;
  </script>`;
}

let requests = 0;
const server = createServer((request, response) => {
  if (request.method !== 'GET') { requests++; response.writeHead(405); return response.end(); }
  response.writeHead(200, {'Content-Type': 'text/html'});
  response.end(editor(request.url.slice(1)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const results = [];
let browser;
try {
  browser = await chromium.launch(browserOptions({headless: true}));
  const context = await browser.newContext();
  await context.route('**/*', route => route.request().url().startsWith(base + '/') ? route.continue() : route.abort());
  for (const mode of ['normal', 'reordered', 'nonexclusive', 'missing', 'ambiguous', 'disabled', 'textonly', 'unrelated', 'changedradio', 'changedassociation', 'delayed', 'empty', 'readonly', 'ariadisabled', 'closed', 'changedlabel']) {
    const page = await context.newPage();
    try {
      await page.goto(base + '/' + mode);
      const raw = await extractForm(page);
      const form = await normalizeFormStructure(page, raw);
      const work = form.fields.find(field => field.label === 'Work status');
      const region = form.fields.find(field => field.label === 'Current location' && field.type === 'radio');
      const city = form.fields.find(field => field.label === 'Current location' && field.type === 'text');
      const combo = form.fields.find(field => field.structure?.kind === 'linked_autocomplete');
      assert.equal(work.structure.members.length, 2);
      assert.equal(region.structure.members.length, 2);
      if (mode === 'unrelated') assert.equal(region.structure.distinct_label_peer_ids, undefined);
      else assert.deepEqual(region.structure.distinct_label_peer_ids, [city.id]);
      assert.equal(city.structure.kind, 'unqualified_autocomplete');
      await assert.rejects(fillStructuredControl(page, city, 'Pune'), /unqualified/);
      if (mode === 'changedlabel') {
        await page.getByRole('radiogroup', {name:'Work status',exact:true}).evaluate(group=>group.setAttribute('aria-label','Different question'));
        await assert.rejects(fillStructuredControl(page,work,'Experienced'),/changed/);
      } else if (mode === 'changedradio') {
        await page.getByRole('radiogroup', {name: 'Work status', exact: true}).evaluate(group => group.insertAdjacentHTML('beforeend', '<label><input type="radio" name="new">New option</label>'));
        await assert.rejects(fillStructuredControl(page, work, 'Fresher'), /changed/);
      } else {
        await assert.rejects(fillStructuredControl(page, work, 'Unknown option'), /one exact/);
        await fillStructuredControl(page, work, 'Fresher');
      }
      if (mode === 'nonexclusive') {
        await assert.rejects(fillStructuredControl(page, work, 'Experienced'), /exclusive/);
      } else if (!['changedradio','changedlabel'].includes(mode)) {
        await fillStructuredControl(page, work, 'Experienced');
        await fillStructuredControl(page, region, 'India');
        await fillStructuredControl(page, region, 'Outside India');
      }
      if(['readonly','ariadisabled'].includes(mode)){
        await page.getByRole('combobox').evaluate((input,mode)=>input.setAttribute(mode==='readonly'?'readonly':'aria-disabled','true'),mode);
        await assert.rejects(fillStructuredControl(page,combo,'Pune'),/unavailable/);
        assert.equal(await page.getByRole('combobox').inputValue(),'');
      } else if(mode==='empty'){
        await assert.rejects(fillStructuredControl(page,combo,'Pune',{timeout:250}),/did not become ready/);
      } else if(mode==='closed'){
        await assert.rejects(fillStructuredControl(page,combo,'Pune'),/readback/);
      } else if (mode === 'changedassociation') {
        await page.getByRole('combobox').evaluate(input => input.setAttribute('aria-controls', 'different-list'));
        await assert.rejects(fillStructuredControl(page, combo, 'Pune'), /association changed/);
        assert.equal(await page.getByRole('combobox').inputValue(), '');
      } else if (['missing', 'ambiguous', 'disabled'].includes(mode)) {
        await assert.rejects(fillStructuredControl(page, combo, 'Pune'), /one exact/);
      } else if (mode === 'textonly') {
        await assert.rejects(fillStructuredControl(page, combo, 'Pune'), /readback/);
      } else {
        await fillStructuredControl(page, combo, 'Pune');
      }
      assert.equal(await page.evaluate(() => window.finalActions()), 0);
      results.push({mode, passed: true});
    } finally { await page.close(); }
  }
  assert.equal(requests, 0);
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
const report = {passed: results.length === 16, cases: results, application_requests: requests, model_requests: 0, real_origin_writes: 0};
mkdirSync('private/validation', {recursive: true});
writeFileSync('private/validation/structural-browser-check.json', JSON.stringify(report, null, 2) + '\n', {mode: 0o600});
console.log(JSON.stringify(report));
