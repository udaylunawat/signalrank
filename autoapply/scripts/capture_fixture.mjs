#!/usr/bin/env node
import { chromium } from '../autoapply/browser_runtime.mjs';
import { captureSanitizedLoopbackFixture } from '../autoapply/self_heal.mjs';

const url = process.argv[2];
const outDir = process.argv[3] || 'fixtures/drift';
if (!url) {
  console.error('Usage: node scripts/capture_fixture.mjs <url> [outDir]');
  process.exit(1);
}

const parsed = new URL(url);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
  console.error('Refusing non-loopback URL for automated fixture capture');
  process.exit(1);
}

const browser = await chromium.launch({ headless: true, chromiumSandbox: true });
try {
  const page = await browser.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
  const result = await captureSanitizedLoopbackFixture(page, { outDir, host: parsed.hostname });
  console.log(JSON.stringify(result));
} finally {
  await browser.close();
}
