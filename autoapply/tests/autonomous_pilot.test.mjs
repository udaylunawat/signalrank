import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import { buildDiscoveryFeedUrl, discoverPortalJobs, runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

async function startLoopbackMultiPortal(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'localhost';
    const url = new URL(req.url, `https://${host}`);
    const out = handler(url);
    res.writeHead(out.status ?? 200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(out.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const port = server.address().port;
  return async context => {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      const resp = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        headers: { 'x-portal-host': url.hostname },
      });
      return route.fulfill({
        status: resp.status,
        contentType: 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
}

test('discoverPortalJobs deduplicates links, filters prior ledger jobs, and resolves h1 titles', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  const dir = mkdtempSync(join(tmpdir(), 'auto-discover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {
      hirist: { job_url: 'https://www.hirist.com/j/already-done-1686002', submissions: 1, status: 'submitted_and_history_verified' },
    },
    playwright_attempts: [{
      id: 'att-1', batch_id: 'b1', site: 'hirist', key: 'hirist:1686214', status: 'submitted',
    }],
  }));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.pathname === '/jobfeed') {
      return {
        body: `
          <a href="/j/already-done-1686002?ref=feed">Old</a>
          <a href="/j/already-attempted-1686214">Attempted</a>
          <a href="/j/fresh-sdet-role-1687001?ref=feed">Fresh 1</a>
          <a href="/j/fresh-sdet-role-1687001?ref=dup">Fresh 1 Dup</a>
          <a href="/j/fresh-qa-lead-1687002">Fresh 2</a>
        `,
      };
    }
    if (url.pathname === '/j/fresh-sdet-role-1687001') return { body: '<h1>Fresh SDET Role</h1>' };
    if (url.pathname === '/j/fresh-qa-lead-1687002') return { body: '<h1>Fresh QA Lead</h1>' };
    return { status: 404, body: 'Not found' };
  });

  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const discovered = await discoverPortalJobs({
    context: ctx, site: 'hirist', ledgerPath, limit: 3,
  });
  assert.equal(discovered.skipped_seen, 3); // 1686002, 1686214, and dup 1687001
  assert.deepEqual(discovered.jobs.map(j => [j.posting_id, j.expectedTitle]), [
    ['1687001', 'Fresh SDET Role'],
    ['1687002', 'Fresh QA Lead'],
  ]);
});

test('discoverPortalJobs on naukri skips employer_redirect_entry and picks native_apply_entry', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  const dir = mkdtempSync(join(tmpdir(), 'auto-naukri-discover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({ candidate: 'Asha Test', email: 'asha.test@example.invalid' }));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.pathname === '/jobs-in-india') {
      return {
        body: `
          <a href="https://www.naukri.com/job-listings-ext-role-111111111111">Ext</a>
          <a href="https://www.naukri.com/job-listings-native-role-222222222222">Native</a>
        `,
      };
    }
    if (url.pathname === '/job-listings-ext-role-111111111111') {
      return { body: '<h1>External Role</h1><button>Apply on company site</button>' };
    }
    if (url.pathname === '/job-listings-native-role-222222222222') {
      return { body: '<h1>Native Role</h1><button>Apply</button>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const discovered = await discoverPortalJobs({ context: ctx, site: 'naukri', ledgerPath, limit: 1 });
  assert.deepEqual(discovered.jobs.map(j => [j.posting_id, j.expectedTitle]), [
    ['222222222222', 'Native Role'],
  ]);
});

test('runAutonomousBatch discovers and submits 3 jobs across hirist, cutshort, and naukri with full 3-job benchmark', async t => {
  const browser = await chromium.launch(browserOptions({ headless: true }));
  t.after(() => browser.close());

  const dir = mkdtempSync(join(tmpdir(), 'auto-3job-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic 3-job benchmark resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
    playwright_batch: {
      id: 'batch-3job-loopback',
      limits: { hirist: 1, cutshort: 1, naukri: 1 },
      deferred: ['instahyre'],
    },
  }, null, 2));

  const state = {
    hiristApplied: false,
    cutshortApplied: false,
    naukriApplied: false,
  };

  const routePortal = await startLoopbackMultiPortal(t, url => {
    // Hirist
    if (url.hostname.includes('hirist.com')) {
      if (url.pathname === '/jobfeed') {
        return { body: '<a href="/j/sdet-engineer-1687363">SDET Engineer</a>' };
      }
      if (url.pathname === '/myprofile') {
        return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p>' };
      }
      if (url.pathname === '/registration/addPersonalDetails') {
        return {
          body: `<input name="name" value="Asha Test" />
            <input type="file" accept=".pdf" id="hcv" />
            <div id="htoast" style="display:none">Your resume has been uploaded successfully!</div>
            <script>document.getElementById('hcv').addEventListener('change', () => { document.getElementById('htoast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/j/sdet-engineer-1687363') {
        return {
          body: `<h1>SDET Engineer</h1>
            ${state.hiristApplied ? '<button>Applied</button>' : '<button id="happly">Apply</button>'}
            <script>
              document.getElementById('happly')?.addEventListener('click', () => {
                location.href = 'https://www.hirist.com/job/applied?jobId=1687363';
              });
            </script>`,
        };
      }
      if (url.pathname === '/job/applied') {
        state.hiristApplied = true;
        return { body: '<p>Your application has been submitted successfully!</p>' };
      }
      if (url.pathname === '/applied-jobs') {
        return {
          body: '<div class="MuiGrid-container"><p data-testid="applied-desktop-job-title">SDET Engineer</p><span>Applied/Sent</span><a href="/j/sdet-engineer-1687363">View</a></div>',
        };
      }
    }

    // Cutshort
    if (url.hostname.includes('cutshort.io')) {
      if (url.pathname === '/profile/all-jobs') {
        return { body: '<a href="https://cutshort.io/job/SDET-GenAI-abc12345">SDET GenAI</a>' };
      }
      if (url.pathname === '/profile/candidate-settings/profile') {
        return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
      }
      if (url.pathname === '/profile/candidate-dashboard') {
        return {
          body: `<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p>
            <button>Update resume</button><input type="file" accept=".pdf" />`,
        };
      }
      if (url.pathname === '/job/SDET-GenAI-abc12345') {
        return {
          body: `<h1>SDET GenAI</h1>
            ${state.cutshortApplied ? '<button>Applied</button>' : '<button id="capply">Apply to this job</button>'}
            <script>
              document.getElementById('capply')?.addEventListener('click', () => {
                document.getElementById('capply').outerHTML = '<button>Applied</button>';
              });
            </script>`,
        };
      }
    }

    // Naukri
    if (url.hostname.includes('naukri.com')) {
      if (url.pathname === '/jobs-in-india') {
        return { body: '<a href="https://www.naukri.com/job-listings-lead-sdet-pune-123456789012">Lead SDET</a>' };
      }
      if (url.pathname === '/mnjuser/profile') {
        return {
          body: `<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>
            <input id="attachCV" type="file" accept=".pdf" />
            <div id="ntoast" style="display:none">Resume has been successfully uploaded</div>
            <script>document.getElementById('attachCV').addEventListener('change', () => { document.getElementById('ntoast').style.display = 'block'; });</script>`,
        };
      }
      if (url.pathname === '/job-listings-lead-sdet-pune-123456789012') {
        return {
          body: `<h1>Lead SDET</h1>
            ${state.naukriApplied ? '<button>Applied</button>' : '<button id="napply">Apply</button>'}
            <script>
              document.getElementById('napply')?.addEventListener('click', () => {
                document.body.insertAdjacentHTML('beforeend', '<p>You have successfully applied</p>');
              });
            </script>`,
        };
      }
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await browser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  let naukriLoads = 0;
  ctx.on('response', r => {
    if (r.url().includes('/job-listings-lead-sdet-pune-123456789012')) {
      naukriLoads += 1;
      if (naukriLoads >= 3) state.naukriApplied = true;
    }
  });

  const result = await runAutonomousBatch({
    context: ctx,
    ledgerPath,
    capture: noopCapture,
    command: {
      sites: ['hirist', 'cutshort', 'naukri'],
      execute: true,
      batchId: 'batch-3job-loopback',
      limit: 3,
      resumePath,
      resumeSha256,
    },
  });

  assert.equal(result.status, 'batch_executed', JSON.stringify(result.results));
  assert.equal(result.jobs_discovered, 3, JSON.stringify(result.results));
  assert.equal(result.jobs_processed, 3, JSON.stringify(result.results));
  assert.equal(result.jobs_submitted, 3, JSON.stringify(result.results));
  assert.equal(result.jobs_blocked, 0);
  assert.equal(result.timing_summary.scope, 'observed_3_job_batch');
  assert.ok(result.timing_summary.observed_3_jobs_ms > 0);
  assert.ok(result.timing_summary.mean_ms_per_job > 0);

  const ledgerAfter = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.playwright_attempts.length, 3);
  assert.ok(ledgerAfter.playwright_attempts.every(a => a.status === 'submitted'));
});

test('buildDiscoveryFeedUrl resolves searchUrl override, query/location params, ledger values, and neutral fallbacks', () => {
  assert.equal(
    buildDiscoveryFeedUrl('naukri', {
      searchUrl: 'https://www.naukri.com/custom-feed?x=1',
      query: 'SDET',
      location: 'Pune',
    }),
    'https://www.naukri.com/custom-feed?x=1',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri', { query: 'QA Lead', location: 'Bengaluru' }),
    'https://www.naukri.com/qa-lead-jobs-in-bengaluru?k=QA%20Lead&l=Bengaluru',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri', { query: 'SDET' }),
    'https://www.naukri.com/sdet-jobs?k=SDET',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri', { location: 'Pune' }),
    'https://www.naukri.com/jobs-in-pune?l=Pune',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri', {
      ledger: {
        discovery: { naukri: { query: 'Staff SDET', location: 'Hyderabad' } },
        candidate_facts: { target_role: 'QA Engineer', city: 'Pune' },
      },
    }),
    'https://www.naukri.com/staff-sdet-jobs-in-hyderabad?k=Staff%20SDET&l=Hyderabad',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri', {
      ledger: { candidate_facts: { target_role: 'QA Engineer', city: 'Pune' } },
    }),
    'https://www.naukri.com/qa-engineer-jobs-in-pune?k=QA%20Engineer&l=Pune',
  );

  assert.equal(
    buildDiscoveryFeedUrl('naukri'),
    'https://www.naukri.com/jobs-in-india',
  );

  assert.equal(
    buildDiscoveryFeedUrl('hirist', {
      ledger: { discovery: { hirist: { feed_url: 'https://www.hirist.com/custom-feed' } } },
    }),
    'https://www.hirist.com/custom-feed',
  );

  assert.equal(buildDiscoveryFeedUrl('hirist'), 'https://www.hirist.com/jobfeed');
  assert.equal(buildDiscoveryFeedUrl('cutshort'), 'https://cutshort.io/profile/all-jobs');
  assert.equal(buildDiscoveryFeedUrl('instahyre'), 'https://www.instahyre.com/candidate/opportunities/');
});
