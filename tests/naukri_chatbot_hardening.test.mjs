import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTestBrowser, closeHttpServerFast } from './_shared_browser.mjs';
import { resolveExtendedDeterministicFact, resolveExtendedOptionSelection } from '../autoapply/form_answers.mjs';
import { tryHandleChatbot } from '../autoapply/pilot_adapters/naukri.mjs';
import { runCli } from '../.agents/skills/autoapply/bin/apply.mjs';

test('resolveExtendedDeterministicFact and OptionSelection resolve F2F city, Nationality, and QA skill synonyms cleanly', () => {
  const facts = {
    country: 'India',
    exclude_f2f_interviews: true,
    allowed_f2f_cities: ['Pune', 'Nagpur'],
    excluded_skills: ['appium'],
    skill_experience_years: {
      git: 6,
      automation: 9,
      qa: 9,
      sql: 6,
      api: 6,
    },
  };

  assert.equal(resolveExtendedDeterministicFact('Are you available for F2F interview in Hyd ?', facts), 'No');
  assert.equal(resolveExtendedDeterministicFact('Will you be able to attend L2 F2F for Bangalore location?', facts), 'No');
  assert.equal(resolveExtendedDeterministicFact('Are you available for face to face interview in Pune?', facts), 'Yes');
  assert.equal(resolveExtendedDeterministicFact('Are you available for walk-in interview in Nagpur?', facts), 'Yes');
  assert.deepEqual(
    resolveExtendedOptionSelection('Are you available for F2F interview in Hyd ?', ['Yes', 'No', 'Skip this question'], facts),
    ['No'],
  );

  assert.equal(resolveExtendedDeterministicFact('Nationality', facts), 'Indian');
  assert.deepEqual(resolveExtendedOptionSelection('Nationality', ['Indian', 'Others'], facts), ['Indian']);

  assert.equal(resolveExtendedDeterministicFact('How many years of experience do you have in Github?', facts), '6');
  assert.equal(resolveExtendedDeterministicFact('How many years of experience do you have in Test Automation Framework?', facts), '9');
  assert.equal(resolveExtendedDeterministicFact('Experience in Verification and Validation', facts), '9');
  assert.equal(resolveExtendedDeterministicFact('How many years of experience do you have in Database Testing?', facts), '6');

  // Must NEVER fabricate unrelated skills or employer-specific IDs
  assert.equal(resolveExtendedDeterministicFact('How many years of experience do you have in Linux ?', facts), null);
  assert.equal(resolveExtendedDeterministicFact('Did u work with Infosys? If worked share EX-INFY ID', facts), null);
});

test('127.0.0.1 loopback Naukri chatbot "Thank you for your responses." settles cleanly to confirmed state', async t => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <h1>Senior SDET</h1>
      <div class="chatbot_Drawer">
        <ul class="list"><li class="botItem"><div class="botMsg"><span>Thank you for your responses.</span></div></li></ul>
      </div>
      <script>
        setTimeout(() => {
          document.querySelector('.chatbot_Drawer')?.remove();
          const btn = document.createElement('button');
          btn.id = 'already-applied';
          btn.textContent = 'Applied';
          document.body.appendChild(btn);
        }, 250);
      </script>
    </body></html>`);
  });
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => closeHttpServerFast(server));
  const { port } = server.address();

  const browser = await acquireTestBrowser();
  const ctx = await browser.newContext();
  t.after(async () => { await ctx.close(); await browser.close(); });
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${port}/`);
  const trace = [];
  const outcome = await tryHandleChatbot(page, { country: 'India' }, trace, {});
  assert.ok(['confirmed_text', 'applied_button', 'save_apply_url'].includes(outcome), `Unexpected outcome: ${outcome}`);
});

test('apply.mjs go --qa-mode post_session captures unknown chatbot questions into post_session_questions, pending_unknown_questions, and paused_qa', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'autoapply-naukri-qa-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const queuePath = join(dir, 'jobs.jsonl');
  mkdirSync(join(dir, 'resumes'), { recursive: true });
  const resumePath = join(dir, 'resumes', 'resume.pdf');
  const pdfBytes = Buffer.from('%PDF-1.4\n%synthetic\n');
  writeFileSync(resumePath, pdfBytes);
  const resumeSha256 = createHash('sha256').update(pdfBytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Synthetic Candidate',
    email: 'synthetic@example.invalid',
    playwright_batch: { id: 'batch-qa-1', limits: { naukri: 5 }, deferred: [] },
    playwright_attempts: [],
    candidate_facts: { country: 'India', resume_path: resumePath, resume_sha256: resumeSha256 },
    saved_form_answers: [],
    pending_unknown_questions: [],
  }, null, 2));

  writeFileSync(queuePath, `${JSON.stringify({
    key: 'naukri:990000000001',
    site: 'naukri',
    url: 'https://www.naukri.com/job-listings-synthetic-990000000001',
    title: 'SDET',
    company: 'ExampleCorp',
    status: 'queued',
  })}\n`);

  let stdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return origWrite(chunk, ...rest);
  };
  t.after(() => { process.stdout.write = origWrite; });

  const code = await runCli(
    ['go', '--pilot-dir', dir, '--resume', resumePath, '--execute', '--batch', 'batch-qa-1', '--qa-mode', 'post_session', '--json'],
    process.env,
    {
      openBrowserContext: async () => ({ context: {}, close: async () => {} }),
      executeUnifiedTarget: async ({ requestHandover }) => {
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
      },
    },
  );
  assert.equal(code, 0);

  const jsonStart = stdout.indexOf('{\n  "');
  const jsonEnd = stdout.lastIndexOf('\n}');
  const report = JSON.parse(jsonStart >= 0 ? stdout.slice(jsonStart, jsonEnd + 2) : stdout);
  assert.equal(report.paused_qa_count, 1);
  assert.equal(report.post_session_questions.length, 1);
  assert.equal(report.post_session_questions[0].question, 'Please enter your Infosys EX-INFY ID');
  assert.equal(report.results[0].status, 'paused_qa');
  assert.equal(report.results[0].ok, true);

  const updatedLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(updatedLedger.pending_unknown_questions.length, 1);
  assert.equal(updatedLedger.pending_unknown_questions[0].question, 'Please enter your Infosys EX-INFY ID');
});
