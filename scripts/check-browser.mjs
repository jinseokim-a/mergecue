// Run the distributed report in a clean, offline installation of Chrome.
// No browser binaries or browser dependencies are bundled with the CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { run } from '../src/cli.mjs';
import { createDemo } from '../src/demo.mjs';
import { renderHtml } from '../src/html.mjs';
import { chromium } from 'playwright-core';

const url = new URL('../docs/index.html', import.meta.url).href;
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const browser = await chromium.launch({ channel: 'chrome', headless: true });

async function verify(width, colorScheme) {
  const mobile = width === 390;
  const page = await browser.newPage({
    viewport: { width, height: mobile ? 844 : 900 }, hasTouch: mobile, isMobile: mobile,
    colorScheme, offline: true, acceptDownloads: true, reducedMotion: mobile ? 'reduce' : 'no-preference',
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('request', request => {
    if (/^https?:/.test(request.url())) errors.push('Unexpected network request');
  });
  // Keep the host clipboard untouched, including in developer runs.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { window.copiedCommand = text; },
    } });
  });

  const state = () => page.locator('#stage').getAttribute('data-state');
  const choices = page.locator('.choice input');
  const combos = page.locator('.combo');
  const options = page.locator('.alternative');
  const restore = page.getByRole('button', { name: 'Show full queue' });
  const fix = page.locator('#toggle-fix');
  await page.goto(url, { waitUntil: 'load' });
  assert.equal(await state(), 'broken');
  assert.equal(await page.getByRole('img', { name: /money\.mjs.*date\.mjs.*ambiguous/ }).count(), 1);
  assert.equal(await choices.count(), 3);
  assert.equal(await options.count(), 3);
  assert.equal(await combos.count(), 8);
  const rect = await fix.boundingBox();
  assert.ok(rect && rect.y + rect.height <= page.viewportSize().height, 'fix should be visible without scrolling');
  for (let index = 0; index < 3; index++) {
    const option = options.nth(index);
    await option.click();
    assert.equal(await option.getAttribute('aria-pressed'), 'true');
    assert.equal(await state(), 'clear');
    assert.equal(await page.locator('.choice input:checked').count(), 2);
    assert.equal(await choices.nth(2 - index).isChecked(), false);
    assert.equal(await page.locator('.combo[aria-pressed=true]').count(), 1);
    await restore.click();
    assert.equal(await state(), 'broken');
    assert.equal(await page.locator('.alternative[aria-pressed=true]').count(), 0);
  }
  for (const repaired of [false, true]) {
    if (repaired) await fix.click();
    for (let index = 0; index < 8; index++) {
      await combos.nth(index).click();
      assert.equal(await state(), !repaired && index === 7 ? 'broken' : 'clear');
      assert.equal(await page.locator('.choice input:checked').count(), [0, 1, 1, 1, 2, 2, 2, 3][index]);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    }
  }
  assert.equal(await options.count(), 0);
  assert.equal(await page.locator('#tally').innerText(), '8 clear');
  await fix.focus();
  await page.keyboard.press('Enter');
  assert.equal(await state(), 'broken');
  await choices.first().focus();
  await page.keyboard.press('Space');
  assert.equal(await state(), 'clear');
  const download = page.waitForEvent('download');
  await page.locator('#save').click();
  const saved = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
  assert.equal(saved.full.status, 'broken');
  assert.equal(saved.plan.options.length, 3);
  await page.locator('#copy').click();
  const command = await page.evaluate(() => window.copiedCommand);
  assert.ok(command.includes(`#v${version} github OWNER/REPO --open --plan`));
  assert.equal(command, await page.locator('#command').textContent());
  assert.deepEqual(errors, []);
  await page.close();
  console.log(`Passed the offline demo at ${width}px, ${colorScheme} mode.`);
}

async function verifyLongNames() {
  const fixture = createDemo();
  const temp = mkdtempSync(join(tmpdir(), 'mergecue-browser-'));
  try {
    const name = 'fix/' + 'very-long-branch'.repeat(12);
    execFileSync('git', ['-C', fixture.cwd, '-c', 'core.hooksPath=/dev/null', 'branch', name, fixture.refs[0]], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    const report = await run({
      command: 'check', repo: fixture.cwd, base: 'main', args: [name, ...fixture.refs.slice(1)], plan: true,
    });
    const file = join(temp, 'long.html');
    writeFileSync(file, renderHtml(report));
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, offline: true });
    await page.goto(pathToFileURL(file).href);
    const offenders = await page.locator('.choice, .combo, .alternative').evaluateAll(rows => rows
      .filter(row => row.scrollHeight > row.clientHeight + 2 || row.scrollWidth > row.clientWidth + 2)
      .map(row => row.textContent.slice(0, 40)));
    assert.deepEqual(offenders, []);
    assert.equal(await page.locator('.choice .ref').first().textContent(), name);
    await page.locator('.alternative').first().click();
    assert.equal(await page.locator('#stage').getAttribute('data-state'), 'clear');
    await page.close();
    console.log('Long branch labels fit inside their controls.');
  } finally {
    fixture.dispose();
    rmSync(temp, { recursive: true, force: true });
  }
}

try {
  await verifyLongNames();
  for (const width of [390, 1440]) {
    for (const scheme of ['light', 'dark']) await verify(width, scheme);
  }
} finally {
  await browser.close();
}
