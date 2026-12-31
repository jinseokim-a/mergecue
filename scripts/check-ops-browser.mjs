import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { startDashboard } from '../src/ops/dashboard.mjs';
import { serviceStore } from '../src/ops/commands.mjs';
import { observe, recordDeployment } from '../src/ops/model.mjs';

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const replay = new URL('../docs/incidents.html', import.meta.url).href;
const original = new URL('../docs/index.html', import.meta.url).href;

async function demo(width, colorScheme) {
  const mobile = width < 700;
  const page = await browser.newPage({
    viewport: { width, height: mobile ? 844 : 900 }, colorScheme, hasTouch: mobile, isMobile: mobile,
    offline: true, acceptDownloads: true, reducedMotion: mobile ? 'reduce' : 'no-preference',
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (r.url().startsWith('http')) errors.push('Unexpected connection'); });
  await page.goto(original);
  assert.equal(await page.locator('#show-incidents').getAttribute('href'), 'https://jinseokim-a.github.io/mergecue/incidents.html');
  await page.goto(replay);
  const title = page.locator('#headline');
  const next = page.locator('#next');
  assert.equal(await title.textContent(), 'Incident open');
  assert.equal(await page.locator('#chart rect.error').count(), 3);
  assert.match(await page.locator('#evidence').innerText(), /v1\.4\.1/);
  assert.match(await page.locator('#evidence').innerText(), /10 s/);
  const box = await next.boundingBox();
  assert.ok(box && box.y + box.height <= page.viewportSize().height);
  const positions = () => page.evaluate(() =>
    ['#next', '#chapters', '.signal', '.candidate'].flatMap(selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [x + scrollX, y + scrollY, width, height];
    }));
  const initial = await positions();
  await next.focus();
  await page.keyboard.press('Enter');
  assert.equal(await title.textContent(), 'Patch verified');
  assert.equal(await page.locator('#chart').isVisible(), false);
  assert.equal(await page.locator('#patch-preview').isVisible(), true);
  assert.match(await page.locator('#patch-preview').innerText(), /formatCents as format/);
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#save').click()]);
  const state = JSON.parse(readFileSync(await file.path()));
  assert.equal(state.status, 'incident');
  assert.equal(state.repairs[0].status, 'verified');
  assert.equal(state.incidents[0].resolvedAt, null);
  await next.click();
  assert.equal(await title.textContent(), 'Service recovered');
  assert.equal(await page.locator('#releases .ops-row').count(), 3);
  assert.match(await page.locator('#incident-detail').innerText(), /Resolved/);
  await next.click();
  assert.equal(await title.textContent(), 'Service healthy');
  assert.match(await page.locator('#evidence').innerText(), /Last release/);
  assert.doesNotMatch(await page.locator('#releases').innerText(), /Candidate/);
  assert.equal(await page.locator('#chart').isVisible(), true);
  assert.equal(await page.locator('#patch-preview').isVisible(), false);
  for (let i = 0; i < 4; i++) {
    const stage = page.locator('#chapters button').nth(i);
    await stage.click();
    assert.equal(await stage.getAttribute('aria-pressed'), 'true');
    const current = await positions();
    assert.ok(current.every((value, j) => Math.abs(value - initial[j]) < 1),
      'replay controls and panels must retain their bounds');
    assert.equal(await page.locator('#chapters button[aria-pressed=true]').count(), 1);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  }
  await page.locator('summary').click();
  assert.equal(await page.locator('#samples .ops-row').count(), 11);
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`Incident replay passed at ${width}px, ${colorScheme}.`);
}

async function live() {
  const directory = mkdtempSync(join(tmpdir(), 'mergecue-live-ui-'));
  const scope = { service: 'invoices', environment: 'local' };
  const store = serviceStore({ directory, scope });
  const session = await startDashboard(store, 0);
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const release = { ...scope, id: 'release-1', source: 'manual', sha: 'a'.repeat(40), at: 1000, version: 'example' };
  const probe = (at, ok) => ({ at, ok, version: 'example', status: ok ? 200 : 500, latencyMs: 14, error: ok ? null : 'http' });
  const update = (at, ok) => store.update(s => observe(s, probe(at, ok), { failures: 1, recoveries: 1 }).state);
  try {
    await page.goto(session.url);
    assert.equal(await page.locator('#headline').textContent(), 'Waiting for checks');
    await store.update(s => recordDeployment(s, release));
    await update(1100, false);
    await page.getByRole('heading', { name: 'Incident open' }).waitFor();
    assert.match(await page.locator('#evidence').innerText(), /Version match/);
    await update(1200, true);
    await page.getByRole('heading', { name: 'Service recovered' }).waitFor();
    await update(1300, false);
    await page.getByRole('heading', { name: 'Incident open' }).waitFor();
    const picker = page.locator('#incident-choice');
    assert.equal(await picker.locator('option').count(), 2);
    await picker.selectOption('incident-1100');
    assert.match(await page.locator('#incident-detail').innerText(), /Resolved/);
    await session.close();
    await page.getByText('Disconnected', { exact: false }).waitFor();
    console.log('Live loopback report passed opening, recovery, history selection and disconnect.');
  } finally {
    await page.close();
    await session.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  for (const width of [390, 720, 1440]) for (const scheme of ['light', 'dark']) await demo(width, scheme);
  await live();
} finally {
  await browser.close();
}
