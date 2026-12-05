import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import puppeteer from 'puppeteer';

const url = process.argv[2];
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/attendance\/live-report$/);
const output = path.resolve(process.env.ATTENDANCE_QA_OUTPUT || import.meta.dirname);
await fs.mkdir(output, { recursive: true });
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
  const setField = async (selector, value) => {
    await page.$eval(selector, (input, next) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, next);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  };
  const setDate = value => setField('#live-attendance-date', value);
  await setDate('2026-12-03');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(4)')));
  assert.ok(await page.$('a[href="/attendance/live-report"]')); checks++;
  assert.equal(await page.$$eval('[data-live-group-trigger][aria-expanded="true"]', items => items.length), 0); checks++;
  const checkAmount = async expected => {
    const text = await page.$$eval('[data-live-group-trigger]', buttons => buttons.find(b => b.textContent.includes('مجموعة الزراعة')).textContent);
    assert.ok(text.includes('مبلغ الوردية اليومي') && text.includes(expected + ' ريال')); checks++;
  };
  await checkAmount('120');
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
  await setDate('2026-12-04');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(1)'))); checks++;
  await checkAmount('100');
  await setDate('2026-12-03');
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(4)')));
  await page.evaluate(() => fetch('/fixture/add'));
  // Verify the actual 15-second polling, without clicking manual refresh.
  await page.waitForFunction(() => Array.from(document.querySelectorAll('[data-live-group-trigger]')).some(button => button.textContent.includes('مجموعة الزراعة') && button.textContent.includes('(5)')), { timeout: 22000 }); checks++;
  await page.setViewport({ width: 390, height: 844 });
  await page.goto(url, { waitUntil: 'networkidle0' });
  await page.waitForSelector('#live-attendance-date');
  await setDate('2026-12-03');
  await page.waitForFunction(() => document.querySelectorAll('[data-live-group-trigger]').length > 0);
  await openGroup();
  const width = await page.evaluate(() => ({ viewport: innerWidth, content: document.documentElement.scrollWidth }));
  assert.ok(width.content <= width.viewport, JSON.stringify(width)); checks++;
  await page.screenshot({ path: path.join(output, 'mobile.png'), fullPage: true });
  await page.$eval('[data-live-group-trigger]', element => element.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(output, 'mobile-group.png'), fullPage: true });
  await page.setViewport({ width: 360, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); checks++;

  await page.setViewport({ width: 1280, height: 920 });
  await page.goto(new URL('/schedules/weekly', url).href, { waitUntil: 'networkidle0' });
  const selectGroup = async index => {
    await page.waitForSelector('[role="combobox"]:not(:disabled)');
    await page.click('[role="combobox"]');
    await page.waitForSelector('[role="option"]');
    const options = await page.$$('[role="option"]');
    await options[index].click();
    await page.waitForSelector('[role="option"]', { hidden: true });
  };
  const save = async count => {
    await page.waitForFunction(() => Array.from(document.querySelectorAll('button')).some(b => !b.disabled && b.textContent.includes('حفظ جميع التغييرات')));
    await page.evaluate(() => Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('حفظ جميع التغييرات')).click());
    await page.waitForFunction(async count => (await (await fetch('/fixture/submitted')).json()).length === count, {}, count);
    await page.waitForSelector('[role="combobox"]:not(:disabled)');
    return page.evaluate(async () => (await (await fetch('/fixture/submitted')).json()).at(-1));
  };
  await selectGroup(0);
  const thursdayRate = 'input[aria-label="مبلغ وردية الخميس"]';
  const thursdayStart = 'input[aria-label="بداية وردية الخميس"]';
  await page.waitForFunction((rate, start) =>
    document.querySelector('#weekly-effective-date')?.value === '2026-12-03' &&
    document.querySelector(start)?.disabled && !document.querySelector(rate)?.disabled &&
    Number(document.querySelector(rate)?.value) === 120, {}, thursdayRate, thursdayStart);
  assert.ok((await page.$eval('body', el => el.textContent)).includes('DEC-10')); checks++;
  const firstSave = await save(1);
  assert.equal(firstSave.effectiveDate, '2026-12-03');
  assert.deepEqual(firstSave.schedules.map(s => s.dayOfWeek), [0,1,2,3,4,5,6]);
  assert.equal(firstSave.schedules[4].dailyRate, '120.00'); checks++;
  await setField(thursdayRate, '125.50');
  const change = await save(2);
  assert.equal(change.schedules[4].expectedDailyRate, '120.00');
  assert.equal(change.schedules[4].dailyRate, '125.50'); checks++;
  await setField('#weekly-effective-date', '2026-12-05');
  await page.waitForFunction((rate, start) => Number(document.querySelector(rate)?.value) === 125.5 &&
    !document.querySelector(rate)?.disabled && document.querySelector(start)?.disabled, {}, thursdayRate, thursdayStart);
  checks++;
  await page.evaluate(() => fetch('/fixture/delete-batch'));
  await page.waitForFunction(start => !document.querySelector(start).disabled, { timeout: 22000 }, thursdayStart); checks++;
  const reopened = await save(3);
  assert.equal(reopened.effectiveDate, '2026-12-05');
  assert.equal(reopened.schedules[4].dailyRate, '125.50');
  assert.equal(reopened.schedules[4].expectedDailyRate, '125.50'); checks++;
  await selectGroup(1);
  await page.waitForFunction(rate => document.querySelector(rate)?.value === '' && !document.querySelector(rate).disabled, {}, thursdayRate);
  checks++;
  assert.deepEqual(failures, []); checks++;
  const result = { checks, width, javascriptErrors: failures, synthetic: true };
  await fs.writeFile(path.join(output, 'browser-result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ checks, javascriptErrors: failures, error: error.message }));
  throw error;
} finally { await browser.close(); }
