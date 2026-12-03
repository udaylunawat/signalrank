import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { openSession, authenticated } from '../autoapply/session_browser.mjs';
import { readNaukriState } from '../autoapply/auth_state_metadata.mjs';
import { createObservationPolicy } from '../autoapply/naukri_recon.mjs';
import { extractForm } from '../vendor/career_ops/web/src/lib/apply/extract.ts';
import { safeFields, cleanEndpoint } from '../autoapply/portal_observer.mjs';
import { inspectSplitRadioGroups } from '../autoapply/radio_group_inspection.mjs';
import { normalizeFormStructure } from '../autoapply/field_structure.mjs';

const option = name => {
  const index = process.argv.indexOf(name);
  if (index < 0) return null;
  if (!process.argv[index + 1] || process.argv[index + 1].startsWith('--')) throw Error('Missing option value');
  return process.argv[index + 1];
};
const statePath = option('--state');
if (!statePath) throw Error('An explicit existing Naukri state file is required');
if (process.argv.includes('--headless')) throw Error('Headless probing is not qualified; use the headed probe');
const root = resolve(option('--output-root') || 'private/career-ops-lab');
mkdirSync(root, { recursive: true, mode: 0o700 });
const directory = mkdtempSync(join(root, 'state-replay-'));
const result = { observed_at: new Date().toISOString(), platform: process.platform,
  headless: false, mode: 'isolated_exported_state_replay', model_requests: 0,
  profile_saves: 0, uploads: 0, application_actions: 0, state_exported: false,
  authentication_values_logged: false, directory };
let session, stage = 'validate_state';
try {
  const local = readNaukriState(statePath);
  result.state_metadata = local.metadata;
  stage = 'launch_browser';
  session = await openSession({ storageState: local.state, headless: false, serviceWorkers: 'block' });
  result.browser = session.version;
  const policy = createObservationPolicy();
  const blocked = [];
  await session.context.route('**/*', route => {
    const request = route.request();
    const decision = policy({ url: request.url(), method: request.method(), navigation: request.isNavigationRequest() });
    if (!decision.allow && blocked.length < 50) blocked.push({ endpoint: cleanEndpoint(request.url()),
      method: request.method(), reason: decision.reason });
    return decision.allow ? route.continue() : route.abort();
  });
  await session.context.routeWebSocket('**/*', socket => socket.close());
  const page = await session.context.newPage();
  stage = 'navigate_homepage';
  const homepage = await page.goto('https://www.naukri.com/mnjuser/homepage', { waitUntil: 'domcontentloaded', timeout: 45000 });
  result.homepage_status = homepage?.status();
  if (!homepage?.ok()) {
    result.status = 'access_blocked'; result.reason = 'document_http_' + homepage?.status();
  } else {
    stage = 'verify_authentication';
    await page.getByRole('button', { name: 'Open profile menu', exact: true }).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
    result.authenticated = await authenticated(page);
    result.status = result.authenticated ? 'authenticated_state_replay' : 'login_required';
    if (result.authenticated && process.argv.includes('--inspect-basic-details')) {
      stage = 'navigate_profile';
      const profile = await page.goto('https://www.naukri.com/mnjuser/profile', { waitUntil: 'domcontentloaded', timeout: 45000 });
      result.profile_status = profile?.status();
      if (!profile?.ok()) throw Error('Profile document refused');
      stage = 'wait_profile_editor';
      await page.getByRole('button', { name: 'Edit basic details', exact: true }).waitFor({ state: 'visible', timeout: 20000 });
      stage = 'inspect_editor';
      await page.getByRole('button', { name: 'Edit basic details', exact: true }).click();
      const workStatus = page.getByRole('radiogroup', { name: 'Work status', exact: true });
      await workStatus.waitFor({ state: 'visible', timeout: 10000 });
      const editor = page.locator('form').filter({ has: workStatus });
      if (await editor.count() !== 1) throw Error('Editor form is ambiguous');
      await editor.scrollIntoViewIfNeeded();
      const form = await extractForm(page);
      result.fields = safeFields(form);
      result.split_radio_groups = await inspectSplitRadioGroups(page, form.fields);
      const normalized = await normalizeFormStructure(page, form);
      result.structured_fields = normalized.fields.map(({ value, ...field }) => field);
      result.status = 'editor_observed';
      result.opened_control = 'Edit basic details';
      await editor.screenshot({ path: join(directory, 'editor.png'), animations: 'disabled' });
      writeFileSync(join(directory, 'structure.json'), JSON.stringify({ fields: result.fields,
        split_radio_groups: result.split_radio_groups, structured_fields: result.structured_fields }, null, 2) + '\n', { mode: 0o600 });
    }
  }
  result.blocked_requests = blocked;
  result.final_url = cleanEndpoint(page.url());
} catch (error) {
  result.status = 'blocked'; result.reason = error.name; result.stage = stage;
} finally {
  if (session) await session.close();
}
writeFileSync(join(directory, 'report.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ status: result.status, stage: result.stage || stage,
  homepage_status: result.homepage_status, authenticated: result.authenticated,
  profile_status: result.profile_status, reason: result.reason, directory,
  model_requests: result.model_requests, profile_saves: 0, uploads: 0, application_actions: 0 }));
if (!['authenticated_state_replay', 'editor_observed'].includes(result.status)) process.exitCode = 2;
