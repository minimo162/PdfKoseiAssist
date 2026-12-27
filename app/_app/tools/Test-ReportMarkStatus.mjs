// 出力レポートの「対応済みにする」が、読み直さなくても件数とカードにすぐ出ることを確かめる。
// 印の読み込みで指摘の一覧が作り直されたあと、使い回したカードが古い指摘を書き換え、画面が変わらなかった（実機で確認）。
// フォルダのレポート（確認状況.json あり）と1つの HTML のレポート（印を残して開き直したあと）を、実物で操作する。
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildReportFiles, buildStandaloneReportHtml } from '../js/report-exporter.mjs';

let chromium;
try { ({ chromium } = await import('playwright')); } catch {}
for (const root of [process.env.PDF_KOSEI_PLAYWRIGHT_DIR,
  ...(!chromium ? [execSync('npm root -g', { encoding: 'utf8' }).trim()] : [])]) {
  if (chromium || !root) continue;
  try { ({ chromium } = await import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href)); } catch {}
}
assert.ok(chromium, 'Playwright required; set PDF_KOSEI_PLAYWRIGHT_DIR to its node_modules directory');

const finding = (n, status) => ({ id: 'F' + n, page: n, severity: 'medium', category: 'text', issue_summary: `確認${n}`, quote: `本文${n}`, suggestion: `本文${n}。`, review_status: status });
const source = done => ({
  version: '96.0', exportedAt: '2026-12-25T00:00:00.000Z',
  target: { id: 't', fileName: '合成.txt', format: 'txt', unitCount: 4, unitKind: 'section', units: [1, 2, 3, 4].map(n => ({ unitNumber: n, unitLabel: `第${n}節`, plainText: `本文${n}`, blocks: [{ blockId: 'b' + n, type: 'paragraph', text: `本文${n}` }] })) },
  references: [],
  findings: [1, 2, 3, 4].map(n => finding(n, n === done ? 'resolved' : 'open')),
  coverage: { totalUnits: 4, checkedUnitsLocal: 4, checkedUnitsAi: 4 },
});
const assets = { css: '', pdfPayload: async () => '' };

// 結果フォルダの一時サーバーと同じ口を持つ、最小の配信。
const { files } = await buildReportFiles(source(4), assets);
const bytesOf = name => Buffer.from(files.find(f => f.name === name).bytes);
const folderHtml = bytesOf('_data/指摘レポート.html'), singleHtml = await buildStandaloneReportHtml(source(0), assets);
let state = bytesOf('_data/確認状況.json').toString('utf8');
const requests = [], missing = [], saves = [];
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  requests.push(path);
  const send = (status, type, body, headers = {}) => { res.writeHead(status, { 'Content-Type': type, ...headers }); res.end(body); };
  if (path === '/folder.html') return send(200, 'text/html; charset=utf-8', folderHtml);
  if (path === '/single.html') return send(200, 'text/html; charset=utf-8', singleHtml);
  if (path === '/__report-heartbeat' || path === '/__report-closed') return send(200, 'application/json', '{}');
  if (path === '/__report-state') {
    if (req.method !== 'PUT') return send(200, 'application/json; charset=utf-8', state, { 'X-Report-State-Writable': '1' });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    state = Buffer.concat(chunks).toString('utf8');
    saves.push({ token: req.headers['x-report-token'], statuses: JSON.parse(state).statuses });
    return send(200, 'application/json', '{}');
  }
  missing.push(path);
  return send(404, 'text/plain', '');
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`, token = 'a'.repeat(32);

let browser;
try {
  try { browser = await chromium.launch(); }
  catch { browser = await chromium.launch(process.env.PDF_KOSEI_CHROMIUM ? { executablePath: process.env.PDF_KOSEI_CHROMIUM } : { channel: 'msedge' }); }
  const errors = [];

  // 見出し・絞り込みの件数・カードの状態を、画面に出ている文字のまま読む。
  const read = page => page.evaluate(() => ({
    counts: [...document.querySelectorAll('.filters button[data-key]')].map(b => b.textContent.trim()),
    cards: Object.fromEntries([...document.querySelectorAll('.finding')].map(el => [el.dataset.id, el.querySelector('.finding-state')?.textContent || ''])),
    selected: document.querySelector('.finding.is-selected')?.dataset.id || '',
  }));
  const button = (page, id, name) => page.locator(`.finding[data-id="${id}"]`).getByRole('button', { name, exact: true });
  // 押す操作と読み取りを同じ処理の中で行う。遅れて直る・読み直して直る場合は通さない。
  const press = async (page, id, name) => {
    await button(page, id, name).evaluate(el => el.click());
    return read(page);
  };
  const counts = (open, done) => ['すべて', open ? `未対応 ${open}` : '未対応', '要修正', done ? `済み ${done}` : '済み'];
  const watch = page => {
    page.on('pageerror', error => errors.push(String(error)));
    let loads = 0;
    page.on('load', () => { loads++; });
    return () => loads;
  };
  const saved = async (page, expected, label) => {
    const limit = Date.now() + 5000;
    while (JSON.stringify(JSON.parse(state).statuses) !== JSON.stringify(expected) && Date.now() < limit) await page.waitForTimeout(50);
    assert.deepEqual(JSON.parse(state).statuses, expected, label);
  };

  // 1. フォルダのレポート。確認状況.json を読んだ直後から、押せばすぐ変わる。
  {
    const context = await browser.newContext(), page = await context.newPage(), loads = watch(page);
    const answered = page.waitForResponse(r => r.url().endsWith('/__report-state') && r.request().method() === 'GET');
    await page.goto(`${base}/folder.html?t=${token}`);
    await (await answered).finished();
    await page.waitForTimeout(200);
    assert.deepEqual((await read(page)).counts, counts(3, 1), 'folder: start');

    let now = await press(page, 'F1', '対応済みにする');
    assert.deepEqual(now.counts, counts(2, 2), 'folder: counts follow the first click');
    assert.equal(now.cards.F1, '対応済み', 'folder: the card follows the first click');
    await saved(page, { F4: 'resolved', F1: 'resolved' }, 'folder: the mark is written');

    now = await press(page, 'F1', '未対応に戻す');
    assert.deepEqual(now.counts, counts(3, 1), 'folder: counts follow the second click');
    assert.equal(now.cards.F1, '', 'folder: the card goes back');
    await saved(page, { F4: 'resolved' }, 'folder: the undo is written');

    now = await press(page, 'F4', '未対応に戻す');
    assert.deepEqual(now.counts, counts(4, 0), 'folder: a mark from the file can be undone');
    now = await press(page, 'F4', '対象外にする');
    assert.equal(now.cards.F4, '対象外');
    assert.deepEqual(now.counts, counts(3, 1));

    // 選んでいる指摘を済ませると、次の未対応へ移る。x キーでも同じ。
    await page.locator('.finding[data-id="F1"] .finding-title').click();
    now = await press(page, 'F1', '対応済みにする');
    assert.equal(now.selected, 'F2', 'folder: moves on to the next open finding');
    await page.keyboard.press('x');
    now = await read(page);
    assert.equal(now.cards.F2, '対応済み', 'folder: x marks the selected finding');
    assert.equal(now.selected, 'F3', 'folder: x moves on as well');
    assert.deepEqual(now.counts, counts(1, 3));

    // 絞り込みの中でも、押した分がすぐ一覧から外れる。
    await page.locator('.filters button[data-key="open"]').click();
    assert.deepEqual(Object.keys((await read(page)).cards), ['F3']);
    now = await press(page, 'F3', '対応済みにする');
    assert.deepEqual(now.cards, {}, 'folder: a settled finding leaves the open filter');
    assert.deepEqual(now.counts, counts(0, 4));
    await page.locator('.filters button[data-key="done"]').click();
    now = await press(page, 'F2', '未対応に戻す');
    assert.deepEqual(Object.keys(now.cards), ['F1', 'F3', 'F4'], 'folder: an undone finding leaves the done filter');
    await saved(page, { F4: 'ignored', F1: 'resolved', F3: 'resolved' }, 'folder: every mark is written');
    assert.equal(loads(), 1, 'folder: nothing above needed a reload');
    assert(saves.length > 0 && saves.every(s => s.token === token), 'folder: saves carry the token');

    await page.reload();
    await page.waitForFunction(() => document.querySelector('.finding[data-id="F4"] .finding-state')?.textContent === '対象外');
    assert.deepEqual((await read(page)).counts, counts(1, 3), 'folder: marks survive a reload');
    await context.close();
  }

  // 2. 1つの HTML のレポート。印を残して開き直したあとも、押せばすぐ変わる。
  {
    const context = await browser.newContext(), page = await context.newPage(), loads = watch(page);
    await page.goto(`${base}/single.html`);
    let now = await press(page, 'F1', '対応済みにする');
    assert.deepEqual([now.counts, now.cards.F1], [counts(3, 1), '対応済み'], 'single: first visit');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('.finding[data-id="F1"] .finding-state')?.textContent === '対応済み');
    const before = loads();

    now = await press(page, 'F2', '対応済みにする');
    assert.deepEqual([now.counts, now.cards.F2], [counts(2, 2), '対応済み'], 'single: another finding after a reload');
    now = await press(page, 'F2', '未対応に戻す');
    assert.deepEqual([now.counts, now.cards.F2], [counts(3, 1), ''], 'single: and back');
    now = await press(page, 'F1', '未対応に戻す');
    assert.deepEqual([now.counts, now.cards.F1], [counts(4, 0), ''], 'single: the saved mark can be undone');
    now = await press(page, 'F3', '対応済みにする');
    assert.deepEqual([now.counts, now.cards.F3], [counts(3, 1), '対応済み']);
    assert.equal(loads(), before, 'single: nothing above needed a reload');

    await page.reload();
    await page.waitForFunction(() => document.querySelector('.finding[data-id="F3"] .finding-state')?.textContent === '対応済み');
    assert.deepEqual((await read(page)).counts, counts(3, 1), 'single: marks survive a reload');
    await context.close();
  }

  // 3. どちらのレポートも /favicon.ico を探しに行かない。
  assert.equal(requests.filter(path => path === '/favicon.ico').length, 0, 'no favicon.ico request');
  assert.deepEqual(missing, [], 'nothing is missing');
  assert.deepEqual(errors, [], 'no page error');
  console.log('PASS ReportMarkStatus');
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  server.close();
}
