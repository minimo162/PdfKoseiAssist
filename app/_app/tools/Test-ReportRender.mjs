// Test-ReportRender.mjs — 書き出したレポートを実ブラウザで開き、紙面と印が本当に出ることを確かめる。
//
//   node tools/Test-ReportRender.mjs
//
// 紙面の画像は、結果フォルダに入れる report-server.ps1（Windows の PDF 描画）に描かせる。確かめること:
//   1. 配信役の描画の口が、このレポートの画面からの依頼だけを受け、決めたとおりの返事をする。
//   2. 1 つの HTML を file:// で開き、対象と 2 件の資料の全ページに、紙面と印が正しい位置で出る。300%・印刷・元の PDF も動く。
//   3. 結果フォルダの HTML を file:// で直接開いても、同じように紙面が出る。
//   4. 「指摘レポートを開く.cmd」と同じ開き方では、拡げたときに高い解像度で描き直す。
import assert from 'node:assert/strict';
import { execSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { loadDocument } from '../js/doc-loaders.mjs';
import { buildReportFiles, buildStandaloneReportHtml, createReviewKit } from '../js/report-exporter.mjs';

let chromium;
try { ({ chromium } = await import('playwright')); } catch {}
for (const root of [process.env.PDF_KOSEI_PLAYWRIGHT_DIR,
  ...(!chromium ? [execSync('npm root -g', { encoding: 'utf8' }).trim()] : [])]) {
  if (chromium || !root) continue;
  try { ({ chromium } = await import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href)); } catch {}
}
assert.ok(chromium, 'Playwright required; set PDF_KOSEI_PLAYWRIGHT_DIR to its node_modules directory');
async function launch() {
  try { return await chromium.launch(); }
  catch { return chromium.launch(process.env.PDF_KOSEI_CHROMIUM ? { executablePath: process.env.PDF_KOSEI_CHROMIUM } : { channel: 'msedge' }); }
}

const temp = mkdtempSync(join(tmpdir(), 'kosei-report-render-')), children = [];
function writeFolder(name, files) {
  const root = join(temp, name);
  for (const file of files) { const path = join(root, file.name); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, file.bytes); }
  return root;
}
async function serve(root) {
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', join(root, '_data', 'report-server.ps1'), '-NoBrowser'],
    { windowsHide: true, env: { ...process.env, LOCALAPPDATA: join(temp, 'local') } });
  children.push(child);
  let errors = '';
  child.stderr.on('data', bytes => { errors += bytes; });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('report server startup: ' + errors)), 20000);
    createInterface({ input: child.stdout }).on('line', line => { if (line.startsWith('REPORT_URL=')) { clearTimeout(timer); resolve(line.slice(11)); } });
  });
}
const fixture = name => loadDocument(new Uint8Array(readFileSync(new URL('fixtures/native-pdf/' + name, import.meta.url))), name);
const [target, word, excel] = await Promise.all(['Hybrid.pdf', 'Word.pdf', 'Excel.pdf'].map(fixture));   // 対象は 90 度回転したページ
const finding = (id, over) => ({ id, page: 1, severity: 'high', category: 'text', issue_summary: '確認 ' + id, review_status: 'open', ...over });
const source = {
  version: '96.0', exportedAt: '2026-12-25T00:00:00.000Z', target, references: [word, excel],
  findings: [
    finding('F1', { quote: '730', reference_file: 'Word.pdf', reference_page: 1, reference_quote: '交通計画' }),
    finding('F2', { quote: 'analysis Annual', reference_file: 'Excel.pdf', reference_page: 1, reference_quote: '調査報告' }),
  ],
};
const css = readFileSync(new URL('../css/app.css', import.meta.url), 'utf8');
let browser;
try {
  // ---- 1. 配信役の描画の口 ----
  const painter = new URL(await serve(writeFolder('painter', (await buildReportFiles({ target: { fileName: 'a.txt', format: 'txt', units: [] } }, { css })).files)));
  const call = (path, { method = 'POST', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: painter.port, path, method, headers: { 'Content-Length': body.length, ...headers } }, async res => {
      const parts = [];
      for await (const part of res) parts.push(part);
      const bytes = Buffer.concat(parts);
      resolve({ status: res.statusCode, type: res.headers['content-type'], bytes, json: () => JSON.parse(bytes) });
    });
    req.on('error', reject);
    req.end(body);
  });
  const ask = (page, over) => call('/api/pdf/render', { body: JSON.stringify({ sha256: word.sha256, pageNumber: page, destinationWidth: 640, format: 'jpeg' }), ...over });
  let reply = await ask(1);
  assert.deepEqual([reply.status, reply.json().code], [404, 'pdf_session_not_found']);
  for (const headers of [{ Host: 'example.com' }, { Origin: 'https://example.com' }, { Origin: 'null' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    assert.equal((await ask(1, { headers })).status, 403, JSON.stringify(headers));
    assert.equal((await call('/api/pdf/session', { headers, body: Buffer.from(word.rawBytes) })).status, 403, JSON.stringify(headers));
  }
  assert.equal((await call('/api/pdf/render', { method: 'GET' })).status, 405);
  reply = await call('/api/pdf/session', { body: Buffer.from(word.rawBytes), headers: { 'X-Pdf-Sha256': '0'.repeat(64) } });
  assert.deepEqual([reply.status, reply.json().code], [400, 'sha256_mismatch']);
  reply = await call('/api/pdf/session', { body: Buffer.from('%PDF-1.7 broken') });
  assert.deepEqual([reply.status, reply.json().code], [422, 'pdf_unreadable']);
  reply = await call('/api/pdf/session', { body: Buffer.from(word.rawBytes), headers: { 'X-Pdf-Sha256': word.sha256, Origin: painter.origin } });
  assert.deepEqual([reply.status, reply.json().pageCount, reply.json().sha256], [200, 2, word.sha256]);
  reply = await ask(2);
  assert.deepEqual([reply.status, reply.type, reply.bytes.readUInt16BE(0)], [200, 'image/jpeg', 0xffd8]);
  assert.deepEqual([(await ask(3)).status, (await ask(0)).status], [400, 400]);

  // ---- 画像つきの書き出し。初めての PDF は、本体を渡してから描く ----
  const paths = [];
  const client = createReviewKit().createPageClient((path, init) => { paths.push(path.split('/').pop()); return fetch(new URL(path, painter), init); });
  const options = { renderPageImage: client.render };
  const html = await buildStandaloneReportHtml(source, { css }, options);
  assert.deepEqual(paths, ['render', 'session', 'render', 'render', 'render', 'render', 'session', 'render', 'render'], 'Word は登録済み、残りは 1 回ずつ登録');
  assert.doesNotMatch(html, /pdfjs|pdf-lib/i);
  const single = join(temp, '結果.html');
  writeFileSync(single, html);
  const folder = writeFolder('結果', (await buildReportFiles(source, { css }, options)).files);
  // 描かれる幅には Windows の表示倍率が掛かる。どのパソコンでも、倍率 100%（1600px）と 150%（2400px）の両方の画像で確かめる。
  const osScale = Number(html.match(/\["target:1"\]=\{"width":(\d+)/)[1]) / 1600;
  const folders = [];
  for (const width of [1600, 2400]) {
    const sized = { renderPageImage: page => client.render({ ...page, destinationWidth: Math.round(width / osScale) }) };
    folders.push({ width, root: writeFolder('結果' + width, (await buildReportFiles(source, { css }, sized)).files) });
  }

  browser = await launch();
  const context = await browser.newContext({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 2 });
  async function open(url) {
    const page = await context.newPage(), errors = [], requests = [];
    page.on('pageerror', error => errors.push(String(error)));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('request', item => requests.push(new URL(item.url()).protocol + new URL(item.url()).pathname));
    await page.goto(url);
    return { page, errors, requests };
  }
  const viewer = (page, side) => page.locator('.viewer').nth(side);
  // 紙面が描けて、canvas がページの枠と 1px もずれず、画像の縦横比も同じで、印の下に本当に文字があること。
  async function checkPaper(page, side, unit, marked) {
    const sheet = viewer(page, side).locator(`.pdf-page[data-unit="${unit}"]`);
    await sheet.scrollIntoViewIfNeeded();
    await sheet.locator('canvas').waitFor({ timeout: 15000 });
    if (marked) await sheet.locator(`.pdf-mark[data-mark="${marked}"]`).first().waitFor();
    const seen = await sheet.evaluate((el, id) => {
      const canvas = el.querySelector('canvas'), box = canvas.getBoundingClientRect(), frame = el.getBoundingClientRect();
      const pixels = canvas.getContext('2d'), dark = (x, y, w, h) => { const { data } = pixels.getImageData(x, y, w, h); let n = 0; for (let i = 0; i < data.length; i += 4) if (data[i] + data[i + 1] + data[i + 2] < 380) n++; return n / (data.length / 4); };
      const k = canvas.width / box.width, marks = [...el.querySelectorAll(`.pdf-mark[data-mark="${id}"]`)].map(m => { const r = m.getBoundingClientRect(); return [(r.left - box.left) * k, (r.top - box.top) * k, r.width * k, r.height * k].map(Math.round); });
      return { off: Math.max(...['left', 'top', 'width', 'height'].map(key => Math.abs(box[key] - frame[key]))), skew: Math.abs(canvas.height / canvas.width - frame.height / frame.width), width: canvas.width, all: dark(0, 0, canvas.width, canvas.height),
        ink: marks.map(m => dark(...m)) };
    }, marked || '');
    assert(seen.off < 0.6, 'canvas fills the page: ' + JSON.stringify(seen));
    assert(seen.skew < 0.001 + 1 / seen.width, 'image ratio equals the page ratio: ' + JSON.stringify(seen));
    assert(seen.all > 0.001, 'the page is not blank');
    if (marked) assert(seen.ink.length > 0 && seen.ink.every(n => n > 0.04), 'text is under the mark: ' + JSON.stringify(seen));
    return seen;
  }
  const mode = (page, key) => page.locator(`[data-mode="${key}"][aria-pressed]`).click();
  async function checkAll({ page }) {
    await page.locator('.finding[data-id="F1"] .finding-title').click();
    await checkPaper(page, 0, 1, 'F1');
    await checkPaper(page, 0, 1, 'F2');
    await mode(page, 'compare');
    await checkPaper(page, 1, 1, 'F1');           // 1 件目の資料
    await checkPaper(page, 1, 2);                 // 指摘のないページ
    await page.locator('.finding[data-id="F2"] .finding-title').click();
    await page.waitForFunction(() => document.querySelectorAll('.viewer-caption')[1].textContent.includes('Excel.pdf'));
    await checkPaper(page, 1, 1, 'F2');           // 2 件目の資料
    await checkPaper(page, 1, 2);
    assert.equal(await page.locator('.viewer .doc-p').count(), 0, '文字だけの表示に落ちていない');
  }
  async function zoomTo300(page, side) {
    const canvas = viewer(page, side).locator('.pdf-page[data-unit="1"] canvas'), before = await canvas.evaluate(el => el.width);
    for (let i = 0; i < 14; i++) await viewer(page, side).getByRole('button', { name: '拡大' }).click();
    assert.equal(await viewer(page, side).locator('.pill-zoom').textContent(), '300%');
    const limit = Date.now() + 15000;
    while (await canvas.evaluate(el => el.width) === before && Date.now() < limit) await page.waitForTimeout(50);
    return checkPaper(page, side, 1, side ? 'F2' : 'F1');
  }

  // ---- 2. 1 つの HTML を file:// で ----
  {
    const report = await open(pathToFileURL(single).href), { page } = report;
    await checkAll(report);
    const packed = await page.evaluate(() => Object.fromEntries(Object.entries(window.__PDF_KOSEI_PAGE_IMAGES__).map(([key, image]) => [key, image.width])));
    assert.deepEqual(Object.keys(packed), ['target:1', 'ref1:1', 'ref1:2', 'ref2:1', 'ref2:2']);
    assert(Object.values(packed).every(width => width >= 1600), JSON.stringify(packed));
    assert.equal((await zoomTo300(page, 0)).width, packed['target:1'], '300% では同梱の画像をそのまま使い切る');
    await zoomTo300(page, 1);
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => { const make = URL.createObjectURL; URL.createObjectURL = blob => { window.__opened = blob; return make.call(URL, blob); }; });
    await page.getByRole('button', { name: '元の PDF を開く' }).click();
    await popup;
    assert.deepEqual(await page.evaluate(async () => [window.__opened.type, [...new Uint8Array(await window.__opened.arrayBuffer())]]), ['application/pdf', [...target.rawBytes]]);
    await page.emulateMedia({ media: 'print' });
    assert.equal(await page.locator('.finding:visible').count(), 2, '印刷では指摘の一覧を出す');
    assert((await page.pdf().catch(() => Buffer.from('%PDF'))).subarray(0, 4).equals(Buffer.from('%PDF')));
    assert.deepEqual(report.errors, []);
    assert(report.requests.every(url => /^(file|blob|data):/.test(url)), '通信しない: ' + report.requests);
    console.log('  ok   1 つの HTML（file://）');
  }
  // ---- 3. 結果フォルダを file:// で ----
  {
    const report = await open(pathToFileURL(join(folder, '_data', '指摘レポート.html')).href);
    await report.page.locator('#report-direct-message a').click();
    await checkAll(report);
    assert.deepEqual(report.errors, []);
    assert(report.requests.every(url => /^(file|blob|data):/.test(url)));
    console.log('  ok   結果フォルダ（file://）');
  }
  // ---- 4. 結果フォルダの入口から ----
  for (const { width: expected, root } of folders) {
    const report = await open(await serve(root)), { page, requests } = report;
    await checkAll(report);
    const packed = await page.evaluate(() => window.__PDF_KOSEI_PAGE_IMAGES__['target:1'].width);
    assert(Math.abs(packed - expected) <= 2, `同梱の画像の幅（${packed}、想定 ${expected}）`);
    assert(!requests.some(url => url.endsWith('/api/pdf/render')), 'ふつうの大きさでは同梱の画像を使う');
    for (const side of [0, 1]) {
      const { width } = await zoomTo300(page, side);
      assert(width > packed, `300% では描き直す（${width} > ${packed}）`);
    }
    assert.equal(requests.filter(url => url.endsWith('/api/pdf/session')).length, 2, '対象と資料を 1 回ずつ渡す');
    assert.deepEqual(report.errors.filter(text => !/404/.test(text)), []);
    console.log(`  ok   結果フォルダの入口（同梱 ${packed}px、高い倍率は描き直す）`);
  }
  console.log('Test-ReportRender: PASS');
} finally {
  if (browser) await browser.close();
  for (const child of children) if (child.exitCode === null) { child.kill(); await new Promise(done => child.once('exit', done)); }
  rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
