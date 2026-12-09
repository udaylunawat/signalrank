import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import {
  buildHiringCafeSearchUrl,
  classifyAtsDestination,
  discoverHiringCafeJobs,
} from '../autoapply/pilot_adapters/hiringcafe.mjs';
import { runAutonomousBatch } from '../autoapply/autonomous_pilot.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hiringcafe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic hiringcafe resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    candidate_facts: {
      city: 'Bengaluru',
      current_company: 'SyntheticCorp',
      linkedin_url: 'https://www.linkedin.com/in/asha-test',
      work_authorization: 'Authorized to work in India',
      requires_sponsorship: 'No',
    },
    job_filters: overrides.job_filters ?? {
      excluded_companies: ['BlockedCorp'],
      min_salary_lpa: 30,
      allow_undisclosed_salary: true,
    },
    playwright_attempts: overrides.playwright_attempts ?? [],
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-hc-1',
      limits: { greenhouse: 2, lever: 2, ashby: 2 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id };
}

async function startLoopback(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || 'hiring.cafe';
    const url = new URL(req.url, `https://${host}`);
    const out = handler(url, req);
    res.writeHead(out.status ?? 200, {
      'content-type': out.contentType ?? 'text/html; charset=utf-8',
      ...(out.headers ?? {}),
    });
    res.end(out.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(() => resolve())));
  const port = server.address().port;
  return async (context, hosts) => {
    await context.route('**/*', async route => {
      const req = route.request();
      const url = new URL(req.url());
      if (!hosts.includes(url.hostname)) return route.abort();
      const resp = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        method: req.method(),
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

test('buildHiringCafeSearchUrl encodes structured searchState JSON cleanly', () => {
  const raw = buildHiringCafeSearchUrl({
    query: 'Staff QA Automation',
    locations: ['Bengaluru, India', 'Pune, India'],
    workplaceTypes: ['Remote', 'Hybrid'],
    seniorityLevels: ['Senior', 'Staff'],
    dateFetchedPastNDays: 7,
    minSalary: 3000000,
    excludedCompanies: ['BlockedCorp'],
  });
  const parsed = new URL(raw);
  assert.equal(parsed.origin, 'https://hiring.cafe');
  const state = JSON.parse(parsed.searchParams.get('searchState'));
  assert.equal(state.searchQuery, 'Staff QA Automation');
  assert.deepEqual(state.locations, ['Bengaluru, India', 'Pune, India']);
  assert.deepEqual(state.workplaceTypes, ['Remote', 'Hybrid']);
  assert.deepEqual(state.seniorityLevel, ['Senior', 'Staff']);
  assert.equal(state.dateFetchedPastNDays, 7);
  assert.equal(state.minCompensationLowEnd, 3000000);
  assert.deepEqual(state.excludedCompanies, ['BlockedCorp']);
});

test('classifyAtsDestination separates Tier-1 ATS canonical keys from Tier-2 assisted queue', () => {
  const gh = classifyAtsDestination('https://boards.greenhouse.io/acme/jobs/123456?gh_src=hc');
  assert.equal(gh.tier, 1);
  assert.equal(gh.ats, 'greenhouse');
  assert.equal(gh.canonicalKey, 'greenhouse:acme:123456');

  const ghModern = classifyAtsDestination('https://job-boards.greenhouse.io/widgetco/jobs/98765');
  assert.equal(ghModern.tier, 1);
  assert.equal(ghModern.ats, 'greenhouse');
  assert.equal(ghModern.canonicalKey, 'greenhouse:widgetco:98765');

  const lever = classifyAtsDestination('https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555');
  assert.equal(lever.tier, 1);
  assert.equal(lever.ats, 'lever');
  assert.equal(lever.canonicalKey, 'lever:novacorp:11111111-2222-3333-4444-555555555555');

  const ashby = classifyAtsDestination('https://jobs.ashbyhq.com/orbitlabs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/application');
  assert.equal(ashby.tier, 1);
  assert.equal(ashby.ats, 'ashby');
  assert.equal(ashby.canonicalKey, 'ashby:orbitlabs:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');

  const wd = classifyAtsDestination('https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/QA-Lead_R1234');
  assert.equal(wd.tier, 2);
  assert.equal(wd.ats, 'workday');

  const custom = classifyAtsDestination('https://careers.example.invalid/jobs/42');
  assert.equal(custom.tier, 2);
  assert.equal(custom.ats, 'custom');

  const ghBoardRoot = classifyAtsDestination('https://boards.greenhouse.io/acme');
  assert.equal(ghBoardRoot.tier, 2);
  assert.equal(ghBoardRoot.reason, 'tier1_non_posting_path');
});

test('discoverHiringCafeJobs passively intercepts /api/search-jobs, deduplicates dual keys, filters, and persists Tier-2 queue', async t => {
  const env = makeEnv(t, {
    playwright_attempts: [
      {
        id: 'att-prev-1',
        batch_id: 'batch-old',
        site: 'greenhouse',
        key: 'greenhouse:acme:100',
        status: 'submitted',
      },
      {
        id: 'att-prev-2',
        batch_id: 'batch-old',
        site: 'hiringcafe',
        key: 'hiringcafe:hc-already-seen',
        status: 'submitted',
      },
    ],
  });

  const apiPayload = {
    results: [
      // Duplicate via ATS canonical key
      {
        id: 'hc-dup-ats',
        apply_url: 'https://boards.greenhouse.io/acme/jobs/100',
        v5_processed_job_data: { core_job_title: 'Staff SDET', company_name: 'Acme', yearly_min_compensation: 3500000, listed_compensation_currency: 'INR' },
      },
      // Duplicate via HiringCafe ID
      {
        id: 'hc-already-seen',
        apply_url: 'https://jobs.lever.co/acme/11111111-1111-1111-1111-111111111111',
        v5_processed_job_data: { core_job_title: 'Lead QA', company_name: 'Acme', yearly_min_compensation: 3800000, listed_compensation_currency: 'INR' },
      },
      // Excluded company
      {
        id: 'hc-blocked-co',
        apply_url: 'https://boards.greenhouse.io/blockedcorp/jobs/200',
        v5_processed_job_data: { core_job_title: 'Senior QA', company_name: 'BlockedCorp', yearly_min_compensation: 4000000, listed_compensation_currency: 'INR' },
      },
      // Below 30 LPA floor
      {
        id: 'hc-low-pay',
        apply_url: 'https://boards.greenhouse.io/lowpay/jobs/201',
        v5_processed_job_data: { core_job_title: 'QA Engineer', company_name: 'LowPay', yearly_min_compensation: 1800000, yearly_max_compensation: 2400000, listed_compensation_currency: 'INR' },
      },
      // Valid Tier-1 Greenhouse (undisclosed salary allowed)
      {
        id: 'hc-gh-1',
        apply_url: 'https://boards.greenhouse.io/acme/jobs/101',
        v5_processed_job_data: {
          core_job_title: 'Principal SDET',
          company_name: 'Acme Labs',
          formatted_workplace_location: 'Bengaluru, India',
          workplace_type: 'Hybrid',
        },
      },
      // Valid Tier-1 Lever (>= 30 LPA)
      {
        id: 'hc-lv-1',
        apply_url: 'https://jobs.lever.co/novacorp/22222222-2222-2222-2222-222222222222',
        v5_processed_job_data: {
          core_job_title: 'Staff QA Engineer',
          company_name: 'NovaCorp',
          formatted_workplace_location: 'Remote, India',
          yearly_min_compensation: 3600000,
          yearly_max_compensation: 4500000,
          listed_compensation_currency: 'INR',
        },
      },
      // Valid Tier-1 Ashby
      {
        id: 'hc-as-1',
        apply_url: 'https://jobs.ashbyhq.com/orbitlabs/33333333-3333-3333-3333-333333333333',
        v5_processed_job_data: {
          core_job_title: 'QA Automation Architect',
          company_name: 'OrbitLabs',
          formatted_workplace_location: 'Pune, India',
        },
      },
      // Tier-2 Workday -> Assisted ATS Queue
      {
        id: 'hc-wd-1',
        apply_url: 'https://bigco.wd5.myworkdayjobs.com/Careers/job/Staff-QA_R900',
        v5_processed_job_data: {
          core_job_title: 'Staff QA Lead',
          company_name: 'BigCo',
          formatted_workplace_location: 'Bengaluru, India',
          yearly_min_compensation: 4000000,
          listed_compensation_currency: 'INR',
        },
      },
    ],
  };

  const attachRoute = await startLoopback(t, url => {
    if (url.pathname === '/api/search-jobs') {
      return { contentType: 'application/json', body: JSON.stringify(apiPayload) };
    }
    return {
      body: `<!doctype html><html><body>
        <h1>HiringCafe Synthetic</h1>
        <div id="app">Loading...</div>
        <script>
          fetch('/api/search-jobs').then(r => r.json()).then(d => {
            document.getElementById('app').textContent = 'Loaded ' + d.results.length;
          });
        </script>
      </body></html>`,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const report = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/?searchState=%7B%22searchQuery%22%3A%22SDET%22%7D',
    ledgerPath: env.ledgerPath,
    limit: 10,
  });

  assert.equal(report.discovery_source, 'passive_api');
  assert.equal(report.total_observed, 8);
  assert.equal(report.skipped_seen, 2);
  assert.equal(report.skipped_filtered, 2);
  assert.equal(report.jobs.length, 3);
  assert.deepEqual(report.jobs.map(j => j.site), ['greenhouse', 'lever', 'ashby']);
  assert.equal(report.jobs[0].key, 'greenhouse:acme:101');
  assert.equal(report.jobs[1].salary_lpa, 36);
  assert.equal(report.jobs[1].max_salary_lpa, 45);
  assert.equal(report.assisted_queue.length, 1);
  assert.equal(report.assisted_queue[0].ats, 'workday');

  // Verify Tier-2 job persisted atomically in pilot-ledger.json
  const updatedLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(updatedLedger.assisted_ats_queue.length, 1);
  assert.equal(updatedLedger.assisted_ats_queue[0].key, 'hiringcafe:hc-wd-1');
  assert.equal(updatedLedger.assisted_ats_queue[0].status, 'manual_apply_recommended');
});

test('discoverHiringCafeJobs falls back cleanly to DOM cards when SSR renders without API fetch', async t => {
  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, () => ({
    body: `<!doctype html><html><body>
      <article data-job-id="hc-ssr-1">
        <h2>Senior QA Architect</h2>
        <span class="company">CloudTest</span>
        <span class="location">Bengaluru</span>
        <span class="salary">35 - 45 LPA</span>
        <a data-apply-url="https://boards.greenhouse.io/cloudtest/jobs/555" href="https://boards.greenhouse.io/cloudtest/jobs/555">Apply</a>
      </article>
      <article data-job-id="hc-ssr-2">
        <h2>Lead SDET</h2>
        <span class="company">EnterpriseCo</span>
        <span class="location">Pune</span>
        <a href="https://enterprise.wd1.myworkdayjobs.com/jobs/777">Apply</a>
      </article>
    </body></html>`,
  }));

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const report = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/',
    ledgerPath: env.ledgerPath,
    limit: 5,
  });

  assert.equal(report.discovery_source, 'dom_fallback');
  assert.equal(report.jobs.length, 1);
  assert.equal(report.jobs[0].key, 'greenhouse:cloudtest:555');
  assert.equal(report.jobs[0].salary_lpa, 35);
  assert.equal(report.assisted_queue.length, 1);
  assert.equal(report.assisted_queue[0].ats, 'workday');
});

test('runAutonomousBatch routes HiringCafe Tier-1 jobs into Greenhouse preflight lane', async t => {
  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, url => {
    if (url.hostname === 'hiring.cafe' && url.pathname === '/api/search-jobs') {
      return {
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              id: 'hc-batch-gh',
              apply_url: 'https://boards.greenhouse.io/acme/jobs/701',
              v5_processed_job_data: {
                core_job_title: 'Staff QA Engineer',
                company_name: 'Acme',
                yearly_min_compensation: 3800000,
                listed_compensation_currency: 'INR',
              },
            },
            {
              id: 'hc-batch-wd',
              apply_url: 'https://acme.wd5.myworkdayjobs.com/Careers/job/QA_R1',
              v5_processed_job_data: { core_job_title: 'QA Manager', company_name: 'Acme' },
            },
          ],
        }),
      };
    }
    if (url.hostname === 'hiring.cafe') {
      return { body: '<script>fetch("/api/search-jobs")</script><p>HC</p>' };
    }
    if (url.hostname === 'boards.greenhouse.io' && url.pathname === '/acme/jobs/701') {
      return {
        body: `<h1>Staff QA Engineer</h1>
          <form id="application_form">
            <label for="first_name">First Name *</label><input id="first_name" name="first_name" required />
            <label for="last_name">Last Name *</label><input id="last_name" name="last_name" required />
            <label for="email">Email *</label><input id="email" type="email" name="email" required />
            <input id="resume" type="file" name="resume" />
            <button id="submit_app" type="submit">Submit Application</button>
          </form>`,
      };
    }
    return { status: 404, body: 'not found' };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe', 'boards.greenhouse.io']);

  const batchResult = await runAutonomousBatch({
    context,
    ledgerPath: env.ledgerPath,
    command: {
      execute: false,
      sites: ['hiringcafe'],
      limit: 5,
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
      searchUrls: { hiringcafe: 'https://hiring.cafe/' },
    },
  });

  assert.equal(batchResult.status, 'batch_preflight_complete');
  assert.equal(batchResult.jobs_discovered, 1);
  assert.equal(batchResult.jobs_ready, 1);
  assert.equal(batchResult.results[0].site, 'greenhouse');
  assert.equal(batchResult.assisted_ats_queue.length, 1);
  assert.equal(batchResult.assisted_ats_queue[0].ats, 'workday');
});

test('discoverHiringCafeJobs skips assisted_ats_queue jobs with status applied_manual or dismissed by key or normalized apply_url', async t => {
  const env = makeEnv(t);
  const ledger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  // Seed assisted_ats_queue with one applied_manual (matched by key) and one dismissed (matched by normalized apply_url)
  ledger.assisted_ats_queue = [
    {
      key: 'hiringcafe:wd-applied-1',
      apply_url: 'https://example.wd5.myworkdayjobs.com/en-US/Ext/job/Applied-1',
      status: 'applied_manual',
    },
    {
      key: 'other:key-not-matching',
      apply_url: 'https://example.wd5.myworkdayjobs.com/en-US/Ext/job/Dismissed-2/',
      status: 'dismissed',
    },
  ];
  writeFileSync(env.ledgerPath, JSON.stringify(ledger, null, 2));

  const attachRoute = await startLoopback(t, url => {
    if (url.hostname === 'hiring.cafe' && url.pathname === '/api/search-jobs') {
      return {
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            {
              id: 'wd-applied-1',
              title: 'Staff QA Engineer',
              company: 'AppliedCo',
              location: 'Remote',
              apply_url: 'https://example.wd5.myworkdayjobs.com/en-US/Ext/job/Applied-1',
            },
            {
              id: 'wd-dismissed-2',
              title: 'Senior SDET',
              company: 'DismissedCo',
              location: 'Remote',
              apply_url: 'https://example.wd5.myworkdayjobs.com/en-US/Ext/job/Dismissed-2#section',
            },
            {
              id: 'gh-fresh-3',
              title: 'Automation Engineer',
              company: 'FreshCo',
              location: 'Remote',
              apply_url: 'https://boards.greenhouse.io/freshco/jobs/333333',
            },
          ],
        }),
      };
    }
    if (url.hostname === 'hiring.cafe') {
      return {
        status: 200,
        contentType: 'text/html',
        body: `<!doctype html><html><body>
          <script>
            fetch('/api/search-jobs', { method: 'POST', body: '{}' }).catch(() => {});
          </script>
        </body></html>`,
      };
    }
    return { status: 404, body: 'not found' };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const res = await discoverHiringCafeJobs({
    context,
    ledgerPath: env.ledgerPath,
    searchUrl: 'https://hiring.cafe/',
    seen: new Set(),
    limit: 5,
  });

  assert.equal(res.skipped_seen, 2);
  assert.equal(res.jobs.length, 1);
  assert.equal(res.jobs[0].posting_id, 'freshco:333333');
});

test('P1-30: classifyAtsDestination and discoverHiringCafeJobs reject credential-bearing and non-http(s) apply_url', async t => {
  const cred = classifyAtsDestination('https://user:secret@careers.example.invalid/jobs/1');
  assert.equal(cred.reason, 'credential_bearing_url');

  const jsUrl = classifyAtsDestination('javascript:alert(1)');
  assert.equal(jsUrl.reason, 'unsupported_protocol');

  const env = makeEnv(t);
  const attachRoute = await startLoopback(t, url => {
    if (url.hostname === 'hiring.cafe' && url.pathname === '/api/search-jobs') {
      return {
        contentType: 'application/json',
        body: JSON.stringify({
          results: [
            { id: 'bad-cred', title: 'Staff QA', company: 'BadCo', apply_url: 'https://alice:pw@careers.example.invalid/jobs/1' },
            { id: 'bad-js', title: 'Staff QA', company: 'BadCo2', apply_url: 'javascript:void(0)' },
            { id: 'good-wd', title: 'Staff QA', company: 'GoodCo', apply_url: 'https://goodco.wd5.myworkdayjobs.com/jobs/1' },
          ],
        }),
      };
    }
    return { body: '<script>fetch("/api/search-jobs")</script>' };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const report = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/',
    ledgerPath: env.ledgerPath,
    limit: 5,
  });

  assert.equal(report.skipped_filtered, 2);
  assert.equal(report.assisted_queue.length, 1);
  assert.equal(report.assisted_queue[0].source_job_id, 'good-wd');
});

test('discoverHiringCafeJobs paginates /api/search-jobs and respects lowMemoryMode maxPages=1 cap', async t => {
  const attachRoute = await startLoopback(t, url => {
    if (url.pathname === '/api/search-jobs') {
      const pageNum = url.searchParams.get('page') || '1';
      return {
        contentType: 'application/json',
        body: JSON.stringify({
          results: pageNum === '1'
            ? [{ id: 'p1-gh', title: 'Staff Engineer', company: 'Co1', apply_url: 'https://boards.greenhouse.io/co1/jobs/101' }]
            : [{ id: 'p2-gh', title: 'Principal Engineer', company: 'Co2', apply_url: 'https://boards.greenhouse.io/co2/jobs/102' }],
        }),
      };
    }
    return {
      body: `
        <div id="jobs"></div>
        <button id="load-more" onclick="fetch('/api/search-jobs?page=2')">Load More</button>
        <script>fetch('/api/search-jobs?page=1');</script>
      `,
    };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const multiPageReport = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/',
    limit: 5,
    maxPages: 2,
    lowMemoryMode: false,
  });
  assert.equal(multiPageReport.jobs.length, 2);

  const lowMemReport = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/',
    limit: 5,
    maxPages: 3,
    lowMemoryMode: true,
  });
  assert.equal(lowMemReport.jobs.length, 1);
});

test('classifyAtsDestination promotes Workday to Tier-1 only when promoteWorkdayToAutomated is true', () => {
  const wdUrl = 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Staff-QA_JR100';
  const defaultRes = classifyAtsDestination(wdUrl);
  assert.equal(defaultRes.ats, 'workday');
  assert.equal(defaultRes.tier, 2);

  const promotedRes = classifyAtsDestination(wdUrl, { promoteWorkdayToAutomated: true });
  assert.equal(promotedRes.ats, 'workday');
  assert.equal(promotedRes.tier, 1);
  assert.ok(promotedRes.canonicalKey.startsWith('workday:'));
});

test('discoverHiringCafeJobs extracts __NEXT_DATA__ props.pageProps.ssrHits with discovery_source=next_data_ssr', async (t) => {
  const ssrPayload = {
    props: {
      pageProps: {
        ssrHits: [
          {
            id: 'ssr-gh-1',
            apply_url: 'https://job-boards.greenhouse.io/acme/jobs/12345',
            job_information: { title: 'Staff SDET' },
            v5_processed_job_data: {
              core_job_title: 'Staff SDET',
              company_name: 'Acme Corp',
              workplace_type: 'Remote',
              formatted_workplace_location: 'Remote',
            },
          },
          {
            id: 'ssr-wd-2',
            apply_url: 'https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/QA-Lead_JR202',
            job_information: { title: 'QA Lead' },
            v5_processed_job_data: {
              core_job_title: 'QA Lead',
              company_name: 'Acme Corp',
              workplace_type: 'Hybrid',
              formatted_workplace_location: 'Bengaluru, India',
            },
          },
        ],
      },
    },
  };

  const attachRoute = await startLoopback(t, (reqUrl) => {
    if (reqUrl.pathname === '/' || reqUrl.pathname === '/classic') {
      return {
        body: `<!doctype html><html><head></head><body><main>HiringCafe SSR</main><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(ssrPayload)}</script></body></html>`,
      };
    }
    return { status: 404, body: 'not found' };
  });

  const context = await sharedBrowser.newContext();
  t.after(() => context.close());
  await attachRoute(context, ['hiring.cafe']);

  const report = await discoverHiringCafeJobs({
    context,
    searchUrl: 'https://hiring.cafe/classic',
    limit: 10,
    maxPages: 1,
    promoteWorkdayToAutomated: true,
    tier1Only: true,
  });

  assert.equal(report.discovery_source, 'next_data_ssr');
  assert.equal(report.jobs.length, 2);
  assert.equal(report.jobs[0].ats, 'greenhouse');
  assert.equal(report.jobs[0].tier, 1);
  assert.equal(report.jobs[1].ats, 'workday');
  assert.equal(report.jobs[1].tier, 1);
});
