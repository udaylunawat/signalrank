import { readFileSync, statSync } from 'node:fs';

const naukriDomain = value => typeof value === 'string' &&
  /(^|\.)naukri\.com$/.test(value.replace(/^\./, '').toLowerCase());

export function readNaukriState(path) {
  const info = statSync(path);
  if (!info.isFile() || info.size > 5_000_000) throw Error('Invalid authentication state file');
  if (process.platform !== 'win32' && (info.mode & 0o077)) {
    throw Error('Authentication state must not be group or world accessible');
  }
  let state;
  try { state = JSON.parse(readFileSync(path, 'utf8')); }
  catch { throw Error('Authentication state could not be parsed'); }
  if (!state || !Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    throw Error('Invalid authentication state structure');
  }
  if (!state.cookies.length || state.cookies.some(cookie => !naukriDomain(cookie.domain))) {
    throw Error('Authentication cookies must be Naukri scoped');
  }
  for (const origin of state.origins) {
    let parsed;
    try { parsed = new URL(origin.origin); }
    catch { throw Error('Authentication origin is invalid'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password ||
        parsed.origin !== origin.origin || !naukriDomain(parsed.hostname)) {
      throw Error('Authentication origins must be HTTPS Naukri origins');
    }
  }
  return { state, metadata: {
    cookies: state.cookies.length,
    origins: state.origins.length,
    indexed_db_origins: state.origins.filter(origin => Array.isArray(origin.indexedDB) && origin.indexedDB.length).length,
    values_logged: false,
  } };
}
