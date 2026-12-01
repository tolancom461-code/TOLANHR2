import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import puppeteer from 'puppeteer';

const url = process.argv[2];
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/attendance\/live-report$/);
const output = path.resolve(import.meta.dirname);
const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
const failures = [];
let checks = 0;
try {
  const page = await browser.newPage();
  page.on('pageerror', error => failures.push(error.message));
  await page.setRequestInterception(true);
  page.on('request', request => request.url().startsWith(new URL(url).origin) || request.url().startsWith('data:') ? request.continue() : request.abort());
  await page.goto(new URL('/fixture/reset', url).href);
  await page.setViewport({ width: 1440, height: 1000 });
  await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 });
  await page.waitForSelector('#live-attendance-date', { timeout: 15000 });
  const setDate = async value => {
    await page.$eval('#live-attendance-date', (input, next) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  };
  await setDate('2026-12-01');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(4)')));
  assert.ok(await page.$('a[href="/attendance/live-report"]')); checks++;
  assert.equal(await page.$$eval('[data-live-group-trigger][aria-expanded="true"]', items => items.length), 0); checks++;
  const openGroup = async () => {
    await page.evaluate(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).find(button => button.textContent.includes('مجموعة الزراعة')).click());
    await page.waitForSelector('[data-live-group-content][data-state="open"]');
  };
  await openGroup();
  const groupText = await page.$eval('[data-live-group-content][data-state="open"]', element => element.textContent);
  assert.ok(groupText.includes('خالد') && groupText.includes('حضر')); checks++;
  assert.ok(groupText.includes('محمد') && groupText.includes('لا توجد حركة')); checks++;
  await page.evaluate(() => document.querySelector('[data-live-group-content][data-state="open"] details summary').click());
  await page.waitForFunction(() => document.querySelector('details[open]')?.textContent.includes('انصراف'));
  checks++;
  await page.screenshot({ path: path.join(output, 'desktop.png'), fullPage: true });
  await page.evaluate(() => document.querySelector('[data-live-group-trigger][aria-expanded="true"]').click());
  assert.equal(await page.$$eval('[data-live-group-trigger][aria-expanded="true"]', items => items.length), 0); checks++;
  await setDate('2026-11-30');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(1)'))); checks++;
  await setDate('2026-12-01');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(4)')));
  await page.evaluate(() => fetch('/fixture/add'));
  // Verify the actual 15-second polling, without clicking manual refresh.
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(5)')), { timeout: 22000 }); checks++;
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(url, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#live-attendance-date');
  await setDate('2026-12-01');
  await page.waitForFunction(() => document.querySelectorAll('[data-live-group-trigger]').length > 0);
  await openGroup();
  const width = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  assert.ok(width.content <= width.viewport, JSON.stringify(width)); checks++;
  await page.screenshot({ path: path.join(output, 'mobile.png'), fullPage: true });
  await page.$eval('[data-live-group-trigger]', element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(output, 'mobile-group.png'), fullPage: true });
  await page.setViewport({ width: 360, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); checks++;
  assert.deepEqual(failures, []); checks++;
  const result = { checks, width, javascriptErrors: failures, synthetic: true };
  await fs.writeFile(path.join(output, 'browser-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ checks, javascriptErrors: failures, error: error.message }));
  throw error;
} finally { await browser.close(); }
