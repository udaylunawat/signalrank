import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireTestBrowser, closeHttpServerFast } from './_shared_browser.mjs';
import { PilotBenchmark } from '../autoapply/pilot_benchmark.mjs';
import { classifyObservedPage } from '../autoapply/naukri.mjs';
import {
  classifyExternalPortalUrl,
  extractStaticExternalUrlFromCandidate,
  isHostAllowedForSite,
  resolveExternalPortalRedirect,
} from '../autoapply/pilot_adapters/_shared.mjs';
import { run as runNaukri } from '../autoapply/pilot_adapters/naukri.mjs';
import { run as runHirist } from '../autoapply/pilot_adapters/hirist.mjs';
import {
  completeCutshortPostApplyQuestionnaire,
  run as runCutshort,
} from '../autoapply/pilot_adapters/cutshort.mjs';
import { run as runInstahyre } from '../autoapply/pilot_adapters/instahyre.mjs';

const noopCapture = async (page, stage) => ({ stage, url: page.url(), synthetic: true });

function makeFixtureEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'naukri-ext-portal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, 'pilot-ledger.json');
  const resumePath = join(dir, 'resume.pdf');
  const bytes = Buffer.from('%PDF-1.4\nsynthetic external portal resume\n');
  writeFileSync(resumePath, bytes);
  const resumeSha256 = createHash('sha256').update(bytes).digest('hex');
  const ledger = {
    candidate: 'Asha Test',
    email: 'asha.test@example.invalid',
    sites: overrides.sites ?? {},
    ...(overrides.job_filters ? { job_filters: overrides.job_filters } : {}),
    ...(overrides.candidate_facts ? { candidate_facts: overrides.candidate_facts } : {}),
    playwright_batch: overrides.playwright_batch ?? {
      id: 'batch-ext-1',
      limits: { naukri: 2, hirist: 2, cutshort: 2, instahyre: 2 },
      deferred: [],
    },
  };
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
  return { dir, ledgerPath, resumePath, resumeSha256, batchId: ledger.playwright_batch.id };
}

async function startLoopbackRouter(t, handler) {
  const server = http.createServer((req, res) => {
    const host = req.headers['x-portal-host'] || '127.0.0.1';
    const proto = req.headers['x-portal-host'] ? 'https' : 'http';
    const url = new URL(req.url, `${proto}://${host}`);
    const result = handler(url, req);
    res.writeHead(result.status ?? 200, {
      'content-type': result.contentType ?? 'text/html; charset=utf-8',
      ...(result.headers ?? {}),
    });
    res.end(result.body ?? '');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => closeHttpServerFast(server));
  const port = server.address().port;
  const attach = async (context, hosts) => {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1' && String(url.port) === String(port)) {
        return route.continue();
      }
      if (!hosts.includes(url.hostname)) return route.abort();
      const resp = await fetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
        headers: { 'x-portal-host': url.hostname },
        redirect: 'manual',
      });
      const location = resp.headers.get('location');
      if (location && resp.status >= 300 && resp.status < 400) {
        return route.fulfill({ status: resp.status, headers: { location }, body: '' });
      }
      return route.fulfill({
        status: resp.status,
        contentType: resp.headers.get('content-type') || 'text/html; charset=utf-8',
        body: await resp.text(),
      });
    });
  };
  return { port, attach };
}

test('classifyExternalPortalUrl classifies Tier-1 ATS, Tier-2 ATS, generic company portals, and rejects unsafe targets', () => {
  const gh = classifyExternalPortalUrl('https://boards.greenhouse.io/acme/jobs/123456?gh_src=naukri', { sourceSite: 'naukri' });
  assert.equal(gh.valid, true);
  assert.equal(gh.ats, 'greenhouse');
  assert.equal(gh.portalType, 'tier1_ats');
  assert.equal(gh.tier, 1);
  assert.equal(gh.canonicalKey, 'greenhouse:acme:123456');
  assert.equal(gh.autoSubmitAllowed, true);

  const lever = classifyExternalPortalUrl('https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555');
  assert.equal(lever.valid, true);
  assert.equal(lever.ats, 'lever');
  assert.equal(lever.tier, 1);
  assert.equal(lever.canonicalKey, 'lever:novacorp:11111111-2222-3333-4444-555555555555');

  const ashby = classifyExternalPortalUrl('https://jobs.ashbyhq.com/orbitlabs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(ashby.valid, true);
  assert.equal(ashby.ats, 'ashby');
  assert.equal(ashby.tier, 1);

  const workday = classifyExternalPortalUrl('https://bigco.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Staff-QA_R777');
  assert.equal(workday.valid, true);
  assert.equal(workday.ats, 'workday');
  assert.equal(workday.portalType, 'tier1_ats');
  assert.equal(workday.tier, 1);
  assert.equal(workday.canonicalKey, 'workday:bigco:Staff-QA_R777');

  const ghRoot = classifyExternalPortalUrl('https://boards.greenhouse.io/acme');
  assert.equal(ghRoot.valid, true);
  assert.equal(ghRoot.ats, 'greenhouse');
  assert.equal(ghRoot.tier, 2);
  assert.equal(ghRoot.autoSubmitAllowed, false);
  assert.equal(ghRoot.reason, 'tier1_non_posting_path');

  const tier2Cases = [
    ['https://careers-acme.icims.com/jobs/101/job', 'icims'],
    ['https://acme.taleo.net/careersection/ex/jobdetail.ftl?job=101', 'taleo'],
    ['https://career5.successfactors.eu/career?job=101', 'successfactors'],
    ['https://jobs.smartrecruiters.com/Acme/743999123456', 'smartrecruiters'],
    ['https://acme.bamboohr.com/careers/42', 'bamboohr'],
    ['https://apply.workable.com/acme/j/ABC12345/', 'workable'],
  ];
  for (const [url, expectedAts] of tier2Cases) {
    const out = classifyExternalPortalUrl(url, { sourceSite: 'naukri' });
    assert.equal(out.valid, true, url);
    assert.equal(out.ats, expectedAts, url);
    assert.equal(out.portalType, 'tier2_ats', url);
    assert.equal(out.tier, 2, url);
    assert.equal(out.autoSubmitAllowed, false, url);
  }

  const generic = classifyExternalPortalUrl('https://careers.synthcorp.invalid/openings/staff-sdet', { sourceSite: 'naukri' });
  assert.equal(generic.valid, true);
  assert.equal(generic.ats, 'company_portal');
  assert.equal(generic.portalType, 'company_portal');
  assert.equal(generic.tier, 2);
  assert.equal(generic.autoSubmitAllowed, false);

  // Safety failures
  assert.equal(classifyExternalPortalUrl('javascript:alert(1)').valid, false);
  assert.equal(classifyExternalPortalUrl('https://user:secret@careers.synthcorp.invalid/job/1').reason, 'credential_bearing_url');
  assert.equal(classifyExternalPortalUrl('http://careers.synthcorp.invalid/job/1').reason, 'insecure_http_not_allowed');
  assert.equal(classifyExternalPortalUrl('http://127.0.0.1:4321/apply').reason, 'loopback_not_allowed');
  assert.equal(classifyExternalPortalUrl('https://www.naukri.com/job-listings-x-123456789012', { sourceSite: 'naukri' }).reason, 'same_portal_url');

  // Loopback opt-in allowed only for loopback host
  const lb = classifyExternalPortalUrl('http://127.0.0.1:4321/apply', { allowLoopback: true, sourceSite: 'naukri' });
  assert.equal(lb.valid, true);
  assert.equal(lb.ats, 'company_portal');
  assert.equal(lb.autoSubmitAllowed, false);
  assert.equal(classifyExternalPortalUrl('http://careers.synthcorp.invalid/job/1', { allowLoopback: true }).reason, 'insecure_http_not_allowed');
});

test('isHostAllowedForSite enforces strict host allowlists including hirist.tech and rejects lookalikes', () => {
  assert.equal(isHostAllowedForSite('hirist', 'www.hirist.com'), true);
  assert.equal(isHostAllowedForSite('hirist', 'www.hirist.tech'), true);
  assert.equal(isHostAllowedForSite('hirist', 'hirist.tech'), true);
  assert.equal(isHostAllowedForSite('hirist', 'hirist.tech.evil.test'), false);
  assert.equal(isHostAllowedForSite('naukri', 'www.naukri.com'), true);
  assert.equal(isHostAllowedForSite('naukri', 'naukri.com.evil.test'), false);
  assert.equal(isHostAllowedForSite('workday', 'acme.wd5.myworkdayjobs.com'), true);
  assert.equal(isHostAllowedForSite('greenhouse', 'job-boards.eu.greenhouse.io'), true);
  assert.equal(isHostAllowedForSite('greenhouse', 'evilgreenhouse.io'), false);
});

test('extractStaticExternalUrlFromCandidate extracts href, data-url, onclick, and Naukri redirect query params', () => {
  const fromHref = extractStaticExternalUrlFromCandidate({
    href: 'https://boards.greenhouse.io/acme/jobs/777',
    baseUrl: 'https://www.naukri.com/job-listings-test-120326501725',
    sourceSite: 'naukri',
  });
  assert.equal(fromHref.destination.canonicalKey, 'greenhouse:acme:777');

  const fromOnclick = extractStaticExternalUrlFromCandidate({
    onclick: "window.open('https://jobs.lever.co/acme/11111111-2222-3333-4444-555555555555', '_blank')",
    baseUrl: 'https://www.naukri.com/job-listings-test-120326501725',
    sourceSite: 'naukri',
  });
  assert.equal(fromOnclick.destination.ats, 'lever');

  const fromBounce = extractStaticExternalUrlFromCandidate({
    href: 'https://www.naukri.com/jd/redirect?redirectUrl=https%3A%2F%2Fjobs.ashbyhq.com%2Forbitlabs%2Faaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    baseUrl: 'https://www.naukri.com/job-listings-test-120326501725',
    sourceSite: 'naukri',
  });
  assert.equal(fromBounce.destination.ats, 'ashby');
  assert.equal(fromBounce.destination.tier, 1);
});

test('classifyObservedPage detects external links, variants, expired body text, applied dates, and login prompts', () => {
  assert.equal(classifyObservedPage({ links: [{ text: 'Apply on company website', href: 'https://careers.acme.invalid/1' }] }).status, 'employer_redirect_entry');
  assert.equal(classifyObservedPage({ links: [{ text: 'Apply', href: 'https://boards.greenhouse.io/acme/jobs/123' }] }).status, 'employer_redirect_entry');
  assert.equal(classifyObservedPage({ buttons: ['Apply externally'] }).status, 'employer_redirect_entry');
  assert.equal(classifyObservedPage({ buttons: ['Login to apply'] }).status, 'authentication_entry_observed');
  assert.equal(classifyObservedPage({ bodyText: 'Sorry, this job has expired and is no longer available.' }).status, 'closed');
  assert.equal(classifyObservedPage({ buttons: ['Applied on 10 Dec'] }).status, 'already_applied_observed');
});

test('resolveExternalPortalRedirect handles static URL, popup tab, same-tab navigation, and cleans up disallowed popups', async () => {
  const job = {
    site: 'naukri',
    posting_id: '100000000001',
    key: 'naukri:100000000001',
    url: 'https://www.naukri.com/job-listings-test-100000000001',
  };

  // 1. Static href resolution (no click, no popup)
  const staticEvidence = {};
  const staticRes = await resolveExternalPortalRedirect({
    context: { on() {}, off() {} },
    page: { url: () => job.url },
    sourceSite: 'naukri',
    job,
    expectedTitle: 'Staff SDET',
    preview: {
      found: true,
      staticUrl: 'https://boards.greenhouse.io/acme/jobs/501',
      staticSource: 'href',
      destination: classifyExternalPortalUrl('https://boards.greenhouse.io/acme/jobs/501', { sourceSite: 'naukri' }),
      company: 'Acme Labs',
      location: 'Bengaluru',
    },
    evidence: staticEvidence,
  });
  assert.equal(staticRes.status, 'external_company_portal');
  assert.equal(staticRes.atsSite, 'greenhouse');
  assert.equal(staticRes.portalType, 'tier1_ats');
  assert.equal(staticRes.popupOpened, false);
  assert.equal(staticRes.targetPage, null);
  assert.equal(staticRes.company, 'Acme Labs');
  assert.equal(staticEvidence.external_redirect.resolution_method, 'static:href');

  // 2. Popup tab resolution
  const listeners = new Set();
  const mockContext = {
    on: (ev, fn) => { if (ev === 'page') listeners.add(fn); },
    off: (ev, fn) => { if (ev === 'page') listeners.delete(fn); },
  };
  let popupClosed = false;
  const mockPopup = {
    isClosed: () => popupClosed,
    url: () => 'https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555',
    waitForLoadState: async () => null,
    waitForURL: async () => null,
    close: async () => { popupClosed = true; },
  };
  const mockPage = {
    url: () => job.url,
    waitForURL: () => new Promise(() => {}),
    evaluate: async () => null,
  };
  const mockLocator = {
    count: async () => 1,
    evaluate: async () => null,
    click: async () => {
      for (const fn of [...listeners]) fn(mockPopup);
    },
  };
  const popupEvidence = {};
  const popupRes = await resolveExternalPortalRedirect({
    context: mockContext,
    page: mockPage,
    sourceSite: 'naukri',
    job,
    expectedTitle: 'Principal QA',
    locator: mockLocator,
    preview: { found: true, staticUrl: null, destination: null, company: 'NovaCorp', location: null },
    timeoutMs: 1000,
    evidence: popupEvidence,
  });
  assert.equal(popupRes.status, 'external_company_portal');
  assert.equal(popupRes.atsSite, 'lever');
  assert.equal(popupRes.popupOpened, true);
  assert.equal(popupRes.targetPage, mockPopup);
  assert.equal(popupClosed, false);

  // 3. Disallowed loopback popup closes popup and fails closed
  let badPopupClosed = false;
  const badPopup = {
    isClosed: () => badPopupClosed,
    url: () => 'http://127.0.0.1:9999/secret',
    waitForLoadState: async () => null,
    waitForURL: async () => null,
    close: async () => { badPopupClosed = true; },
  };
  await assert.rejects(() => resolveExternalPortalRedirect({
    context: mockContext,
    page: mockPage,
    sourceSite: 'naukri',
    job,
    expectedTitle: 'Bad Redirect',
    locator: {
      count: async () => 1,
      evaluate: async () => null,
      click: async () => { for (const fn of [...listeners]) fn(badPopup); },
    },
    preview: { found: true, staticUrl: null, destination: null },
    allowLoopback: false,
    timeoutMs: 1000,
    evidence: {},
  }), /loopback_not_allowed/);
  assert.equal(badPopupClosed, true);

  // 4. Same-tab navigation resolution
  let curUrl = job.url;
  let resolveSameTab = null;
  const sameTabPage = {
    isClosed: () => false,
    url: () => curUrl,
    waitForLoadState: async () => null,
    waitForURL: () => new Promise(r => { resolveSameTab = r; }),
    evaluate: async () => null,
  };
  const sameTabRes = await resolveExternalPortalRedirect({
    context: { on() {}, off() {} },
    page: sameTabPage,
    sourceSite: 'naukri',
    job,
    expectedTitle: 'Generic Role',
    locator: {
      count: async () => 1,
      evaluate: async () => null,
      click: async () => {
        curUrl = 'https://careers.synthcorp.invalid/openings/123';
        resolveSameTab?.();
      },
    },
    preview: { found: true, staticUrl: null, destination: null },
    timeoutMs: 1000,
    evidence: {},
  });
  assert.equal(sameTabRes.status, 'external_company_portal');
  assert.equal(sameTabRes.atsSite, 'company_portal');
  assert.equal(sameTabRes.portalType, 'company_portal');
  assert.equal(sameTabRes.destination.autoSubmitAllowed, false);
  assert.equal(sameTabRes.popupOpened, false);
  assert.equal(sameTabRes.targetPage, sameTabPage);
});

describe('loopback browser external portal handoffs', { concurrency: 2 }, () => {
  let sharedBrowser;
  before(async () => {
    sharedBrowser = await acquireTestBrowser();
  });
  after(async () => {
    if (sharedBrowser) await sharedBrowser.close();
  });

test('Naukri external company portal handoffs work for Greenhouse (static), Lever (popup), Ashby (same-tab bounce), Workday (popup), Tier-2 iCIMS, and generic portal', async t => {
  const env = makeFixtureEnv(t);
  const { attach } = await startLoopbackRouter(t, url => {
    if (url.hostname === 'www.naukri.com' && url.pathname === '/mnjuser/profile') {
      return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p><input id="attachCV" type="file" accept=".pdf" />' };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-gh-static-100000000001') {
      return {
        body: `<h1>Staff SDET - Greenhouse</h1>
          <div class="styles_jd-header-comp-name__MvqAI"><a href="/acme-jobs">Acme Labs</a></div>
          <div class="styles_jhc__location__W_pVs">Bengaluru</div>
          <a id="company-site-button" href="https://boards.greenhouse.io/acme/jobs/501">Apply on company site</a>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-lever-popup-100000000002') {
      return {
        body: `<h1>Principal QA - Lever</h1>
          <div class="company-name">NovaCorp</div>
          <button id="company-site-button">Apply on company site</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              window.open('https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555', '_blank');
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-ashby-sametab-100000000003') {
      return {
        body: `<h1>QA Architect - Ashby</h1>
          <button id="company-site-button">Apply on company website</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              location.href = 'https://www.naukri.com/jd/bounce-ashby';
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/jd/bounce-ashby') {
      return {
        status: 302,
        headers: { location: 'https://jobs.ashbyhq.com/orbitlabs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' },
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-workday-popup-100000000004') {
      return {
        body: `<h1>Lead SDET - Workday</h1>
          <button id="company-site-button">Apply on company site</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              window.open('https://bigco.wd5.myworkdayjobs.com/en-US/Careers/job/Bengaluru/Lead-SDET_R901', '_blank');
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-icims-tier2-100000000005') {
      return {
        body: `<h1>QA Manager - iCIMS</h1>
          <button id="company-site-button">Apply externally</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              window.open('https://careers-mega.icims.com/jobs/4444/job', '_blank');
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-generic-portal-100000000006') {
      return {
        body: `<h1>Automation Lead - Generic</h1>
          <button id="company-site-button">Apply on company site</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              location.href = 'https://careers.synthcorp.invalid/openings/automation-lead';
            });
          </script>`,
      };
    }
    if (url.hostname === 'jobs.lever.co') return { body: '<h1>Principal QA - Lever</h1><form><input name="name" /></form>' };
    if (url.hostname === 'jobs.ashbyhq.com') return { body: '<h1>QA Architect - Ashby</h1><form><input name="name" /></form>' };
    if (url.hostname === 'bigco.wd5.myworkdayjobs.com') return { body: '<h1>Lead SDET - Workday</h1><button>Apply</button>' };
    if (url.hostname === 'careers-mega.icims.com') return { body: '<h1>QA Manager - iCIMS</h1><form></form>' };
    if (url.hostname === 'careers.synthcorp.invalid') return { body: '<h1>Automation Lead - Generic</h1><form></form>' };
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attach(ctx, [
    'www.naukri.com',
    'boards.greenhouse.io',
    'jobs.lever.co',
    'jobs.ashbyhq.com',
    'bigco.wd5.myworkdayjobs.com',
    'careers-mega.icims.com',
    'careers.synthcorp.invalid',
  ]);

  // 1. Static Greenhouse href (passive extraction, no click, no popup)
  const ghHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-gh-static-100000000001',
      expectedTitle: 'Staff SDET - Greenhouse',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(ghHandoff.status, 'external_company_portal');
  assert.equal(ghHandoff.sourceSite, 'naukri');
  assert.equal(ghHandoff.sourceKey, 'naukri:100000000001');
  assert.equal(ghHandoff.targetUrl, 'https://boards.greenhouse.io/acme/jobs/501');
  assert.equal(ghHandoff.atsSite, 'greenhouse');
  assert.equal(ghHandoff.portalType, 'tier1_ats');
  assert.equal(ghHandoff.destination.canonicalKey, 'greenhouse:acme:501');
  assert.equal(ghHandoff.company, 'Acme Labs');
  assert.equal(ghHandoff.location, 'Bengaluru');
  assert.equal(ghHandoff.popupOpened, false);
  assert.equal(ghHandoff.targetPage, null);

  // 2. Popup Lever redirect
  const leverHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-lever-popup-100000000002',
      expectedTitle: 'Principal QA - Lever',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(leverHandoff.status, 'external_company_portal');
  assert.equal(leverHandoff.atsSite, 'lever');
  assert.equal(leverHandoff.portalType, 'tier1_ats');
  assert.equal(leverHandoff.destination.tier, 1);
  assert.equal(leverHandoff.popupOpened, true);
  assert.ok(leverHandoff.targetPage && !leverHandoff.targetPage.isClosed());
  assert.equal(leverHandoff.targetPage.url(), 'https://jobs.lever.co/novacorp/11111111-2222-3333-4444-555555555555');
  await leverHandoff.targetPage.close();

  // 3. Same-tab redirect via Naukri 302 bounce -> Ashby (targetPage stays open for caller!)
  const ashbyHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: true, batchId: env.batchId, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-ashby-sametab-100000000003',
      expectedTitle: 'QA Architect - Ashby',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(ashbyHandoff.status, 'external_company_portal');
  assert.equal(ashbyHandoff.atsSite, 'ashby');
  assert.equal(ashbyHandoff.destination.canonicalKey, 'ashby:orbitlabs:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  assert.equal(ashbyHandoff.popupOpened, false);
  assert.ok(ashbyHandoff.targetPage && !ashbyHandoff.targetPage.isClosed());
  await ashbyHandoff.targetPage.close();

  // 4. Workday Tier-1 popup
  const wdHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-workday-popup-100000000004',
      expectedTitle: 'Lead SDET - Workday',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(wdHandoff.status, 'external_company_portal');
  assert.equal(wdHandoff.atsSite, 'workday');
  assert.equal(wdHandoff.portalType, 'tier1_ats');
  assert.equal(wdHandoff.destination.tier, 1);
  assert.equal(wdHandoff.destination.canonicalKey, 'workday:bigco:Lead-SDET_R901');
  assert.equal(wdHandoff.popupOpened, true);
  await wdHandoff.targetPage.close();

  // 5. Tier-2 iCIMS popup (draft/assisted-only, autoSubmitAllowed === false)
  const icimsHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-icims-tier2-100000000005',
      expectedTitle: 'QA Manager - iCIMS',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(icimsHandoff.status, 'external_company_portal');
  assert.equal(icimsHandoff.atsSite, 'icims');
  assert.equal(icimsHandoff.portalType, 'tier2_ats');
  assert.equal(icimsHandoff.destination.tier, 2);
  assert.equal(icimsHandoff.destination.autoSubmitAllowed, false);
  await icimsHandoff.targetPage.close();

  // 6. Generic company career portal same-tab
  const genericHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-generic-portal-100000000006',
      expectedTitle: 'Automation Lead - Generic',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(genericHandoff.status, 'external_company_portal');
  assert.equal(genericHandoff.atsSite, 'company_portal');
  assert.equal(genericHandoff.portalType, 'company_portal');
  assert.equal(genericHandoff.destination.autoSubmitAllowed, false);
  await genericHandoff.targetPage.close();

  // Verify ZERO Naukri submission attempts were prematurely claimed in pilot-ledger.json!
  const finalLedger = JSON.parse(readFileSync(env.ledgerPath, 'utf8'));
  assert.equal(finalLedger.playwright_attempts, undefined);
});

test('Naukri external redirect honors loopback opt-in, suitability filters, and fails closed on disallowed targets', async t => {
  const { port, attach } = await startLoopbackRouter(t, url => {
    if (url.hostname === 'www.naukri.com' && url.pathname === '/mnjuser/profile') {
      return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p><p>Resume headline</p>' };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-loopback-200000000001') {
      return {
        body: `<h1>Loopback Career Role</h1>
          <button id="company-site-button">Apply on company site</button>
          <script>
            document.getElementById('company-site-button').addEventListener('click', () => {
              location.href = 'http://127.0.0.1:${port}/company-apply';
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.naukri.com' && url.pathname === '/job-listings-excluded-200000000002') {
      return {
        body: `<h1>Blocked Role</h1>
          <div class="styles_jd-header-comp-name__MvqAI"><a href="/blocked">BlockedCorp</a></div>
          <a id="company-site-button" href="https://boards.greenhouse.io/blocked/jobs/999">Apply on company site</a>`,
      };
    }
    if (url.pathname === '/company-apply') {
      return { body: '<h1>Loopback Career Portal</h1><form><input name="name" /></form>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t, {
    job_filters: { excluded_companies: ['BlockedCorp'] },
  });
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attach(ctx, ['www.naukri.com']);

  // Loopback destination refused unless allowLoopbackTargets: true
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-loopback-200000000001',
      expectedTitle: 'Loopback Career Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /loopback_not_allowed/);

  // Accepted when allowLoopbackTargets: true
  const lbHandoff = await runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true, allowLoopbackTargets: true,
      jobUrl: 'https://www.naukri.com/job-listings-loopback-200000000001',
      expectedTitle: 'Loopback Career Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(lbHandoff.status, 'external_company_portal');
  assert.equal(lbHandoff.atsSite, 'company_portal');
  assert.equal(lbHandoff.targetUrl, `http://127.0.0.1:${port}/company-apply`);
  await lbHandoff.targetPage?.close();

  // Excluded company still blocked before external handoff
  await assert.rejects(() => runNaukri({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'naukri', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.naukri.com/job-listings-excluded-200000000002',
      expectedTitle: 'Blocked Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  }), /suitability filter/);
});

test('Hirist, Cutshort, and Instahyre support external company portal handoffs and hardened screening/text handover', async t => {
  const env = makeFixtureEnv(t, { candidate_facts: { experience_years: '8' } });
  let screeningCompleted = false;
  const { attach } = await startLoopbackRouter(t, url => {
    if (url.hostname === 'www.hirist.com' && url.pathname === '/myprofile') {
      return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p>' };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/registration/addPersonalDetails') {
      return {
        body: `<input name="name" value="Asha Test" />
          <input type="file" accept=".pdf" id="cv" />
          <div id="msg" style="display:none">Your resume has been uploaded successfully!</div>
          <script>document.getElementById('cv').addEventListener('change', () => { document.getElementById('msg').style.display = 'block'; });</script>`,
      };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/j/external-role-1689001') {
      return { body: '<h1>Hirist External Role</h1><a href="https://boards.greenhouse.io/hiristco/jobs/888">Apply on company site</a>' };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/j/screening-role-1689002') {
      return {
        body: `<h1>Hirist Screening Role</h1>
          ${screeningCompleted ? '<button>Applied</button>' : '<button id="applyBtn">Apply</button>'}
          <script>
            document.getElementById('applyBtn')?.addEventListener('click', () => {
              location.href = '/job/1689002/screening';
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/job/1689002/screening') {
      return { body: '<h1>Recruiter Screening Questions</h1><form><input name="q1" /></form>' };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/j/screening-role-1689003') {
      return {
        body: `
          <h1>Hirist AutoFill Screening Role</h1>
          <button type="button" id="hirist-apply-btn-2">Apply</button>
          <script>
            document.getElementById('hirist-apply-btn-2').addEventListener('click', () => {
              window.location.href = '/job/1689003/screening';
            });
          </script>`,
      };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/job/1689003/screening') {
      return {
        body: `
          <h1>Recruiter Screening Questions</h1>
          <form onsubmit="event.preventDefault(); window.location.href='/job/applied?jobId=1689003';">
            <label for="exp_years">Years of experience</label>
            <input id="exp_years" name="exp_years" type="text" required />
            <input type="submit" value="Save & Apply" />
          </form>`,
      };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/job/applied') {
      return { body: '<p>Your application has been submitted successfully!</p>' };
    }
    if (url.hostname === 'www.hirist.com' && url.pathname === '/applied-jobs') {
      return { body: '<table><tbody><tr><td>Hirist Screening Role</td><td>Applied/Sent</td><td><a href="/j/screening-role-1689002">View</a></td></tr><tr><td>Hirist AutoFill Screening Role</td><td>Applied/Sent</td><td><a href="/j/screening-role-1689003">View</a></td></tr></tbody></table>' };
    }
    if (url.hostname === 'cutshort.io' && url.pathname === '/profile/candidate-settings/profile') {
      return { body: '<input name="fullName" value="Asha Test" /><p>asha.test@example.invalid</p>' };
    }
    if (url.hostname === 'cutshort.io' && url.pathname === '/job/ext-role-CS999') {
      return { body: '<h1>Cutshort External Role</h1><a href="https://jobs.lever.co/cutco/22222222-3333-4444-5555-666666666666">Apply externally</a>' };
    }
    if (url.hostname === 'cutshort.io' && url.pathname === '/profile/conversations/candidate/thread-1') {
      return {
        body: `<div id="message_response_type_screening"></div>
          <div>
            <form onsubmit="event.preventDefault(); this.querySelector('button').style.display='none';">
              <ol role="list">
                <li role="listitem">
                  <label for="q_portfolio">Share your GitHub handle or testing blog URL</label>
                  <input id="q_portfolio" type="text" />
                </li>
              </ol>
              <button type="submit">Submit</button>
            </form>
          </div>`,
      };
    }
    if (url.hostname === 'www.instahyre.com' && url.pathname === '/candidate/opportunities/') {
      return { body: '<p>Opportunities</p>' };
    }
    if (url.hostname === 'www.instahyre.com' && url.pathname === '/candidate/profile/') {
      return { body: '<p>Asha Test</p><p>asha.test@example.invalid</p>' };
    }
    if (url.hostname === 'www.instahyre.com' && (url.pathname === '/job-778899-ext-role' || url.pathname === '/job-778899-ext-role/')) {
      return { body: '<h1>Instahyre External Role</h1><a href="https://apply.workable.com/instaco/j/ZZZ123/">Apply on company site</a>' };
    }
    return { status: 404, body: 'Not found' };
  });

  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await attach(ctx, ['www.hirist.com', 'cutshort.io', 'www.instahyre.com']);

  // Hirist external redirect
  const hiristExt = await runHirist({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.hirist.com/j/external-role-1689001',
      expectedTitle: 'Hirist External Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(hiristExt.status, 'external_company_portal');
  assert.equal(hiristExt.sourceSite, 'hirist');
  assert.equal(hiristExt.atsSite, 'greenhouse');
  assert.equal(hiristExt.destination.canonicalKey, 'greenhouse:hiristco:888');

  // Hirist /screening handover support (completes when user finishes screening in browser & resumes)
  const hiristScreenRes = await runHirist({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: true, batchId: env.batchId, handoverScreening: true,
      jobUrl: 'https://www.hirist.com/j/screening-role-1689002',
      expectedTitle: 'Hirist Screening Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
    requestHandover: async payload => {
      assert.equal(payload.kind, 'screening_form');
      assert.equal(payload.site, 'hirist');
      screeningCompleted = true;
      const pages = ctx.pages();
      await pages[pages.length - 1].goto('https://www.hirist.com/job/applied?jobId=1689002');
      return { resume: true };
    },
  });
  assert.equal(screeningCompleted, true);
  assert.equal(hiristScreenRes.status, 'submitted');

  // Hirist /screening auto-fill with <input type="submit" value="Save & Apply">
  const hiristAutoFillRes = await runHirist({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist', execute: true, batchId: env.batchId, allowScreeningAutoFill: true,
      jobUrl: 'https://www.hirist.com/j/screening-role-1689003',
      expectedTitle: 'Hirist AutoFill Screening Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(hiristAutoFillRes.status, 'submitted');

  // Cutshort external redirect
  const csExt = await runCutshort({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'cutshort', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://cutshort.io/job/ext-role-CS999',
      expectedTitle: 'Cutshort External Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(csExt.status, 'external_company_portal');
  assert.equal(csExt.sourceSite, 'cutshort');
  assert.equal(csExt.atsSite, 'lever');

  // Cutshort post-apply questionnaire text input handover + saved_form_answers persistence
  const qPage = await ctx.newPage();
  t.after(() => qPage.close());
  await qPage.goto('https://cutshort.io/profile/conversations/candidate/thread-1', { waitUntil: 'domcontentloaded' });
  const csEnv = makeFixtureEnv(t);
  const qReport = await completeCutshortPostApplyQuestionnaire(
    qPage,
    JSON.parse(readFileSync(csEnv.ledgerPath, 'utf8')),
    csEnv.ledgerPath,
    { posting_id: 'CS999', job_url: 'https://cutshort.io/job/ext-role-CS999' },
    {
      command: { handoverPostApply: true },
      requestHandover: async payload => {
        assert.equal(payload.kind, 'form_question');
        assert.equal(payload.controlType, 'text');
        return { answer: 'https://github.com/asha-synthetic', saveAnswer: true };
      },
    },
  );
  assert.equal(qReport.present, true);
  assert.equal(qReport.answers.length, 1);
  assert.equal(qReport.answers[0].answer, 'https://github.com/asha-synthetic');
  const savedLedger = JSON.parse(readFileSync(csEnv.ledgerPath, 'utf8'));
  assert.equal(savedLedger.saved_form_answers.length, 1);

  // Instahyre external redirect
  const ihExt = await runInstahyre({
    context: ctx, ledgerPath: env.ledgerPath, capture: noopCapture, benchmark: new PilotBenchmark(),
    command: {
      site: 'instahyre', execute: false, allowExternalRedirect: true,
      jobUrl: 'https://www.instahyre.com/job-778899-ext-role/',
      expectedTitle: 'Instahyre External Role',
      resumePath: env.resumePath, resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(ihExt.status, 'external_company_portal');
  assert.equal(ihExt.sourceSite, 'instahyre');
  assert.equal(ihExt.atsSite, 'workable');
  assert.equal(ihExt.portalType, 'tier2_ats');
  assert.equal(ihExt.destination.autoSubmitAllowed, false);
});

test('Hirist allowScreeningAutoFill completes /screening deterministically and fails closed on unknown questions', async t => {
  let submittedPayload = null;
  const router = await startLoopbackRouter(t, url => {
    if (url.pathname === '/myprofile') {
      return { body: '<html><body><h1>Asha Test</h1><p>asha.test@example.invalid</p><p>SDET</p></body></html>' };
    }
    if (url.pathname === '/registration/addPersonalDetails') {
      return {
        body: `<html><body>
          <input name="name" value="Asha Test" />
          <input type="file" accept=".pdf" onchange="document.getElementById('msg').style.display='block'" />
          <p id="msg" style="display:none">Your resume has been uploaded successfully!</p>
        </body></html>`,
      };
    }
    if (url.pathname === '/j/sdet-role-1687910') {
      return {
        body: `<html><body>
          <h1>Senior SDET</h1>
          <button type="button" onclick="location.href='/job/1687910/screening'">Apply</button>
        </body></html>`,
      };
    }
    if (url.pathname === '/job/1687910/screening') {
      return {
        body: `<html><body>
          <h1>Screening Questions</h1>
          <form onsubmit="event.preventDefault(); window.__submitted = {
            cctc: document.getElementById('cctc').value,
            notice: document.getElementById('notice').value,
            reloc: document.querySelector('input[name=reloc]:checked')?.value || ''
          }; location.href='/job/applied?jobId=1687910&cctc=' + encodeURIComponent(window.__submitted.cctc);">
            <label for="cctc">Current CTC (LPA)</label>
            <input id="cctc" name="cctc" type="text" required />
            <label for="notice">Notice Period (in days)</label>
            <input id="notice" name="notice" type="number" required />
            <fieldset>
              <legend>Are you willing to relocate?</legend>
              <label><input type="radio" name="reloc" value="Yes" /> Yes</label>
              <label><input type="radio" name="reloc" value="No" /> No</label>
            </fieldset>
            <button type="submit">Submit</button>
          </form>
        </body></html>`,
      };
    }
    if (url.pathname === '/job/applied') {
      submittedPayload = url.searchParams.get('cctc');
      return { body: '<html><body><p>Your application has been submitted successfully!</p></body></html>' };
    }
    if (url.pathname === '/applied-jobs') {
      return { body: '<html><body><div data-job-id="1687910">Senior SDET</div></body></html>' };
    }
    if (url.pathname === '/j/sdet-unknown-1688459') {
      return {
        body: `<html><body>
          <h1>Lead SDET</h1>
          <button type="button" onclick="location.href='/job/1688459/screening'">Apply</button>
        </body></html>`,
      };
    }
    if (url.pathname === '/job/1688459/screening') {
      return {
        body: `<html><body>
          <h1>Screening Questions</h1>
          <form onsubmit="event.preventDefault(); location.href='/job/applied?jobId=1688459';">
            <label for="secret">Favorite obscure compiler flag?</label>
            <input id="secret" name="secret" type="text" required />
            <button type="submit">Submit</button>
          </form>
        </body></html>`,
      };
    }
    return { status: 404, body: 'Not found' };
  });

  const env = makeFixtureEnv(t, {
    sites: { hirist: { authorized: true } },
    playwright_batch: {
      id: 'batch-ext-1',
      authorized: true,
      limits: { naukri: 2, hirist: 2, cutshort: 2, instahyre: 2 },
      deferred: [],
    },
    candidate_facts: {
      current_ctc_lpa: '24',
      expected_ctc_lpa: '32',
      notice_days: 30,
      notice_period_label: '30 days',
      willing_to_relocate: 'Yes',
    },
  });
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  await router.attach(ctx, ['www.hirist.tech']);

  const okRes = await runHirist({
    context: ctx,
    ledgerPath: env.ledgerPath,
    capture: noopCapture,
    benchmark: new PilotBenchmark(),
    command: {
      site: 'hirist',
      batchId: env.batchId,
      execute: true,
      allowLoopbackFixture: true,
      allowScreeningAutoFill: true,
      deferHistoryReconciliation: true,
      jobUrl: 'https://www.hirist.tech/j/sdet-role-1687910',
      expectedTitle: 'Senior SDET',
      resumePath: env.resumePath,
      resumeSha256: env.resumeSha256,
    },
  });
  assert.equal(okRes.status, 'submitted');
  assert.equal(submittedPayload, '24');
  const okEvidence = JSON.parse(readFileSync(okRes.evidencePath, 'utf8'));
  assert.equal(okEvidence.screening_detected, true);
  assert.equal(okEvidence.screening_filled_count, 3);

  await assert.rejects(
    () => runHirist({
      context: ctx,
      ledgerPath: env.ledgerPath,
      capture: noopCapture,
      benchmark: new PilotBenchmark(),
      command: {
        site: 'hirist',
        batchId: env.batchId,
        execute: true,
        allowLoopbackFixture: true,
        allowScreeningAutoFill: true,
        jobUrl: 'https://www.hirist.tech/j/sdet-unknown-1688459',
        expectedTitle: 'Lead SDET',
        resumePath: env.resumePath,
        resumeSha256: env.resumeSha256,
      },
    }),
    /unknown_screening_question:Favorite obscure compiler flag\?/,
  );
});
});
