import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  initPilotWorkspace,
  runDoctor,
  runCli,
  resolveEffectiveCdpUrl,
  formatHumanOutput,
} from '../.agents/skills/autoapply/bin/apply.mjs';

function makeTempPilot(t, name = 'ux-cli-') {
  const dir = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveEffectiveCdpUrl auto-discovers persisted dedicated Chrome port when PID is alive', t => {
  const pilotDir = makeTempPilot(t);
  const chromeProfileDir = join(pilotDir, 'chrome-profile');
  mkdirSync(chromeProfileDir, { recursive: true });
  writeFileSync(join(chromeProfileDir, '.autoapply-browser.json'), JSON.stringify({
    port: 9333,
    pid: process.pid,
  }));

  assert.equal(resolveEffectiveCdpUrl({}, {}, pilotDir), 'http://127.0.0.1:9333');
  assert.equal(resolveEffectiveCdpUrl({ 'cdp-url': 'http://127.0.0.1:9444' }, {}, pilotDir), 'http://127.0.0.1:9444');
  assert.equal(resolveEffectiveCdpUrl({}, { AUTOAPPLY_CDP_URL: 'http://127.0.0.1:9555' }, pilotDir), 'http://127.0.0.1:9555');

  writeFileSync(join(chromeProfileDir, '.autoapply-browser.json'), JSON.stringify({
    port: 9333,
    pid: 99999999,
  }));
  assert.equal(resolveEffectiveCdpUrl({}, {}, pilotDir), 'ws://127.0.0.1:9222/devtools/browser');
});

test('runDoctor computes active_batch_remaining, placeholder profile guard, next_actions, and compact/verbose modes', async t => {
  const pilotDir = makeTempPilot(t);
  const initRes = initPilotWorkspace({ pilotDir });
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.playwright_batch = {
    id: 'batch-ux-1',
    limits: { naukri: 5, greenhouse: 3 },
    used: { naukri: 2, greenhouse: 5 },
  };
  ledger.pending_unknown_questions = [
    { site: 'naukri', question: 'Current CTC?', control_type: 'text' },
  ];
  writeFileSync(initRes.ledger_path, JSON.stringify(ledger, null, 2));

  const compactDoc = await runDoctor({
    pilotDir,
    ledgerPath: initRes.ledger_path,
    queuePath: initRes.queue_path,
    cdpUrl: 'http://127.0.0.1:1',
    probeSimplify: async () => ({ installed: false, activeInCdp: false, cdpReachable: false }),
    compact: true,
    verbose: false,
  });

  assert.equal(compactDoc.profile_complete, false);
  assert.ok(compactDoc.missing_profile_fields.includes('candidate_identity'));
  assert.ok(compactDoc.missing_profile_fields.includes('city'));
  assert.deepEqual(compactDoc.active_batch_remaining, { naukri: 3, greenhouse: 0 });
  assert.equal(compactDoc.supported_sites, undefined);
  assert.equal(compactDoc.ledger_summary.blocked_keys, undefined);
  assert.equal(typeof compactDoc.ledger_summary.blocked_keys_count, 'number');
  assert.ok(Array.isArray(compactDoc.next_actions) && compactDoc.next_actions.length > 0);
  assert.ok(compactDoc.next_actions.every(a => a.command && a.reason && a.priority));

  const verboseDoc = await runDoctor({
    pilotDir,
    ledgerPath: initRes.ledger_path,
    queuePath: initRes.queue_path,
    cdpUrl: 'http://127.0.0.1:1',
    probeSimplify: async () => ({ installed: false, activeInCdp: false, cdpReachable: false }),
    compact: false,
    verbose: true,
  });
  assert.ok(Array.isArray(verboseDoc.supported_sites));
  assert.ok(Array.isArray(verboseDoc.ledger_summary.blocked_keys));
});

test('apply.mjs profile show outputs strictly PII-free JSON', async t => {
  const pilotDir = makeTempPilot(t);
  const initRes = initPilotWorkspace({
    pilotDir,
    candidate: 'Jane SecretName',
    email: 'jane.secret@private.org',
  });
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.candidate_facts = { city: 'Bengaluru', experience_years: '5', notice_days: '30' };
  ledger.job_filters = { min_salary: 20 };
  writeFileSync(initRes.ledger_path, JSON.stringify(ledger, null, 2));

  let stdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    stdout += String(chunk);
    return origWrite(chunk, ...rest);
  };
  t.after(() => { process.stdout.write = origWrite; });

  const exitCode = await runCli(['profile', 'show', '--pilot-dir', pilotDir, '--json']);
  assert.equal(exitCode, 0);
  assert.equal(stdout.includes('Jane SecretName'), false);
  assert.equal(stdout.includes('jane.secret@private.org'), false);
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.profile_complete, true);
  assert.equal(parsed.has_candidate_name, true);
  assert.equal(parsed.has_email, true);
  assert.deepEqual(parsed.missing_profile_fields, []);
});

test('formatHumanOutput produces concise TTY summary', () => {
  const text = formatHumanOutput('doctor', {
    ready_for_go: true,
    profile_complete: true,
    resume_ready: true,
    cdp: { reachable: true },
    queue_queued: 2,
    queue_total: 5,
    pending_unknown_questions_count: 1,
    next_actions: [{ priority: 'normal', command: 'apply.mjs go --execute --batch auto', reason: 'Process queue' }],
  });
  assert.ok(text.includes('✓ AutoApply Doctor'));
  assert.ok(text.includes('1. [normal] apply.mjs go --execute --batch auto'));
});

test('apply.mjs learn pending --interactive prompts and saves answers via deps.promptAnswer', async t => {
  const pilotDir = makeTempPilot(t);
  const initRes = initPilotWorkspace({ pilotDir });
  const ledger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  ledger.pending_unknown_questions = [
    { site: 'naukri', question: 'Notice period in days?', control_type: 'text' },
    { site: 'greenhouse', question: 'Work authorization?', control_type: 'radio', options: ['Yes', 'No'] },
  ];
  writeFileSync(initRes.ledger_path, JSON.stringify(ledger, null, 2));

  let stdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    stdout += String(chunk);
    return origWrite(chunk, ...rest);
  };
  t.after(() => { process.stdout.write = origWrite; });

  const exitCode = await runCli(
    ['learn', 'pending', '--interactive', '--pilot-dir', pilotDir],
    process.env,
    {
      promptAnswer: async (q) => (q.site === 'naukri' ? '30' : 'Yes'),
    },
  );
  assert.equal(exitCode, 0);
  const res = JSON.parse(stdout);
  assert.equal(res.status, 'interactive_learned');
  assert.equal(res.answered, 2);

  const updatedLedger = JSON.parse(readFileSync(initRes.ledger_path, 'utf8'));
  assert.equal(updatedLedger.saved_form_answers.length, 2);
});
