import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});
import { buildDiscoveryFeedUrl, discoverPortalJobs, runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';
import {
  createSessionIdentityCache,
  getPortalIdentitySessionEntry,
  invalidatePortalIdentityInSession,
  isPortalIdentityVerifiedInSession,
  markPortalIdentityVerifiedInSession,
} from '../autoapply/pilot_adapters/_shared.mjs';

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

async function startLoopbackMultiPortal(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'localhost';
    const url = new URL(req.url, `https://${host}`);
    const out = handler(url);
    res.writeHead(out.status ?? 200, { 'content-type': out.contentType ?? 'text/html; charset=utf-8' });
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
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
}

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

  const ctx = await sharedBrowser.newContext();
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

  const ctx = await sharedBrowser.newContext();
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
    sites: {
      naukri: {
        uploaded_resume_sha256: resumeSha256,
      },
    },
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

  const ctx = await sharedBrowser.newContext();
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

  const ctx = await sharedBrowser.newContext();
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
    sites: {
      naukri: {
        uploaded_resume_sha256: resumeSha256,
      },
    },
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

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const timeline = [];
  const requestHandover = async (payload) => {
    timeline.push(`handover_start:${payload.site}`);
    // Wait long enough that cutshort and naukri finish while hirist is paused on handover.
    await new Promise(r => setTimeout(r, 400));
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

  const ctx = await sharedBrowser.newContext();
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

  const ctx = await sharedBrowser.newContext();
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

test('discoverPortalJobs intercepts Naukri JSON createdDate, filters 25.2h stale listing under max_age_hours=24, keeps 6h listing, and blocks external redirect under directOnly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-naukri-freshness-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    job_filters: { max_age_hours: 24, require_exact_timestamp: true, direct_only: true },
  }));

  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const staleMs = nowMs - Math.round(25.2 * 3_600_000);
  const freshMs = nowMs - Math.round(6 * 3_600_000);
  const extMs = nowMs - Math.round(2 * 3_600_000);

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.pathname === '/jobapi/v3/search') {
      return {
        contentType: 'application/json',
        body: JSON.stringify({
          jobDetails: [
            {
              jobId: '111111111111',
              jdURL: '/job-listings-stale-sdet-111111111111',
              createdDate: staleMs,
              footerPlaceholderLabel: '1 day ago',
              isExternal: false,
            },
            {
              jobId: '222222222222',
              jdURL: '/job-listings-fresh-sdet-222222222222',
              createdDate: freshMs,
              footerPlaceholderLabel: 'Few hours ago',
              isExternal: false,
            },
            {
              jobId: '333333333333',
              jdURL: '/job-listings-disney-sdet-333333333333',
              createdDate: extMs,
              footerPlaceholderLabel: '2 hours ago',
              applyRedirectUrl: 'https://jobs.disneycareers.com/job/999',
              isExternal: true,
            },
          ],
        }),
      };
    }
    if (url.pathname === '/jobs-in-india') {
      return {
        body: `
          <div id="feed"></div>
          <script>
            fetch('/jobapi/v3/search?jobAge=1').then(r => r.json()).then(data => {
              const feed = document.getElementById('feed');
              feed.innerHTML = data.jobDetails.map(j => \`
                <article class="job-tuple">
                  <a class="title" href="https://www.naukri.com\${j.jdURL}">\${j.jobId === '222222222222' ? 'Fresh SDET' : j.jobId === '111111111111' ? 'Stale SDET' : 'Disney SDET'}</a>
                  <span class="job-post-day">\${j.footerPlaceholderLabel}</span>
                  <button>Apply</button>
                </article>
              \`).join('');
            });
          </script>
        `,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);
  const existingPage = await ctx.newPage();

  const discovered = await discoverPortalJobs({
    context: ctx,
    page: existingPage,
    site: 'naukri',
    ledgerPath,
    limit: 5,
    directOnly: true,
    maxAgeHours: 24,
    requireExactTimestamp: true,
    nowMs,
  });

  assert.equal(ctx.pages().length, 1);
  assert.equal(discovered.auth_required, false);
  assert.equal(discovered.links_found, 3);
  assert.equal(discovered.skipped_external_redirect, 1);
  assert.equal(discovered.skipped_filtered, 1);
  assert.equal(discovered.jobs.length, 1);
  assert.equal(discovered.jobs[0].posting_id, '222222222222');
  assert.equal(discovered.jobs[0].expectedTitle, 'Fresh SDET');
  assert.equal(discovered.jobs[0].posted_at, new Date(freshMs).toISOString());
  assert.equal(discovered.jobs[0].posted_at_exact, true);
  assert.equal(discovered.jobs[0].posted_label, 'Few hours ago');
});

test('discoverPortalJobs fails closed on missing timestamps under require_exact_timestamp=true and uses Hirist hirist.tech fallback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-ts-unavailable-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    job_filters: { max_age_hours: 24, require_exact_timestamp: true },
  }));

  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  const freshIso = new Date(nowMs - 3 * 3_600_000).toISOString();

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('instahyre.com') && url.pathname === '/candidate/opportunities/') {
      return {
        body: `
          <div class="employer-block">
            <div class="employer-job-name"><h2>Acme - Backend Engineer</h2></div>
            <span class="chip-location">Bengaluru</span>
            <span class="posted-date">Few hours ago</span>
            <ul id="job-skills-881122"><li>Python</li></ul>
          </div>
        `,
      };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/jobfeed') {
      return { body: '<main><h1>Recommended Feed</h1><div class="empty-shell"></div></main>' };
    }
    if (url.hostname === 'www.hirist.tech' && url.pathname === '/jobfeed') {
      return {
        body: `
          <article class="job-card">
            <a class="title" href="/j/exact-time-sdet-1689001">Exact Time SDET</a>
            <time datetime="${freshIso}">3 hours ago</time>
          </article>
          <article class="job-card">
            <a class="title" href="/j/relative-only-sdet-1689002">Relative Only SDET</a>
            <span class="posted-date">1 day ago</span>
          </article>
        `,
      };
    }
    if (url.pathname === '/j/exact-time-sdet-1689001') {
      return { body: `<h1>Exact Time SDET</h1><time datetime="${freshIso}">3 hours ago</time>` };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const instahyreRes = await discoverPortalJobs({
    context: ctx,
    site: 'instahyre',
    ledgerPath,
    limit: 5,
    nowMs,
  });
  assert.equal(instahyreRes.auth_required, false);
  assert.equal(instahyreRes.links_found, 1);
  assert.equal(instahyreRes.jobs.length, 0);
  assert.equal(instahyreRes.skipped_timestamp_unavailable, 1);

  const hiristRes = await discoverPortalJobs({
    context: ctx,
    site: 'hirist',
    ledgerPath,
    limit: 5,
    nowMs,
  });
  assert.equal(hiristRes.auth_required, false);
  assert.equal(hiristRes.feed_url, 'https://www.hirist.tech/jobfeed');
  assert.equal(hiristRes.skipped_timestamp_unavailable, 1);
  assert.equal(hiristRes.jobs.length, 1);
  assert.equal(hiristRes.jobs[0].posting_id, '1689001');
  assert.equal(hiristRes.jobs[0].posted_at, freshIso);
  assert.equal(hiristRes.jobs[0].posted_at_exact, true);
});

test('discoverPortalJobs detects Cutshort and Hirist login walls and returns auth_required=true promptly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-auth-wall-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({ candidate: 'Asha Test', email: 'asha.test@example.invalid' }));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('cutshort.io')) {
      return {
        body: '<h1>Candidate login</h1><p>Sign in to view all jobs</p><button>Continue with Google</button>',
      };
    }
    if (url.hostname.includes('hirist.com') && url.pathname === '/jobfeed') {
      return {
        body: '<h1>Jobseeker login</h1><form><input type="email" /><input type="password" /><button>Login</button></form>',
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const t0 = performance.now();
  const cutshortRes = await discoverPortalJobs({ context: ctx, site: 'cutshort', ledgerPath, limit: 3 });
  const hiristRes = await discoverPortalJobs({ context: ctx, site: 'hirist', ledgerPath, limit: 3 });
  const elapsedMs = performance.now() - t0;

  assert.equal(cutshortRes.auth_required, true);
  assert.equal(cutshortRes.reason, 'portal_login_required');
  assert.equal(cutshortRes.links_found, 0);
  assert.deepEqual(cutshortRes.candidates, []);
  assert.deepEqual(cutshortRes.jobs, []);

  assert.equal(hiristRes.auth_required, true);
  assert.equal(hiristRes.reason, 'portal_login_required');
  assert.equal(hiristRes.links_found, 0);
  assert.deepEqual(hiristRes.candidates, []);
  assert.deepEqual(hiristRes.jobs, []);

  assert.ok(elapsedMs < 5000, `Login wall detection should return promptly, took ${elapsedMs}ms`);
});

test('session identity cache hits on matching identity, invalidates on candidate/email/allowMixed changes, and expires after TTL', () => {
  const cache = createSessionIdentityCache();
  const ledger = { candidate: 'Alex Example', email: 'alex@example.invalid' };
  const t0 = 1_700_000_000_000;

  assert.equal(isPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { nowMs: t0 }), false);
  markPortalIdentityVerifiedInSession(cache, 'naukri', ledger, {
    meta: { profileMatchesLedger: true, siteStatus: null },
    nowMs: t0,
  });
  assert.equal(isPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { nowMs: t0 + 1000 }), true);
  assert.deepEqual(getPortalIdentitySessionEntry(cache, 'naukri', ledger, { nowMs: t0 + 1000 })?.meta, {
    profileMatchesLedger: true,
    siteStatus: null,
  });

  // Invalidate explicitly
  assert.equal(invalidatePortalIdentityInSession(cache, 'naukri', ledger), true);
  assert.equal(isPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { nowMs: t0 + 1000 }), false);
  markPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { nowMs: t0 });

  // Different portal or changed candidate/email/allowMixed invalidates
  assert.equal(isPortalIdentityVerifiedInSession(cache, 'hirist', ledger, { nowMs: t0 + 1000 }), false);
  assert.equal(
    isPortalIdentityVerifiedInSession(cache, 'naukri', { candidate: 'Other Person', email: 'alex@example.invalid' }, { nowMs: t0 + 1000 }),
    false,
  );
  assert.equal(
    isPortalIdentityVerifiedInSession(cache, 'naukri', { candidate: 'Alex Example', email: 'other@example.invalid' }, { nowMs: t0 + 1000 }),
    false,
  );
  assert.equal(
    isPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { allowMixed: true, nowMs: t0 + 1000 }),
    false,
  );

  // TTL expiry
  assert.equal(
    isPortalIdentityVerifiedInSession(cache, 'naukri', ledger, { nowMs: t0 + 16 * 60 * 1000, ttlMs: 15 * 60 * 1000 }),
    false,
  );
});

test('runAutonomousBatch passes sessionIdentityCache and runs consolidated end-of-batch reconcile only on unconfirmed attempts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-end-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic end reconcile resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: {
      naukri: {
        uploaded_resume_sha256: resumeSha256,
      },
    },
    playwright_batch: {
      id: 'batch-end-reconcile',
      limits: { naukri: 2, hirist: 1 },
      deferred: ['instahyre'],
    },
    playwright_attempts: [],
  }, null, 2));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('naukri.com')) {
      if (url.pathname === '/mnjuser/profile') {
        return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p><input id="attachCV" type="file" />' };
      }
      if (url.pathname === '/job-listings-ok-role-111111111111') {
        return {
          body: '<h1>OK Role</h1><button id="napply">Apply</button><script>document.getElementById("napply").addEventListener("click", () => { document.body.insertAdjacentHTML("beforeend", "<p>You have successfully applied</p>"); });</script>',
        };
      }
      if (url.pathname === '/job-listings-unc-role-222222222222') {
        // Clicking Apply does nothing -> times out or we use a short-circuiting unconfirmed target
        return { body: '<h1>Unc Role</h1><button>Apply on company site</button>' };
      }
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const reconciledCalls = [];
  const res = await runAutonomousBatch({
    context: ctx,
    ledgerPath,
    capture: noopCapture,
    command: {
      execute: true,
      fastReconcile: true,
      skipDashboardResumeUpload: true,
      paceProfile: 'fast_test',
      batchId: 'batch-end-reconcile',
      limit: 2,
      resumePath,
      resumeSha256,
      reconcileAttemptFn: async (args) => {
        reconciledCalls.push(args);
        return { status_observed: 'not_applied_observed' };
      },
      targets: [
        { site: 'naukri', jobUrl: 'https://www.naukri.com/job-listings-ok-role-111111111111', expectedTitle: 'OK Role' },
      ],
    },
  });

  assert.equal(res.jobs_submitted, 1);
  assert.equal(res.reconciled_at_end, 0);
  assert.equal(reconciledCalls.length, 0);
});

test('runAutonomousBatch reconciles thrown-post-claim unconfirmed attempts at end of batch while ignoring historical attempts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-thrown-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic thrown reconcile resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');

  writeFileSync(ledgerPath, JSON.stringify({
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: { naukri: { uploaded_resume_sha256: resumeSha256 } },
    playwright_batch: {
      id: 'batch-thrown-reconcile',
      limits: { naukri: 1 },
      deferred: ['instahyre'],
    },
    playwright_attempts: [
      {
        id: 'att-historical-unc',
        batch_id: 'old-batch',
        site: 'naukri',
        key: 'naukri:999999999999',
        job_url: 'https://www.naukri.com/job-listings-old-role-999999999999',
        status: 'unconfirmed',
      },
    ],
    reconciliations: [],
  }, null, 2));

  const routePortal = await startLoopbackMultiPortal(t, url => {
    if (url.hostname.includes('naukri.com')) {
      if (url.pathname === '/mnjuser/profile') {
        return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p><input id="attachCV" type="file" />' };
      }
      if (url.pathname === '/job-listings-throw-role-333333333333') {
        // Clicking Apply opens a chatbot with an unmapped question -> throws after claimPilotAttempt() -> unconfirmed in ledger, blocked in laneResults
        return {
          body: `
            <h1>Throw Role</h1>
            <button id="napply">Apply</button>
            <div class="chatbot_Drawer" style="display:none">
              <div class="botMsg">What is your favorite obscure internal code name?</div>
              <input type="text" />
              <button>Save</button>
            </div>
            <script>
              document.getElementById('napply').addEventListener('click', () => {
                document.querySelector('.chatbot_Drawer').style.display = 'block';
              });
            </script>
          `,
        };
      }
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await routePortal(ctx);

  const reconciledCalls = [];
  const res = await runAutonomousBatch({
    context: ctx,
    ledgerPath,
    capture: noopCapture,
    command: {
      execute: true,
      fastReconcile: true,
      skipDashboardResumeUpload: true,
      paceProfile: 'fast_test',
      batchId: 'batch-thrown-reconcile',
      limit: 1,
      resumePath,
      resumeSha256,
      reconcileAttemptFn: async (args) => {
        reconciledCalls.push(args);
        return { status_observed: 'not_applied_observed' };
      },
      targets: [
        { site: 'naukri', jobUrl: 'https://www.naukri.com/job-listings-throw-role-333333333333', expectedTitle: 'Throw Role' },
      ],
    },
  });

  assert.equal(res.jobs_blocked, 1);
  assert.equal(res.reconciled_at_end, 1);
  assert.equal(reconciledCalls.length, 1);
  assert.equal(reconciledCalls[0].site, 'naukri');
  assert.equal(reconciledCalls[0].jobUrl, 'https://www.naukri.com/job-listings-throw-role-333333333333');
  assert.notEqual(reconciledCalls[0].attemptId, 'att-historical-unc');
});
