import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolveExtendedDeterministicFact, resolveExtendedOptionSelection } from '../autoapply/form_answers.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..');

test('resolveExtendedDeterministicFact resolves F2F city, Nationality, and QA skill synonyms without fabricating unrelated skills', () => {
  const facts = {
    country: 'India',
    exclude_f2f_interviews: true,
    allowed_f2f_cities: ['Pune', 'Nagpur'],
    excluded_skills: ['Appium'],
    skill_experience_years: {
      git: 4,
      automation: 5,
      sql: 3,
      api: 4,
    },
  };

  assert.equal(resolveExtendedDeterministicFact('Are you available for F2F interview in Hyd ?', facts), 'No');
  assert.equal(resolveExtendedDeterministicFact('Will you be able to attend L2 F2F for Bangalore location?', facts), 'No');
  assert.equal(resolveExtendedDeterministicFact('Are you available for face to face interview in Pune?', facts), 'Yes');
  assert.equal(resolveExtendedDeterministicFact('Are you available for walk-in interview in Nagpur?', facts), 'Yes');
  assert.deepEqual(
    resolveExtendedOptionSelection('Are you available for F2F interview in Hyd ?', ['Yes', 'No'], facts),
    ['No'],
  );

  assert.equal(resolveExtendedDeterministicFact('What is your nationality?', facts), 'Indian');
  assert.deepEqual(
    resolveExtendedOptionSelection('Nationality', ['Indian', 'Others'], facts),
    ['Indian'],
  );

  assert.equal(resolveExtendedDeterministicFact('How many years of experience do you have in Github?', facts), '4');
  assert.equal(resolveExtendedDeterministicFact('Years of experience in Test Automation Framework?', facts), '5');
  assert.equal(resolveExtendedDeterministicFact('How many years of experience in Database Testing?', facts), '3');
  assert.equal(resolveExtendedDeterministicFact('Experience in Verification and Validation?', facts), '5');
  assert.equal(resolveExtendedDeterministicFact('Years of experience in API Testing?', facts), '4');

  // Excluded or unrelated skills must never be fabricated
  assert.equal(resolveExtendedDeterministicFact('Years of experience in Appium?', facts), '0');
  assert.equal(resolveExtendedDeterministicFact('How many years of experience in Linux?', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Please enter your Infosys EX-INFY ID', facts), null);
});

test('127.0.0.1 loopback Naukri chatbot "Thank you for your responses." transitions cleanly to confirmed_text', async (t) => {
  let chromium;
  let tryHandleChatbot;
  try {
    ({ chromium } = await import('playwright'));
    ({ tryHandleChatbot } = await import('../autoapply/pilot_adapters/naukri.mjs'));
  } catch {
    t.skip('Playwright unavailable in this environment');
    return;
  }

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
        <body>
          <div class="chatbot_Drawer">
            <div class="botMsg">Thank you for your responses.</div>
          </div>
          <script>
            setTimeout(() => {
              const btn = document.createElement('button');
              btn.id = 'already-applied';
              btn.textContent = 'Applied';
              document.body.appendChild(btn);
            }, 300);
          </script>
        </body>
      </html>`);
  });

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const trace = [];
    const outcome = await tryHandleChatbot(page, { country: 'India' }, trace, {});
    assert.ok(outcome === 'confirmed_text' || outcome === 'applied_button', `Unexpected outcome: ${outcome}`);
  } finally {
    await browser.close();
    server.close();
  }
});

test('apply.mjs go --qa-mode post_session captures unknown chatbot questions into post_session_questions, pending_unknown_questions, and paused_qa', () => {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-naukri-qa-test-'));
  try {
    const ledgerPath = join(dir, 'pilot-ledger.json');
    const queuePath = join(dir, 'jobs.jsonl');
    const adapterPath = join(dir, 'mock-adapter.mjs');
    mkdirSync(join(dir, 'resumes'), { recursive: true });
    writeFileSync(join(dir, 'resumes', 'resume.pdf'), '%PDF-1.4\n%synthetic\n');

    writeFileSync(ledgerPath, JSON.stringify({
      candidate: 'Synthetic Candidate',
      email: 'synthetic@example.test',
      active_batch: '1',
      candidate_facts: { country: 'India' },
      saved_form_answers: [],
      pending_unknown_questions: [],
      attempts: [],
    }, null, 2));

    writeFileSync(queuePath, `${JSON.stringify({
      key: 'naukri:990000000001',
      site: 'naukri',
      url: 'https://www.naukri.com/job-listings-synthetic-990000000001',
      title: 'SDET',
      company: 'ExampleCorp',
      status: 'pending',
    })}\n`);

    writeFileSync(adapterPath, `
      export async function submitTarget({ requestHandover }) {
        const reply = await requestHandover({
          kind: 'form_question',
          site: 'naukri',
          questionText: 'Please enter your Infosys EX-INFY ID',
          controlType: 'text',
          options: [],
        });
        if (reply?.abort) {
          throw new Error('Naukri application questionnaire opened; explicit candidate answers required');
        }
        return { status: 'submitted' };
      }
      export async function discover() { return { discovered: 0, queued: 0 }; }
    `);

    const stdout = execFileSync(
      process.execPath,
      [
        resolve(REPO_ROOT, '.agents/skills/autoapply/bin/apply.mjs'),
        'go',
        '--pilot-dir', dir,
        '--execute',
        '--batch', '1',
        '--qa-mode', 'post_session',
        '--adapter-module', adapterPath,
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );

    const report = JSON.parse(stdout);
    assert.equal(report.paused_qa_count, 1);
    assert.equal(report.post_session_questions.length, 1);
    assert.equal(report.post_session_questions[0].question, 'Please enter your Infosys EX-INFY ID');
    assert.equal(report.results[0].status, 'paused_qa');
    assert.equal(report.results[0].ok, true);

    const updatedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(updatedLedger.pending_unknown_questions.length, 1);
    assert.equal(updatedLedger.pending_unknown_questions[0].question, 'Please enter your Infosys EX-INFY ID');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
