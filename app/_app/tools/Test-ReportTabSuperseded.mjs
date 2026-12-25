// 同じレポートを開き直すたびに、ふだんの Edge にタブが1つずつたまっていた（実機で5つ）。
// 新しいタブが開いたら、古いタブは閉じる（閉じられなければ「閉じて構いません」と出す）。
// 古いタブは「閉じた」と一時サーバーに知らせない（新しいタブが一時サーバーを使い続けるため）。
// 出力レポート（report-exporter.mjs の reportMain）の実物を、ローカルだけで満たすページで2枚開いて確かめる。
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildStandaloneReportHtml } from '../js/report-exporter.mjs';

let chromium;
try { ({ chromium } = await import('playwright')); } catch {}
for (const root of [process.env.PDF_KOSEI_PLAYWRIGHT_DIR,
  ...(!chromium ? [execSync('npm root -g', { encoding: 'utf8' }).trim()] : [])]) {
  if (chromium || !root) continue;
  try { ({ chromium } = await import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href)); } catch {}
}
assert.ok(chromium, 'Playwright required; set PDF_KOSEI_PLAYWRIGHT_DIR to its node_modules directory');

const page = await buildStandaloneReportHtml({
  version: '96.0', exportedAt: '2026-12-25T00:00:00.000Z',
  target: { id: 't', fileName: '合成.txt', format: 'txt', unitCount: 1, unitKind: 'section', units: [{ unitNumber: 1, unitLabel: '第1節', plainText: '本文', blocks: [{ blockId: 'b1', type: 'paragraph', text: '本文' }] }] },
  references: [],
  findings: [{ id: 'F1', page: 1, severity: 'medium', category: 'text', issue_summary: '確認', quote: '本文', suggestion: '本文。', review_status: 'open' }],
  coverage: { totalUnits: 1, checkedUnitsLocal: 1, checkedUnitsAi: 1 },
}, { css: '', pdfPayload: async () => '' });

let browser;
try { browser = await chromium.launch(); }
catch { browser = await chromium.launch(process.env.PDF_KOSEI_CHROMIUM ? { executablePath: process.env.PDF_KOSEI_CHROMIUM } : { channel: 'msedge' }); }
try {
  let heartbeatOk = true;
  const newContext = async (port) => {
    const context = await browser.newContext();
    await context.addInitScript(() => { window.__beacons = []; navigator.sendBeacon = u => { window.__beacons.push(String(u)); return true; }; });
    await context.route(`http://127.0.0.1:${port}/**`, route => {
      const u = route.request().url();
      if (u.includes('/__report-heartbeat')) return route.fulfill({ status: heartbeatOk ? 200 : 403, body: '{}' });
      if (u.includes('/__report-state')) return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: page });
    });
    return context;
  };
  const token = 'a'.repeat(32);
  const context = await newContext(59999);
  const url = 'http://127.0.0.1:59999/%E6%8C%87%E6%91%98%E3%83%AC%E3%83%9D%E3%83%BC%E3%83%88.html?t=' + token;
  const older = await context.newPage();
  await older.goto(url);
  await older.waitForTimeout(300);
  assert.equal(await older.locator('.report-farewell').count(), 0, 'a single tab is not superseded');
  const newer = await context.newPage();
  await newer.goto(url);
  await older.waitForFunction(() => !!document.querySelector('.report-farewell'), null, { timeout: 5000 });
  assert.match(await older.locator('.report-farewell').textContent(), /新しいタブで開き直しました/);
  assert.equal(await newer.locator('.report-farewell').count(), 0, 'the newer tab stays usable');
  // 古いタブを閉じても、「閉じた」は送らない（新しいタブの一時サーバーを止めない）。
  const olderBeacons = await older.evaluate(() => { dispatchEvent(new PageTransitionEvent('pagehide')); return window.__beacons; });
  assert.deepEqual(olderBeacons, [], 'superseded tab does not report closed');
  const newerBeacons = await newer.evaluate(() => { dispatchEvent(new PageTransitionEvent('pagehide')); return window.__beacons; });
  assert.equal(newerBeacons.length, 1, 'the active tab still reports closed');
  // 別のレポート（別の名前）は古いタブに影響しない。
  const other = await context.newPage();
  await other.goto('http://127.0.0.1:59999/other.html?t=' + token);
  await newer.waitForTimeout(300);
  assert.equal(await newer.locator('.report-farewell').count(), 0, 'a different report does not supersede');
  await context.close();
  // 一時サーバーが終わったタブには、開き直しを案内する。1回の失敗では出さない。
  const staleContext = await newContext(59998);
  const stale = await staleContext.newPage();
  await stale.goto('http://127.0.0.1:59998/report.html?t=' + token);
  await stale.waitForTimeout(300);
  heartbeatOk = false;
  const beat = () => stale.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await beat();
  await stale.waitForTimeout(300);
  assert.equal(await stale.locator('.report-farewell').count(), 0, 'one failed heartbeat does not mark the tab stale');
  await beat();
  await stale.waitForFunction(() => !!document.querySelector('.report-farewell'), null, { timeout: 5000 });
  assert.match(await stale.locator('.report-farewell').textContent(), /指摘レポートを開く\.cmd/);
  await staleContext.close();
  console.log('PASS ReportTabSuperseded');
} finally { await browser.close(); }
