import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTestBrowser, closeHttpServerFast } from './_shared_browser.mjs';

let sharedBrowserPromise = null;
function getSharedBrowser() {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = acquireTestBrowser();
  }
  return sharedBrowserPromise;
}
import { buildDiscoveryFeedUrl, discoverPortalJobs, executeUnifiedTarget, runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';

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
  t.after(() => closeHttpServerFast(server));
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

describe('autonomous pilot suite', { concurrency: 2 }, () => {
after(async () => {
  if (sharedBrowserPromise) {
    const browser = await sharedBrowserPromise.catch(() => null);
    if (browser) await browser.close();
  }
});

test('discoverPortalJobs deduplicates links, filters prior ledger jobs, and resolves h1 titles', async t => {
  // uses sharedBrowser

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

  const ctx = await (await getSharedBrowser()).newContext();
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
  // uses sharedBrowser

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

  const ctx = await (await getSharedBrowser()).newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const discovered = await discoverPortalJobs({ context: ctx, site: 'naukri', ledgerPath, limit: 1 });
  assert.deepEqual(discovered.jobs.map(j => [j.posting_id, j.expectedTitle]), [
    ['222222222222', 'Native Role'],
  ]);
});

test('runAutonomousBatch discovers and submits 3 jobs across hirist, cutshort, and naukri with full 3-job benchmark', async t => {
  // uses sharedBrowser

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

  const ctx = await (await getSharedBrowser()).newContext();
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

  assert.equal(
    buildDiscoveryFeedUrl('hirist', {
      query: 'Playwright Jobs',
      ledger: { job_filters: { min_job_max_exp_years: 7, max_job_min_exp_years: 10 } },
    }),
    'https://www.hirist.com/search/playwright-jobs?loc=&minexp=7&maxexp=10&posting=&category=&searchType=&method=',
  );
  assert.equal(
    buildDiscoveryFeedUrl('hirist', { query: 'SDET' }),
    'https://www.hirist.com/search/sdet-jobs?loc=&minexp=&maxexp=&posting=&category=&searchType=&method=',
  );
  assert.equal(buildDiscoveryFeedUrl('hirist'), 'https://www.hirist.com/jobfeed');
  assert.equal(buildDiscoveryFeedUrl('cutshort'), 'https://cutshort.io/profile/all-jobs');
  assert.equal(buildDiscoveryFeedUrl('instahyre'), 'https://www.instahyre.com/candidate/opportunities/');
});

test('discoverPortalJobs zero-reload mode skips per-job page.goto and applies job_filters + already-applied badges', async t => {
  // uses sharedBrowser

  const dir = mkdtempSync(join(tmpdir(), 'auto-zero-reload-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    job_filters: {
      excluded_companies: ['BadCorp'],
      excluded_title_keywords: ['Intern', 'PHP'],
      min_salary_lpa: 18,
    },
  }));

  const visitedJobPaths = [];
  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.pathname === '/jobfeed') {
      return {
        body: `
          <article class="job-card">
            <h3>Senior SDET</h3>
            <div class="company">BadCorp India</div>
            <span class="salary">25 LPA</span>
            <a href="/j/senior-sdet-badcorp-900001">Apply</a>
          </article>
          <article class="job-card">
            <h3>QA Intern</h3>
            <div class="company">GoodTech</div>
            <span class="salary">22 LPA</span>
            <a href="/j/qa-intern-900002">Apply</a>
          </article>
          <article class="job-card">
            <h3>QA Engineer</h3>
            <div class="company">LowPay Inc</div>
            <span class="salary">10-12 LPA</span>
            <a href="/j/qa-lowpay-900003">Apply</a>
          </article>
          <article class="job-card">
            <h3>Staff SDET</h3>
            <div class="company">AlreadyCo</div>
            <span class="salary">30 LPA</span>
            <button>Already Applied</button>
            <a href="/j/staff-sdet-applied-900004">View</a>
          </article>
          <article class="job-card">
            <h3>Principal SDET</h3>
            <div class="company">TargetCorp</div>
            <span class="salary">24-30 LPA</span>
            <a href="/j/principal-sdet-900005">View</a>
          </article>
        `,
      };
    }
    visitedJobPaths.push(url.pathname);
    return { status: 404, body: 'Should not have navigated to job URL' };
  });

  const ctx = await (await getSharedBrowser()).newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const discovered = await discoverPortalJobs({
    context: ctx,
    site: 'hirist',
    ledgerPath,
    limit: 3,
  });

  assert.equal(visitedJobPaths.length, 0, `Expected 0 per-job page.goto calls, got: ${visitedJobPaths.join(', ')}`);
  assert.equal(discovered.zero_reload_count, 1);
  assert.equal(discovered.skipped_applied, 1);
  assert.equal(discovered.skipped_filtered, 3);
  assert.deepEqual(discovered.jobs.map(j => [j.posting_id, j.expectedTitle, j.discovery_mode]), [
    ['900005', 'Principal SDET', 'zero_reload'],
  ]);
});

test('runAutonomousBatch runs 3 portals in parallel so 1 portal handover does not stall the other 2 portals', async t => {
  // uses sharedBrowser

  const dir = mkdtempSync(join(tmpdir(), 'auto-parallel-handover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic parallel handover resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
    playwright_batch: {
      id: 'batch-parallel-handover',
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
    // Hirist triggers a login human gate on job page
    if (url.hostname.includes('hirist.com')) {
      if (url.pathname === '/jobfeed') {
        return { body: '<article class="job-card"><h3>SDET Engineer</h3><a href="/j/sdet-engineer-1687363">View</a></article>' };
      }
      if (url.pathname === '/myprofile') {
        return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p>' };
      }
      if (url.pathname === '/registration/addPersonalDetails') {
        return { body: '<input name="name" value="Asha Test" /><input type="file" accept=".pdf" />' };
      }
      if (url.pathname === '/j/sdet-engineer-1687363') {
        return { body: '<h1>Sign in to Hirist</h1><input type="password" name="password" />' };
      }
    }

    // Cutshort succeeds cleanly
    if (url.hostname.includes('cutshort.io')) {
      if (url.pathname === '/profile/all-jobs') {
        return { body: '<article class="job-card"><h3>SDET GenAI</h3><a href="https://cutshort.io/job/SDET-GenAI-abc12345">View</a></article>' };
      }
      if (url.pathname === '/profile/candidate-settings/profile') {
        return { body: '<input name="fullName" value="Asha Test" /><p>Connected Google as (asha.test@example.invalid)</p>' };
      }
      if (url.pathname === '/profile/candidate-dashboard') {
        return { body: '<p>Your talent card</p><p>Asha Test</p><p>Conversations with companies</p><button>Update resume</button><input type="file" accept=".pdf" />' };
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

    // Naukri succeeds cleanly
    if (url.hostname.includes('naukri.com')) {
      if (url.pathname === '/jobs-in-india') {
        return { body: '<article class="job-card"><h3>Lead SDET</h3><button>Apply</button><a href="https://www.naukri.com/job-listings-lead-sdet-pune-123456789012">View</a></article>' };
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

  const ctx = await (await getSharedBrowser()).newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const timeline = [];
  const requestHandover = async (payload) => {
    timeline.push(`handover_start:${payload.site}`);
    // Wait long enough that cutshort and naukri finish while hirist is paused on handover.
    await new Promise(r => setTimeout(r, 150));
    timeline.push(`handover_abort:${payload.site}`);
    return { op: 'answer', abort: true, reason: 'user_paused_hirist' };
  };

  const result = await runAutonomousBatch({
    context: ctx,
    ledgerPath,
    capture: noopCapture,
    requestHandover,
    command: {
      sites: ['hirist', 'cutshort', 'naukri'],
      execute: true,
      paceProfile: 'fast_test',
      batchId: 'batch-parallel-handover',
      limit: 3,
      resumePath,
      resumeSha256,
    },
  });

  assert.equal(result.parallel_portals, true);
  assert.equal(result.jobs_processed, 3);
  assert.equal(result.jobs_submitted, 2, JSON.stringify(result.results));
  assert.equal(result.jobs_blocked, 1, JSON.stringify(result.results));
  assert.ok(result.rate_telemetry && typeof result.rate_telemetry === 'object');
  assert.equal(result.portal_statuses.cutshort.submitted, 1);
  assert.equal(result.portal_statuses.naukri.submitted, 1);
  assert.equal(result.portal_statuses.hirist.blocked, 1);
  assert.ok(timeline.includes('handover_start:hirist'));
});

test('runAutonomousBatch skips discovery with 0 navigations when portal is pre-paused in rateGovernor', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-paused-skip-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
  }, null, 2));

  let gotoCount = 0;
  const fakeContext = {
    newPage: async () => ({
      setDefaultTimeout: () => {},
      goto: async () => { gotoCount += 1; },
      close: async () => {},
    }),
  };

  const pausedGovernor = {
    isPaused: site => site === 'hirist' || site === 'hiringcafe',
    snapshot: () => ({
      hirist: { state: 'paused', lastReason: 'http_429_cooldown' },
      hiringcafe: { state: 'paused', lastReason: 'captcha_cooldown' },
    }),
  };

  const result = await runAutonomousBatch({
    context: fakeContext,
    ledgerPath,
    capture: noopCapture,
    rateGovernor: pausedGovernor,
    command: {
      sites: ['hiringcafe', 'hirist'],
      execute: false,
      limit: 2,
    },
  });

  assert.equal(gotoCount, 0);
  assert.equal(result.portal_statuses.hiringcafe.status, 'paused');
  assert.equal(result.portal_statuses.hiringcafe.paused, true);
  assert.equal(result.portal_statuses.hiringcafe.pause_reason, 'captcha_cooldown');
  assert.equal(result.portal_statuses.hirist.status, 'paused');
  assert.equal(result.portal_statuses.hirist.paused, true);
  assert.equal(result.portal_statuses.hirist.pause_reason, 'http_429_cooldown');
  assert.equal(result.jobs_discovered, 0);
});

test('runAutonomousBatch surfaces lane discovery/setup failure in portal_statuses without aborting sibling portals', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-lane-failure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
  }, null, 2));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('cutshort.io') && url.pathname === '/profile/all-jobs') {
      return { body: '<article class="job-card"><h3>SDET GenAI</h3><a href="https://cutshort.io/job/SDET-GenAI-abc12345">View</a></article>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await (await getSharedBrowser()).newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const originalNewPage = ctx.newPage.bind(ctx);
  let pageIdx = 0;
  const wrappedContext = {
    newPage: async () => {
      pageIdx += 1;
      // Fail the first lane (hirist) during page creation/setup; allow cutshort to succeed
      if (pageIdx === 1) throw new Error('Simulated hirist discovery setup crash');
      return originalNewPage();
    },
  };

  const result = await runAutonomousBatch({
    context: wrappedContext,
    ledgerPath,
    capture: noopCapture,
    command: {
      sites: ['hirist', 'cutshort'],
      execute: false,
      parallelPortals: true,
      limit: 2,
    },
  });

  assert.equal(result.portal_statuses.hirist.status, 'blocked');
  assert.match(result.portal_statuses.hirist.error_message, /Simulated hirist discovery setup crash/);
  assert.equal(result.portal_statuses.hirist.blocked, 1);
  assert.ok(result.jobs_blocked >= 1);
  assert.ok(result.portal_statuses.cutshort, 'Sibling portal cutshort should still run and report status');
});

test('runAutonomousBatch accounts for draft_aborted and unconfirmed outcomes in summary and portal_statuses', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-outcome-accounting-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic draft_aborted resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: {
      first_name: 'Asha',
      last_name: 'Test',
      email: 'asha.test@example.invalid',
      phone: '+91-9876543210',
    },
    sites: {},
    playwright_batch: {
      id: 'batch-draft-aborted',
      limits: { greenhouse: 1 },
    },
  }, null, 2));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('greenhouse.io')) {
      return {
        body: `
          <h1>Staff SDET</h1>
          <form>
            <input name="first_name" type="text" required />
            <input name="last_name" type="text" required />
            <input name="email" type="email" required />
            <input type="file" name="resume" accept=".pdf" />
            <button type="submit">Submit Application</button>
          </form>
        `,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await (await getSharedBrowser()).newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const result = await runAutonomousBatch({
    context: ctx,
    ledgerPath,
    capture: noopCapture,
    requestHandover: async () => ({ op: 'answer', abort: true, reason: 'user_cancelled_draft' }),
    command: {
      execute: true,
      atsMode: 'draft',
      paceProfile: 'fast_test',
      batchId: 'batch-draft-aborted',
      limit: 1,
      resumePath,
      resumeSha256,
      targets: [
        {
          site: 'greenhouse',
          jobUrl: 'https://boards.greenhouse.io/acmecorp/jobs/999001',
          expectedTitle: 'Staff SDET',
          source_key: 'hiringcafe:hc-999001',
        },
      ],
    },
  });

  assert.equal(result.jobs_draft_aborted, 1, JSON.stringify(result));
  assert.equal(result.jobs_unconfirmed, 0);
  assert.equal(result.jobs_submitted, 0);
  assert.equal(result.status, 'batch_draft_aborted');
  assert.equal(result.portal_statuses.greenhouse.status, 'draft_aborted');
  assert.equal(result.portal_statuses.greenhouse.draft_aborted, 1);
});

test('executeUnifiedTarget chains Naukri -> Greenhouse (Tier-1 ATS) with Simplify-first, popup reuse, host registration, and lineage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-naukri-chain-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
    playwright_batch: {
      id: 'batch-chain-1',
      limits: { naukri: 2, greenhouse: 2 },
    },
  }, null, 2));

  let popupClosed = false;
  const fakePopupPage = {
    url: () => 'https://boards.greenhouse.io/acme/jobs/777123',
    close: async () => { popupClosed = true; },
  };
  const addedHosts = [];
  const fakeCdpBridge = { addAllowedHost: (h) => addedHosts.push(h) };
  let capturedGhCommand = null;
  let capturedGhPage = null;
  const queueHops = [];

  const outcome = await executeUnifiedTarget({
    context: {},
    page: { url: () => 'https://www.naukri.com/job-listings-staff-qa-123456789012' },
    ledgerPath,
    capture: noopCapture,
    cdpBridge: fakeCdpBridge,
    onQueueHop: (hop) => queueHops.push(hop),
    command: {
      site: 'naukri',
      jobUrl: 'https://www.naukri.com/job-listings-staff-qa-123456789012',
      expectedTitle: 'Staff QA Engineer',
      execute: false,
      allowExternalRedirect: true,
      allowLoopbackTargets: true,
    },
    adapterLoaders: {
      naukri: async () => ({
        run: async ({ command }) => {
          assert.equal(command.allowExternalRedirect, true);
          assert.equal(command.allowLoopbackTargets, true);
          assert.equal(command.simplifyFirst, true);
          return {
            status: 'external_company_portal',
            sourceSite: 'naukri',
            sourceKey: 'naukri:123456789012',
            sourceUrl: 'https://www.naukri.com/job-listings-staff-qa-123456789012',
            targetUrl: 'https://boards.greenhouse.io/acme/jobs/777123',
            expectedTitle: 'Staff QA Engineer',
            company: 'Acme Synthetic',
            atsSite: 'greenhouse',
            portalType: 'tier1_ats',
            destination: {
              ats: 'greenhouse',
              portalType: 'tier1_ats',
              tier: 1,
              canonicalKey: 'greenhouse:acme:777123',
              canonicalUrl: 'https://boards.greenhouse.io/acme/jobs/777123',
              autoSubmitAllowed: true,
            },
            popupOpened: true,
            targetPage: fakePopupPage,
          };
        },
      }),
      greenhouse: async () => ({
        run: async ({ page, command }) => {
          capturedGhPage = page;
          capturedGhCommand = command;
          return {
            status: 'ready',
            simplify: {
              enabled: true,
              detected: true,
              triggered: true,
              status: 'partial',
              filledCount: 5,
              remainingCount: 2,
              elapsedMs: 420,
            },
            autoapply: {
              filledCount: 2,
              residualCount: 2,
              unknownQuestions: [],
            },
          };
        },
      }),
    },
  });

  assert.equal(outcome.status, 'ready');
  assert.equal(outcome.chained_external_portal, true);
  assert.equal(outcome.source_site, 'naukri');
  assert.equal(outcome.source_key, 'naukri:123456789012');
  assert.equal(outcome.target_site, 'greenhouse');
  assert.equal(outcome.target_key, 'greenhouse:acme:777123');
  assert.equal('targetPage' in outcome, false, 'Must strip non-serializable Page handle');
  assert.equal(capturedGhPage, fakePopupPage);
  assert.equal(capturedGhCommand.useCurrentPage, true);
  assert.equal(capturedGhCommand.simplifyFirst, true);
  assert.equal(capturedGhCommand.sourceKey, 'naukri:123456789012');
  assert.equal(capturedGhCommand.atsMode, 'draft');
  assert.equal(popupClosed, true, 'Must close popup tab after chained execution');
  assert.ok(addedHosts.includes('boards.greenhouse.io'));
  assert.equal(queueHops.length, 1);
  assert.equal(queueHops[0].targetSite, 'greenhouse');
  assert.equal(queueHops[0].simplifyFilled, 5);
  assert.equal(queueHops[0].autoapplyFilled, 2);

  const ledgerAfter = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.redirect_lineage.length, 1);
  assert.equal(ledgerAfter.redirect_lineage[0].source_key, 'naukri:123456789012');
  assert.equal(ledgerAfter.redirect_lineage[0].target_site, 'greenhouse');
  assert.equal(ledgerAfter.simplify_metrics.simplify_filled_fields, 5);
  assert.equal(ledgerAfter.simplify_metrics.autoapply_filled_fields, 2);
});

test('executeUnifiedTarget enforces strict draft-only on Naukri -> Tier-2 iCIMS & generic company portals and records unknown questions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-naukri-chain-tier2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
    playwright_batch: { id: 'batch-live', limits: { naukri: 2 } },
  }, null, 2));

  let capturedExtCmd = null;
  const outcome = await executeUnifiedTarget({
    context: {},
    page: {},
    ledgerPath,
    capture: noopCapture,
    command: {
      site: 'naukri',
      jobUrl: 'https://www.naukri.com/job-listings-platform-eng-987654321098',
      expectedTitle: 'Platform Engineer',
      execute: true,
      batchId: 'batch-live',
      allowExternalRedirect: true,
    },
    adapterLoaders: {
      naukri: async () => ({
        run: async () => ({
          status: 'external_company_portal',
          sourceSite: 'naukri',
          sourceKey: 'naukri:987654321098',
          sourceUrl: 'https://www.naukri.com/job-listings-platform-eng-987654321098',
          targetUrl: 'https://careers-beta.icims.com/jobs/1234/job',
          expectedTitle: 'Platform Engineer',
          company: 'Beta Synthetic',
          atsSite: 'icims',
          portalType: 'tier2_ats',
          destination: {
            ats: 'icims',
            portalType: 'tier2_ats',
            tier: 2,
            canonicalKey: 'icims:careers-beta.icims.com:abc123',
            applyUrl: 'https://careers-beta.icims.com/jobs/1234/job',
            autoSubmitAllowed: false,
            reason: 'tier2_account_wall_ats',
          },
          popupOpened: false,
          targetPage: null,
        }),
      }),
      externalPortal: async ({ command }) => {
        capturedExtCmd = command;
        return {
          status: 'draft_ready_for_review',
          autonomous_submit_allowed: false,
          submitted: false,
          simplify: { enabled: true, detected: true, triggered: true, status: 'partial', filledCount: 4, elapsedMs: 310 },
          autoapply: {
            filledCount: 3,
            residualCount: 1,
            unknownQuestions: [{ question: 'What is your preferred work shift?', controlType: 'radio', options: ['Day', 'Flexible'] }],
          },
        };
      },
    },
  });

  assert.equal(capturedExtCmd.execute, true, 'Must forward execute=true so runExternalPortalAutofill executes draft pre-fill');
  assert.equal(capturedExtCmd.atsMode, 'draft', 'Tier-2 ATS must ALWAYS force atsMode=draft');
  assert.equal(capturedExtCmd.allowAccountCreation, false);
  assert.equal(outcome.status, 'draft_ready_for_review');
  assert.equal(outcome.autonomous_submit_allowed, false);
  assert.equal(outcome.submitted, false);
  assert.equal(outcome.target_site, 'icims');

  const ledgerAfter = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  assert.equal(ledgerAfter.assisted_ats_queue.length, 1);
  assert.equal(ledgerAfter.assisted_ats_queue[0].source_key, 'naukri:987654321098');
  assert.equal(ledgerAfter.assisted_ats_queue[0].ats, 'icims');
  assert.equal(ledgerAfter.pending_unknown_questions.length, 1);
  assert.equal(ledgerAfter.pending_unknown_questions[0].question, 'What is your preferred work shift?');
});

test('runAutonomousBatch aggregates Simplify vs AutoApply metrics, auto-detects target sites, and respects simplifyFirst: false', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-simplify-batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {},
  }, null, 2));

  let seenSimplifyFlag = null;
  const fakeContext = {
    newPage: async () => ({
      setDefaultTimeout: () => {},
      close: async () => {},
    }),
  };

  const result = await runAutonomousBatch({
    context: fakeContext,
    ledgerPath,
    capture: noopCapture,
    command: {
      execute: false,
      simplifyFirst: false,
      limit: 2,
      targets: [
        {
          jobUrl: 'https://careers.acme-synthetic.test/jobs/staff-sdet',
          title: 'Staff SDET',
        },
      ],
    },
    adapterLoaders: {
      externalPortal: async ({ command }) => {
        seenSimplifyFlag = command.simplifyFirst;
        return {
          status: 'draft_ready_for_review',
          simplify: { enabled: false, detected: false, triggered: false, status: 'disabled', filledCount: 0 },
          autoapply: { filledCount: 6, residualCount: 0, unknownQuestions: [] },
        };
      },
    },
  });

  assert.equal(seenSimplifyFlag, false);
  assert.equal(result.simplify_first, false);
  assert.equal(result.jobs_ready, 1);
  assert.equal(result.simplify_summary.simplify_filled_fields, 0);
  assert.equal(result.simplify_summary.autoapply_filled_fields, 6);
  assert.equal(result.portal_statuses.company_portal.status, 'ready');
});
});
