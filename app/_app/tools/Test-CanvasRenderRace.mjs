// Test-CanvasRenderRace.mjs — 紙面の描画が重なっても、古い絵が後から上書きしないことを確かめる。
//
//   node tools/Test-CanvasRenderRace.mjs
//
// 画面と出力レポートで共有するビューア（createReviewKit の createViewer）を実ブラウザで動かし、
// 返事の順番が入れ替わる・取り消しても返事が来る、という意地の悪い描画役をつなぐ。確かめること:
//   1. 倍率を続けて変えると、途中の描画は AbortSignal で取り消され、最後の大きさの絵だけが残る。
//   2. ページを一気に送ると、通り過ぎたページの描画は取り消され、見えているページは正しく描かれる。
//   3. 文書を替えると、前の文書の遅れた返事は画面に出ない。
//   4. 描けない PDF は読み取った文字に切り替わり、一時的な通信の失敗では切り替わらない。
//   5. 取り消しても、通信役（createPageClient）は PDF 本体を何度も送らない。
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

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

const PAGE = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/css/app.css"><style>html,body{height:100%;margin:0}#box,.viewer{height:700px;width:900px}</style><div id="box"></div>
<script type="module">
import { createReviewKit } from '/js/report-exporter.mjs';
const kit = createReviewKit();
window.kit = kit; window.log = []; window.plan = { delay: () => 0, fail: null };
// 画像の中身で、頼まれた文書・ページ・幅を見分ける。取り消されても、遅れて返事をする。
window.paint = async ({ doc, pageNumber, destinationWidth, signal }) => {
  const entry = { doc: doc.id, page: pageNumber, width: destinationWidth, aborted: false, returned: 0 };
  log.push(entry);
  signal.addEventListener('abort', () => { entry.aborted = true; });
  const delay = plan.delay(entry, log.length);
  if (plan.fail) throw plan.fail;
  // 表示倍率 150% の Windows と同じく、頼んだ幅の 1.5 倍で返す。
  const width = Math.round(destinationWidth * 1.5), canvas = new OffscreenCanvas(width, Math.round(width * 1.25)), pen = canvas.getContext('2d');
  pen.fillStyle = 'rgb(' + [doc.id === 'A' ? 200 : 40, pageNumber * 5, 90] + ')';
  pen.fillRect(0, 0, canvas.width, canvas.height);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  await new Promise(done => setTimeout(done, delay));
  entry.returned = performance.now();
  return blob;
};
const page = { getViewport: ({ scale = 1 } = {}) => ({ width: 400 * scale, height: 500 * scale, convertToViewportPoint: (x, y) => [x * scale, (500 - y) * scale] }), getTextContent: async () => ({ items: [], styles: {} }) };
window.makeDoc = id => ({ id, fileName: id + '.pdf', format: 'pdf', units: [{ unitNumber: 1, plainText: id + ' の文字' }] });
window.viewer = kit.createViewer({ label: '紙面', onPick() {}, getPdf: async doc => ({ numPages: 40, sha256: doc.id, rawBytes: new Uint8Array(1), getPage: async () => page }), renderPageImage: paint });
document.getElementById('box').append(viewer.element);
window.painted = () => { const room = document.querySelector('.viewer-scroll').getBoundingClientRect(); return [...document.querySelectorAll('.pdf-page')].map(el => {
  const canvas = el.querySelector('canvas'), box = el.getBoundingClientRect();
  return { page: Number(el.dataset.unit), visible: box.bottom > room.top && box.top < room.bottom, shown: Math.round(box.width), width: canvas ? canvas.width : 0, ratio: canvas ? canvas.height / canvas.width : 0, color: canvas ? [...canvas.getContext('2d').getImageData(5, 5, 1, 1).data].slice(0, 3) : null };
}); };
window.ready = true;
</script>`;
const TYPES = { css: 'text/css', mjs: 'text/javascript' };
const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (path === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(PAGE); return; }
  try { const body = readFileSync(new URL('..' + path, import.meta.url)); res.writeHead(200, { 'Content-Type': TYPES[path.split('.').pop()] || 'application/octet-stream' }); res.end(body); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await launch();
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 } }), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction('window.ready');
  const settled = () => page.waitForFunction(() => { const seen = painted().filter(p => p.visible); return seen.length && seen.every(p => Math.abs(p.width - p.shown) <= 1); }, null, { timeout: 15000 });
  const check = async (red, label) => {
    const seen = (await page.evaluate(() => painted())).filter(p => p.width);
    for (const p of seen) {
      assert(Math.abs(p.color[0] - red) < 3 && Math.abs(p.color[1] - p.page * 5) < 3, label + ' ' + JSON.stringify(p));
      assert(Math.abs(p.ratio - 1.25) < 0.01, label + ' ratio');
    }
    return seen;
  };
  const zoom = name => page.evaluate(name => document.querySelector(`.pill-btn[aria-label="${name}"]`).click(), name);

  // 1. 倍率を続けて変える。先に頼んだものほど遅く返す。
  await page.evaluate(() => { plan.delay = (entry, n) => 0; viewer.setDocument(makeDoc('A')); });
  await settled();
  await page.evaluate(() => { log.length = 0; plan.delay = (entry, n) => Math.max(20, 900 - n * 120); });
  for (let i = 0; i < 5; i++) { await zoom('縮小'); await page.waitForTimeout(170); }
  await settled();
  await page.waitForFunction(() => log.every(entry => entry.returned), null, { timeout: 5000 });
  await page.waitForTimeout(100);
  await settled();
  await check(200, 'zoom');
  const zoomLog = await page.evaluate(() => log.filter(e => e.page === 1));
  const last = zoomLog[zoomLog.length - 1];
  assert(zoomLog.length >= 3 && zoomLog.slice(0, -1).every(e => e.aborted) && !last.aborted, 'older draws are aborted: ' + JSON.stringify(zoomLog));
  assert(zoomLog.slice(0, -1).some(e => e.returned > last.returned), '遅れた返事が本当に起きている（検査が空回りしていない）');
  console.log('  ok   倍率の連続変更');

  // 続けざまの変更は、途中の大きさを頼みもしない。
  await page.evaluate(() => { log.length = 0; plan.delay = () => 10; });
  for (let i = 0; i < 4; i++) await zoom('拡大');
  await settled();
  assert.equal(await page.evaluate(() => new Set(log.map(e => e.width)).size), 1, '途中の大きさは描かない');

  // 2. 一気に送る。
  await page.evaluate(() => { log.length = 0; plan.delay = entry => 400 - entry.page * 5; });
  for (let i = 0; i < 12; i++) { await page.evaluate(() => { const box = document.querySelector('.viewer-scroll'); box.scrollTop += box.clientHeight * 2; }); await page.waitForTimeout(40); }
  await settled();
  await page.waitForFunction(() => log.every(entry => entry.returned), null, { timeout: 5000 });
  await page.waitForTimeout(100);
  const seen = await check(200, 'scroll');
  assert(await page.evaluate(() => log.filter(e => e.aborted).length) > 3, '通り過ぎたページは取り消す');
  assert((await page.evaluate(() => log.filter(e => e.aborted).map(e => e.page))).every(n => !seen.some(p => p.page === n && p.visible)), '取り消したのは見えないページだけ');
  console.log('  ok   ページの連続送り');

  // 取り消したページへ戻ると、描き直す。
  await page.evaluate(() => { plan.delay = () => 0; document.querySelector('.viewer-scroll').scrollTop = 0; });
  await settled();
  await check(200, 'back');

  // 3. 文書を替える。
  await page.evaluate(() => { log.length = 0; plan.delay = entry => (entry.doc === 'B' ? 0 : 500); viewer.setDocument(makeDoc('C')); });
  await page.waitForFunction(() => log.length > 0);
  await page.evaluate(() => viewer.setDocument(makeDoc('B')));
  await settled();
  await page.waitForFunction(() => log.every(entry => entry.returned));
  await page.waitForTimeout(100);
  await check(40, 'document');
  assert(await page.evaluate(() => log.filter(e => e.doc === 'C').every(e => e.aborted)));
  console.log('  ok   文書の切り替え');

  // 4. 一時的な失敗と、描けない PDF。
  await page.evaluate(() => { plan.delay = () => 0; plan.fail = new TypeError('Failed to fetch'); viewer.setDocument(makeDoc('A')); });
  await page.waitForFunction(() => /紙面を表示できませんでした/.test(document.querySelector('.viewer-note').textContent));
  assert.equal(await page.locator('.pdf-page').count(), 40, '通信の失敗では紙面のまま');
  await page.evaluate(() => { plan.fail = Object.assign(new Error('x'), { code: 'pdf_unreadable' }); viewer.setDocument(makeDoc('B')); });
  await page.locator('.doc-p', { hasText: 'B の文字' }).waitFor();
  assert.match(await page.locator('.viewer-note').textContent(), /読み取った文字を表示しています/);
  console.log('  ok   描けない PDF の切り替え');

  // 5. 通信役。同時に 5 ページ頼み、1 つを取り消しても、本体を送るのは 1 回。
  const traffic = await page.evaluate(async () => {
    const calls = [];
    let known = false;
    const client = kit.createPageClient(async (path, init) => {
      calls.push(path);
      await new Promise(done => setTimeout(done, 30));
      init.signal?.throwIfAborted();
      if (path.endsWith('session')) { known = true; return Response.json({ ok: true }); }
      return known ? new Response(new Blob(['x'], { type: 'image/png' })) : Response.json({ code: 'pdf_session_not_found' }, { status: 404 });
    });
    const stop = new AbortController();
    const jobs = [1, 2, 3, 4, 5].map(n => client.render({ sha256: 's', rawBytes: new Uint8Array(1), pageNumber: n, destinationWidth: 100, signal: n === 1 ? stop.signal : undefined }));
    setTimeout(() => stop.abort(), 45);
    return { results: (await Promise.allSettled(jobs)).map(r => r.reason?.name || r.value.type), sessions: calls.filter(c => c.endsWith('session')).length };
  });
  assert.deepEqual(traffic, { results: ['AbortError', ...Array(4).fill('image/png')], sessions: 1 });
  console.log('  ok   通信の取り消しと登録');
  assert.deepEqual(errors, []);
  console.log('Test-CanvasRenderRace: PASS');
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
}
