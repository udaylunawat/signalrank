import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { acquireHeadlessBrowser } from '../../../../autoapply/browser_runtime.mjs';
import { browserOptions } from '../../../../autoapply/browser_config.mjs';
import { openApprovedCdpBridge } from '../../../../autoapply/cdp_bridge.mjs';
import { DEFAULT_ALLOWED_HOSTS, ATS_ALLOWED_HOSTS, DEFAULT_CDP_URL } from '../../../../autoapply/pilot_runtime.mjs';
import { sanitizeHtmlForFixture, scrubText } from './sanitizer.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export async function extractCompactAriaSnapshot(page, { sensitiveStrings = [] } = {}) {
  let raw = '';
  try {
    if (typeof page.locator('body').ariaSnapshot === 'function') {
      raw = await page.locator('body').ariaSnapshot({ timeout: 5000 });
    }
  } catch {
    raw = '';
  }
  if (!raw) {
    raw = await page.evaluate(() => {
      const lines = [];
      const nodes = document.querySelectorAll('h1,h2,button,[role="button"],a[href],input,select,textarea,[role="radiogroup"],[role="listbox"]');
      for (const el of nodes) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || tag;
        const label = (el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || '').replace(/\s+/g, ' ').trim().slice(0, 120);
        lines.push(`- ${role}: "${label}"`);
      }
      return lines.join('\n');
    });
  }
  return scrubText(raw, { sensitiveStrings });
}

export async function extractInteractiveControls(page, { sensitiveStrings = [] } = {}) {
  const rawControls = await page.evaluate(() => {
    const norm = s => String(s ?? '').replace(/\s+/g, ' ').trim();
    const els = document.querySelectorAll('button, [role="button"], a[href], input, select, textarea');
    const out = [];
    for (const el of els) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      if (!visible) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || (tag === 'button' ? 'button' : tag === 'a' ? 'link' : tag);
      const text = norm(el.innerText || el.value || '');
      const ariaLabel = norm(el.getAttribute('aria-label') || '');
      out.push({
        tag,
        type: el.getAttribute('type') || null,
        role,
        id: el.id || null,
        testid: el.getAttribute('data-testid') || null,
        aria_controls: el.getAttribute('aria-controls') || null,
        accessible_name: ariaLabel || text,
        text,
        classes: norm(el.className || '').split(' ').filter(Boolean).slice(0, 6),
      });
    }
    return out;
  });

  return rawControls.map(ctrl => ({
    ...ctrl,
    accessible_name: scrubText(ctrl.accessible_name, { sensitiveStrings }),
    text: scrubText(ctrl.text, { sensitiveStrings }),
  }));
}

export async function captureSanitizedFixtureFromPage(page, {
  outDir,
  site,
  controlName = 'apply_button',
  expectedRole = 'button',
  expectedControlText = null,
  failureNote = null,
  sensitiveStrings = [],
} = {}) {
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });

  const pageUrl = new URL(page.url());
  const [rawHtml, ariaSnapshot, controls] = await Promise.all([
    page.content(),
    extractCompactAriaSnapshot(page, { sensitiveStrings }),
    extractInteractiveControls(page, { sensitiveStrings }),
  ]);
  const sanitizedHtml = sanitizeHtmlForFixture(rawHtml, { sensitiveStrings });

  const fixtureId = basename(absOut);
  const manifest = {
    id: fixtureId,
    synthetic: true,
    site,
    host: LOOPBACK_HOSTS.has(pageUrl.hostname) ? `www.${site}.com` : pageUrl.hostname,
    path: pageUrl.pathname || '/',
    control_name: controlName,
    expected_role: expectedRole,
    expected_control_text: expectedControlText ? scrubText(expectedControlText, { sensitiveStrings }) : null,
    failure_note: failureNote ? scrubText(failureNote, { sensitiveStrings }) : null,
    captured_at: new Date().toISOString(),
  };

  writeFileSync(join(absOut, 'page.html'), sanitizedHtml, 'utf8');
  writeFileSync(join(absOut, 'aria_snapshot.yaml'), `${ariaSnapshot}\n`, 'utf8');
  writeFileSync(join(absOut, 'controls.json'), `${JSON.stringify(controls, null, 2)}\n`, 'utf8');
  writeFileSync(join(absOut, 'fixture.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    status: 'captured',
    out_dir: absOut,
    manifest,
    controls_count: controls.length,
    aria_bytes: Buffer.byteLength(ariaSnapshot, 'utf8'),
  };
}

export async function captureUrlToSanitizedFixture({
  url,
  site,
  controlName = 'apply_button',
  outDir,
  attachExisting = false,
  cdpUrl = DEFAULT_CDP_URL,
  sensitiveStrings = [],
} = {}) {
  const parsed = new URL(url);
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isLoopback && !attachExisting) {
    throw new Error('Non-loopback snapshot requires --attach-existing on a user-approved Chrome session.');
  }

  if (attachExisting) {
    let effectiveCdpUrl = cdpUrl;
    try {
      const { probePersistentCdpRelay, ensurePersistentCdpRelay } = await import('../../../../autoapply/cdp_relay.mjs');
      const running = await probePersistentCdpRelay(9228).catch(() => null);
      if (running?.wsEndpoint) {
        effectiveCdpUrl = running.wsEndpoint;
      } else {
        const relay = await ensurePersistentCdpRelay({ upstreamUrl: cdpUrl, relayPort: 9228 }).catch(() => null);
        if (relay?.wsEndpoint) effectiveCdpUrl = relay.wsEndpoint;
      }
    } catch {}
    const bridge = await openApprovedCdpBridge({
      cdpUrl: effectiveCdpUrl,
      allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...ATS_ALLOWED_HOSTS, '127.0.0.1', 'localhost'],
    });
    try {
      const pages = bridge.context.pages();
      const targetPage = pages.find(p => p.url().startsWith(parsed.origin + parsed.pathname)) || pages[pages.length - 1];
      if (!targetPage) throw new Error('No approved tab open to snapshot.');
      return await captureSanitizedFixtureFromPage(targetPage, {
        outDir,
        site,
        controlName,
        sensitiveStrings,
      });
    } finally {
      await bridge.close().catch(() => {});
    }
  }

  const browser = await acquireHeadlessBrowser(browserOptions({ headless: true }));
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
    return await captureSanitizedFixtureFromPage(page, {
      outDir,
      site,
      controlName,
      sensitiveStrings,
    });
  } finally {
    await browser.close();
  }
}
