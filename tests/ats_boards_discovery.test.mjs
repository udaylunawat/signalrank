import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DEFAULT_INDIA_REMOTE_ATS_BOARDS,
  discoverAtsBoardJobs,
  fetchAshbyBoardJobs,
  fetchGreenhouseBoardJobs,
  fetchLeverBoardJobs,
} from '../autoapply/pilot_adapters/ats_boards.mjs';
import { discoverPortalJobs } from '../autoapply/autonomous_pilot.mjs';
import { canonicalJob } from '../autoapply/pilot_guard.mjs';

function jsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return data; },
  };
}

test('DEFAULT_INDIA_REMOTE_ATS_BOARDS includes greenhouse, lever, and ashby boards', () => {
  assert.ok(Array.isArray(DEFAULT_INDIA_REMOTE_ATS_BOARDS.greenhouse) && DEFAULT_INDIA_REMOTE_ATS_BOARDS.greenhouse.length > 0);
  assert.ok(Array.isArray(DEFAULT_INDIA_REMOTE_ATS_BOARDS.lever) && DEFAULT_INDIA_REMOTE_ATS_BOARDS.lever.length > 0);
  assert.ok(Array.isArray(DEFAULT_INDIA_REMOTE_ATS_BOARDS.ashby) && DEFAULT_INDIA_REMOTE_ATS_BOARDS.ashby.length > 0);
});

test('fetchGreenhouseBoardJobs, fetchLeverBoardJobs, fetchAshbyBoardJobs normalize jobs and canonical keys', async () => {
  const nowIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  const fetcher = async (url) => {
    if (url.includes('boards-api.greenhouse.io/v1/boards/acme/jobs')) {
      return jsonResponse({
        jobs: [{
          id: 101,
          title: 'Senior ML Engineer',
          absolute_url: 'https://boards.greenhouse.io/acme/jobs/101?gh_src=test',
          location: { name: 'Bengaluru, India' },
          updated_at: nowIso,
          content: '<p>Build LLM inference pipelines in Python.</p>',
        }],
      });
    }
    if (url.includes('api.lever.co/v0/postings/beta')) {
      return jsonResponse([{
        id: '11111111-2222-3333-4444-555555555555',
        text: 'Staff AI Engineer',
        hostedUrl: 'https://jobs.lever.co/beta/11111111-2222-3333-4444-555555555555',
        categories: { location: 'Remote - India' },
        createdAt: Date.now() - 2 * 86400 * 1000,
        descriptionPlain: 'Work on distributed inference.',
      }]);
    }
    if (url.includes('api.ashbyhq.com/posting-api/job-board/gamma')) {
      return jsonResponse({
        jobs: [{
          id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          title: 'AI Platform Engineer',
          jobUrl: 'https://jobs.ashbyhq.com/gamma/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          location: 'Remote',
          publishedAt: new Date(Date.now() - 5 * 86400 * 1000).toISOString(),
          descriptionPlain: 'Scale inference clusters.',
        }],
      });
    }
    return jsonResponse({}, 404);
  };

  const gh = await fetchGreenhouseBoardJobs('acme', { fetcher });
  assert.equal(gh.length, 1);
  assert.equal(gh[0].site, 'greenhouse');
  assert.equal(gh[0].source, 'ats_boards:greenhouse');
  assert.equal(gh[0].key, canonicalJob('greenhouse', 'https://boards.greenhouse.io/acme/jobs/101').key);
  assert.equal(gh[0].freshness_window, '24h');

  const lv = await fetchLeverBoardJobs('beta', { fetcher });
  assert.equal(lv.length, 1);
  assert.equal(lv[0].site, 'lever');
  assert.equal(lv[0].source, 'ats_boards:lever');
  assert.equal(lv[0].key, canonicalJob('lever', 'https://jobs.lever.co/beta/11111111-2222-3333-4444-555555555555').key);
  assert.equal(lv[0].freshness_window, '3d');

  const ash = await fetchAshbyBoardJobs('gamma', { fetcher });
  assert.equal(ash.length, 1);
  assert.equal(ash[0].site, 'ashby');
  assert.equal(ash[0].source, 'ats_boards:ashby');
  assert.equal(ash[0].key, canonicalJob('ashby', 'https://jobs.ashbyhq.com/gamma/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee').key);
  assert.equal(ash[0].freshness_window, '7d');
});

test('discoverAtsBoardJobs applies freshness grouping, matchesJobFilters, ledger blocked-key skipping, and 404 isolation', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ats-boards-test-'));
  try {
    const ledgerPath = join(tmpDir, 'pilot-ledger.json');
    const blockedKey = canonicalJob('greenhouse', 'https://boards.greenhouse.io/acme/jobs/100').key;
    writeFileSync(ledgerPath, JSON.stringify({
      candidate: 'Alex Example',
      attempts: [{ key: blockedKey, site: 'greenhouse', status: 'submitted', job_url: 'https://boards.greenhouse.io/acme/jobs/100' }],
      latest_by_site: {
        greenhouse: { job_url: 'https://boards.greenhouse.io/acme/jobs/100', status: 'submitted' },
      },
      job_filters: {
        excluded_companies: ['BlockedCorp'],
        excluded_required_skills: ['cobol'],
        exclude_f2f_interviews: true,
        allowed_f2f_cities: ['bengaluru'],
      },
    }));

    const fetcher = async (url) => {
      if (url.includes('boards-api.greenhouse.io/v1/boards/acme/jobs')) {
        return jsonResponse({
          jobs: [
            {
              id: 100,
              title: 'Already Applied Role',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/100',
              location: { name: 'Remote' },
              updated_at: new Date().toISOString(),
            },
            {
              id: 101,
              title: 'Legacy Engineer',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/101',
              location: { name: 'Remote' },
              updated_at: new Date().toISOString(),
              content: 'Requires COBOL experience.',
            },
            {
              id: 102,
              title: 'Onsite F2F Role',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/102',
              location: { name: 'Mumbai' },
              updated_at: new Date().toISOString(),
              content: 'In-person F2F interview in Mumbai.',
            },
            {
              id: 103,
              title: 'Fresh 24h ML Engineer',
              absolute_url: 'https://boards.greenhouse.io/acme/jobs/103',
              location: { name: 'Bengaluru' },
              updated_at: new Date(Date.now() - 3600 * 1000).toISOString(),
              content: 'Python and PyTorch.',
            },
          ],
        });
      }
      if (url.includes('boards-api.greenhouse.io/v1/boards/blockedcorp/jobs')) {
        return jsonResponse({
          jobs: [{
            id: 201,
            title: 'Excluded Company Role',
            absolute_url: 'https://boards.greenhouse.io/blockedcorp/jobs/201',
            location: { name: 'Remote' },
            updated_at: new Date().toISOString(),
          }],
        });
      }
      if (url.includes('api.lever.co/v0/postings/missing-board')) {
        return jsonResponse({ error: 'not found' }, 404);
      }
      if (url.includes('api.ashbyhq.com/posting-api/job-board/delta')) {
        return jsonResponse({
          jobs: [{
            id: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
            title: '7d AI Engineer',
            jobUrl: 'https://jobs.ashbyhq.com/delta/bbbbbbbb-cccc-dddd-eeee-ffffffffffff',
            location: 'Remote',
            publishedAt: new Date(Date.now() - 6 * 86400 * 1000).toISOString(),
          }],
        });
      }
      return jsonResponse({}, 404);
    };

    const report = await discoverAtsBoardJobs({
      boards: {
        greenhouse: ['acme', 'blockedcorp'],
        lever: ['missing-board'],
        ashby: ['delta'],
      },
      ledgerPath,
      fetcher,
      limit: 10,
    });

    assert.equal(report.site, 'ats_boards');
    assert.equal(report.boards_queried, 4);
    assert.equal(report.skipped_seen, 1);
    assert.equal(report.jobs.length, 2);
    assert.equal(report.jobs[0].title, 'Fresh 24h ML Engineer');
    assert.equal(report.jobs[1].title, '7d AI Engineer');
    const missingDiag = report.board_diagnostics.find(d => d.slug === 'missing-board');
    assert.equal(missingDiag.status, 'error');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('discoverPortalJobs delegates site=ats_boards without browser context', async () => {
  const fetcher = async (url) => {
    if (url.includes('boards-api.greenhouse.io/v1/boards/acme/jobs')) {
      return jsonResponse({
        jobs: [{
          id: 555,
          title: 'Applied AI Engineer',
          absolute_url: 'https://boards.greenhouse.io/acme/jobs/555',
          location: { name: 'Remote' },
          updated_at: new Date().toISOString(),
        }],
      });
    }
    return jsonResponse({}, 404);
  };

  const report = await discoverPortalJobs({
    site: 'ats_boards',
    boards: { greenhouse: ['acme'], lever: [], ashby: [] },
    fetcher,
    limit: 5,
  });

  assert.equal(report.site, 'ats_boards');
  assert.equal(report.jobs.length, 1);
  assert.equal(report.jobs[0].title, 'Applied AI Engineer');
});
