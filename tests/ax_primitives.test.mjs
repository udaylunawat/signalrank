import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  PRIMITIVES,
  classifyControlPrimitive,
  isProtectedField,
  scrubPii,
  extractSafeContext,
  observeSurface,
  runSimplifyFirst,
  resolveResidual,
  applyAndReadback,
} from '../autoapply/runtime/ax_primitives.mjs';

test('classifyControlPrimitive classifies all 5 primitives accurately', () => {
  assert.equal(PRIMITIVES.length, 5);
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'text', label: 'Full Name' }), 'text_number');
  assert.equal(classifyControlPrimitive({ tag: 'textarea', type: 'textarea', label: 'Summary' }), 'text_number');
  assert.equal(classifyControlPrimitive({ tag: 'select', type: 'select-one', isSelect2: true, label: 'Country' }), 'choice');
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'radio', label: 'Work Mode' }), 'choice');
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'text', role: 'combobox', label: 'City' }), 'typeahead');
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'text', hasListAttr: true, label: 'Skills' }), 'typeahead');
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'file', label: 'Resume' }), 'file');
  assert.equal(classifyControlPrimitive({ tag: 'input', type: 'password', label: 'Password' }), 'gate');
  assert.equal(classifyControlPrimitive({ tag: 'div', isGate: true, label: 'CAPTCHA' }), 'gate');
});

test('isProtectedField flags EEO, PII IDs, legal consent, and gate fields', () => {
  assert.equal(isProtectedField({ label: 'Gender Identity', type: 'select-one' }), true);
  assert.equal(isProtectedField({ label: 'Veteran Status', type: 'radio' }), true);
  assert.equal(isProtectedField({ label: 'Disability Status', type: 'select-one' }), true);
  assert.equal(isProtectedField({ label: 'Aadhaar Number', type: 'text' }), true);
  assert.equal(isProtectedField({ label: 'PAN Card', type: 'text' }), true);
  assert.equal(isProtectedField({ label: 'I agree to the terms and privacy policy', type: 'checkbox' }), true);
  assert.equal(isProtectedField({ label: 'Password', type: 'password' }), true);
  assert.equal(isProtectedField({ label: 'Years of Experience', type: 'number' }), false);
});

test('scrubPii and extractSafeContext strip PII before LLM calls', () => {
  const scrubbed = scrubPii('Contact jane.doe@example.com or +91 9876543210 or https://example.com');
  assert.ok(!scrubbed.includes('jane.doe@example.com'));
  assert.ok(!scrubbed.includes('9876543210'));
  assert.ok(!scrubbed.includes('https://example.com'));

  const safe = extractSafeContext({
    name: 'Jane Doe',
    email: 'jane@example.com',
    phone: '9876543210',
    roleTitle: 'Senior Engineer',
    experienceYears: 6,
  });
  assert.deepEqual(safe, { roleTitle: 'Senior Engineer', experienceYears: 6 });
});

test('resolveResidual enforces Type 1 -> Type 2 -> fail-closed & blocks protected fields from LLM', async () => {
  const controls = [
    { id: 'c1', primitive: 'text_number', label: 'Saved Question', filled: false, required: true, protectedField: false, options: [] },
    { id: 'c2', primitive: 'text_number', label: 'Last working day', filled: false, required: true, protectedField: false, options: [] },
    { id: 'c3', primitive: 'text_number', label: 'Promoted Cache Question', filled: false, required: true, protectedField: false, options: [] },
    { id: 'c4', primitive: 'text_number', label: 'Unpromoted Cache Question', filled: false, required: true, protectedField: false, options: [] },
    { id: 'c5', primitive: 'choice', label: 'Gender', filled: false, required: true, protectedField: true, options: [{ label: 'Prefer not to say' }] },
    { id: 'c6', primitive: 'text_number', label: 'Unknown Custom Question', filled: false, required: true, protectedField: false, options: [] },
  ];

  const store = {
    findSavedAnswer(label) {
      if (label === 'Saved Question') return { answer: '42' };
      return null;
    },
    lookupSemanticCache({ normalizedQuestion }) {
      if (normalizedQuestion === 'promoted cache question') {
        return { tier: 1, override_count: 0, answer: 'Promoted Answer' };
      }
      if (normalizedQuestion === 'unpromoted cache question') {
        return { tier: 2, override_count: 0, answer: 'Should Not Use As T1' };
      }
      return null;
    },
  };

  const llmPayloads = [];
  const openRouterFn = async (payload) => {
    llmPayloads.push(payload);
    if (payload.question === 'Unpromoted Cache Question') {
      return { answer: 'LLM Grounded Answer', costUsd: 0.001 };
    }
    return { answer: null, costUsd: 0.0005 };
  };

  const res = await resolveResidual(controls, {
    facts: { notice_end_date: '2026-05-01', experienceYears: 5, email: 'secret@example.com', roleTitle: 'Backend Dev' },
    store,
    site: 'greenhouse',
    openRouterFn,
  });

  assert.equal(res.stats.tier1Count, 3);
  assert.equal(res.stats.tier2Count, 1);
  assert.equal(res.stats.llmCalls, 2);
  assert.equal(llmPayloads.some((p) => p.question === 'Gender'), false);
  assert.ok(llmPayloads.every((p) => !('email' in p.safeContext)));

  const blocked = res.unknownQuestions.find((u) => u.label === 'Gender');
  assert.equal(blocked?.blockedProtected, true);
  const unresolvable = res.unknownQuestions.find((u) => u.label === 'Unknown Custom Question');
  assert.equal(unresolvable?.reason, 'unresolvable');
});

test('runSimplifyFirst handles simplifyFirst=false and excludes Simplify-filled controls', async () => {
  const surface = {
    controls: [
      { id: 'f1', key: 'full name', label: 'Full Name', name: 'name', primitive: 'text_number', filled: false },
      { id: 'f2', key: 'notice period', label: 'Notice Period', name: 'notice', primitive: 'text_number', filled: false },
      { id: 'g1', key: 'captcha', label: 'CAPTCHA', name: 'captcha', primitive: 'gate', filled: false },
    ],
  };

  const skipped = await runSimplifyFirst(null, surface, { simplifyFirst: false });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.residualControls.length, 2);

  const ran = await runSimplifyFirst(null, surface, {
    simplifyFirst: true,
    simplifyRunner: async () => ({
      filledCount: 1,
      filledFieldKeys: new Set(['full name']),
      filledFieldLabels: ['Full Name'],
    }),
  });
  assert.equal(ran.skipped, false);
  assert.equal(ran.residualControls.length, 1);
  assert.equal(ran.residualControls[0].id, 'f2');
});

test('127.0.0.1 loopback Playwright observeSurface + applyAndReadback across all 5 primitives', async (t) => {
  const sharedMod = await import('./_shared_browser.mjs').catch(() => null);
  if (!sharedMod?.acquireTestBrowser) {
    t.skip('playwright not installed in this worktree');
    return;
  }

  const html = `<!doctype html><html><body>
    <form>
      <label for="txt">Full Name</label>
      <input id="txt" name="full_name" type="text" required />

      <label for="s2">Country</label>
      <div>
        <select id="s2" name="country" tabindex="-1" aria-hidden="true" style="display:none">
          <option value="">Select...</option>
          <option value="IN">India</option>
          <option value="US">United States</option>
        </select>
        <span class="select2 select2-container" style="display:inline-block;width:120px;height:20px;">India</span>
      </div>

      <label><input type="radio" name="remote" value="yes" /> Yes</label>
      <label><input type="radio" name="remote" value="no" /> No</label>

      <label for="city">City</label>
      <input id="city" name="city" type="text" role="combobox" aria-autocomplete="list" />

      <label for="res">Resume</label>
      <input id="res" name="resume" type="file" />

      <div class="cf-turnstile" style="width:100px;height:40px;">Verify</div>
    </form>
  </body></html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tmpFile = path.join(os.tmpdir(), `ax_test_resume_${Date.now()}.pdf`);
  await fs.writeFile(tmpFile, '%PDF-1.4 synthetic');

  let browser = null;
  try {
    browser = await sharedMod.acquireTestBrowser();
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const surface = await observeSurface(page);
    assert.equal(surface.gates.length, 1);
    assert.ok(surface.controls.some((c) => c.primitive === 'text_number' && c.id === 'txt'));
    assert.ok(surface.controls.some((c) => c.primitive === 'choice' && c.id === 's2'));
    assert.ok(surface.controls.some((c) => c.primitive === 'choice' && c.type === 'radio'));
    assert.ok(surface.controls.some((c) => c.primitive === 'typeahead' && c.id === 'city'));
    assert.ok(surface.controls.some((c) => c.primitive === 'file' && c.id === 'res'));

    const plan = [
      { control: surface.controls.find((c) => c.id === 'txt'), value: 'Jane Doe' },
      { control: surface.controls.find((c) => c.id === 's2'), value: 'India' },
      { control: surface.controls.find((c) => c.type === 'radio'), value: 'yes' },
      { control: surface.controls.find((c) => c.id === 'city'), value: 'Bengaluru' },
      { control: surface.controls.find((c) => c.id === 'res'), value: tmpFile },
    ];
    const applyRes = await applyAndReadback(page, plan, { resumePath: tmpFile });
    assert.equal(applyRes.readbackOk, true);
    assert.equal(applyRes.filledCount, 5);
  } finally {
    await browser?.close().catch(() => {});
    server.close();
    await fs.unlink(tmpFile).catch(() => {});
  }
});
