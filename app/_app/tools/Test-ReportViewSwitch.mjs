// Test-ReportViewSwitch.mjs — 出力レポートの「チェック対象／日本語原文／並べて比較」の切り替えを実ブラウザで確かめる。
//
//   node tools/Test-ReportViewSwitch.mjs
//
// 26 ページの対象と、27 ページ・2 ページの 2 件の資料を入れたレポートを file:// で開き、キーとボタンで操作する。
// 紙面の画像は文書ごとに色を変えてあり、どの文書のどのページが出ているかを色で見分ける。
import assert from 'node:assert/strict';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDocument } from '../js/doc-loaders.mjs';
import { buildStandaloneReportHtml } from '../js/report-exporter.mjs';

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

const load = (path, name) => loadDocument(new Uint8Array(readFileSync(new URL(path + name, import.meta.url))), name);
const [target, first, second] = await Promise.all([load('../docs/benchmarks/fixtures/', 'aoi-seiki_en_TARGET.pdf'), load('../docs/benchmarks/fixtures/', 'aoi-seiki_ja_REF.pdf'), load('fixtures/native-pdf/', 'Word.pdf')]);
const quoteOn = (doc, page) => doc.units[page - 1].plainText.split('\n').map(line => line.trim()).find(line => line.length > 14 && line.length < 60);
const finding = (id, page, doc, refPage, over) => ({ id, page, severity: 'medium', category: 'text', issue_summary: '確認 ' + id, quote: quoteOn(target, page), review_status: 'open',
  ...(doc ? { reference_file: doc.fileName, reference_page: refPage, reference_quote: quoteOn(doc, refPage) || '交通計画' } : {}), ...over });
const findings = [finding('F1', 3, first, 4), finding('F2', 6), finding('F3', 8, second, 2), finding('F4', 12, first, 20), finding('F5', 13, null, 0, { quote: 'この文書に無い引用です' }),
  { id: 'F6', category: 'omission', severity: 'medium', issue_summary: '訳し漏れ', reference_only: true, reference_file: first.fileName, reference_page: 9, reference_quote: quoteOn(first, 9), review_status: 'open' }];
const COLORS = { [target.fileName]: [200, 40, 40], [first.fileName]: [40, 160, 60], [second.fileName]: [50, 70, 200] };

const temp = mkdtempSync(join(tmpdir(), 'kosei-report-switch-'));
const browser = await launch();
try {
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 820 } })).newPage(), errors = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  // 1 ページごとに、文書の色の地に、ページ番号ぶんだけ明るさを変えた画像を作る。
  const pictures = new Map();
  for (const doc of [target, first, second]) {
    const list = await page.evaluate(([color, count]) => Array.from({ length: count }, (_, i) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 600, height: 849 }), pen = canvas.getContext('2d');
      pen.fillStyle = `rgb(${color})`; pen.fillRect(0, 0, 600, 849);
      pen.fillStyle = '#fff'; for (let bit = 0; bit < 6; bit++) if ((i + 1) >> bit & 1) pen.fillRect(bit * 100, 700, 100, 149);
      return canvas.toDataURL('image/jpeg', 0.95).split(',')[1];
    }), [COLORS[doc.fileName], doc.unitCount]);
    pictures.set(doc, list);
  }
  const html = await buildStandaloneReportHtml({ target, references: [first, second], findings, exportedAt: '2026-12-25T00:00:00.000Z' }, { css: readFileSync(new URL('../css/app.css', import.meta.url), 'utf8') },
    { renderPageImage: async ({ doc, pageNumber }) => new Blob([Buffer.from(pictures.get(doc)[pageNumber - 1], 'base64')], { type: 'image/jpeg' }) });
  assert.doesNotMatch(html, /pdfjs|pdf-lib/i);
  const file = join(temp, 'report.html');
  writeFileSync(file, html);
  await page.goto(pathToFileURL(file).href);

  // その面のまん中に近いページの、文書の色とページ番号を、描かれた画素から読む。
  const read = side => page.evaluate(side => {
    const viewer = document.querySelectorAll('.viewer')[side], room = viewer.querySelector('.viewer-scroll').getBoundingClientRect();
    if (!room.width) return null;
    const sheets = [...viewer.querySelectorAll('.pdf-page')].filter(el => { const r = el.getBoundingClientRect(); return r.bottom > room.top && r.top < room.bottom; });
    return { caption: viewer.querySelector('.viewer-caption').textContent, note: viewer.querySelector('.viewer-note').textContent, place: viewer.querySelector('.pill-place').textContent,
      active: [...viewer.querySelectorAll('.pdf-mark.is-active')].map(el => { const r = el.getBoundingClientRect(); return [el.dataset.mark, Number(el.closest('.pdf-page').dataset.unit), r.top >= room.top && r.bottom <= room.bottom]; }),
      sheets: sheets.map(el => {
        const canvas = el.querySelector('canvas');
        if (!canvas) return [Number(el.dataset.unit), null, 0];
        const at = (x, y) => [...canvas.getContext('2d').getImageData(Math.round(x * canvas.width), Math.round(y * canvas.height), 1, 1).data].slice(0, 3);
        let n = 0;
        for (let bit = 0; bit < 6; bit++) if (Math.min(...at((bit + 0.5) / 6, 0.9)) > 200) n |= 1 << bit;
        return [Number(el.dataset.unit), at(0.5, 0.3), n];
      }) };
  }, side);
  async function shows(side, doc, unit, id, label) {
    const limit = Date.now() + 10000;
    let seen, good = false;
    while (!good && Date.now() < limit) {
      seen = await read(side);
      good = !!seen && seen.caption.includes(doc.fileName) && seen.sheets.some(s => s[0] === unit)
        && seen.sheets.every(([n, color, painted]) => color && painted === n && color.every((v, i) => Math.abs(v - COLORS[doc.fileName][i]) < 16))
        && (!id || seen.active.some(([mark, at, visible]) => mark === id && at === unit && visible));
      if (!good) await page.waitForTimeout(60);
    }
    assert(good, label + ' ' + JSON.stringify(seen));
    return seen;
  }
  const state = () => page.evaluate(() => ({ mode: document.querySelector('.desk').dataset.mode, selected: document.querySelector('.finding.is-selected')?.dataset.id, picker: !document.querySelector('.desk-switch select').hidden }));
  const select = id => page.locator(`.finding[data-id="${id}"] .finding-title`).click();
  const mode = key => page.locator(`[data-mode="${key}"][aria-pressed]`).click();

  await shows(0, target, 1, '', '最初は対象の先頭');
  assert.deepEqual(await state(), { mode: 'target', selected: undefined, picker: false });
  await select('F1');
  await shows(0, target, 3, 'F1', '指摘を選ぶと対象のページへ');
  await page.keyboard.press('r');
  await shows(1, first, 4, 'F1', 'R で 1 件目の資料へ');
  assert.equal((await state()).mode, 'reference');
  assert.equal(await read(0), null, '対象の面は隠れている');
  await page.keyboard.press('r');
  await shows(0, target, 3, 'F1', 'もう一度 R で対象へ');

  await mode('compare');
  await shows(0, target, 3, 'F1', '並べて比較：対象');
  await shows(1, first, 4, 'F1', '並べて比較：資料');
  await select('F3');
  await shows(0, target, 8, 'F3', '次の指摘の対象');
  await shows(1, second, 2, 'F3', '2 件目の資料へ自動で切り替わる');
  assert.equal((await state()).picker, true, '資料が 2 件以上なら選べる');
  await select('F4');
  await shows(1, first, 20, 'F4', '1 件目の資料へ戻る（離れたページ）');
  await shows(0, target, 12, 'F4', '対象も離れたページへ');

  await page.locator('.desk-switch select').selectOption('1');
  await shows(1, second, 1, '', '資料を手で選ぶ');
  await page.locator('.desk-switch select').selectOption('0');
  await shows(1, first, 20, 'F4', '選んだ指摘の資料へ戻すと、その箇所を示す');

  await mode('reference');
  await select('F2');
  await shows(0, target, 6, 'F2', '資料のない指摘では対象に戻る');
  assert.equal((await state()).mode, 'target');
  await select('F5');
  await shows(0, target, 13, '', '位置が分からない指摘はページを出す');
  assert.match((await read(0)).note, /文字の位置を特定できなかった/);
  await select('F6');
  await shows(1, first, 9, 'F6', '原文だけにある指摘は資料を出す');
  assert.equal((await state()).mode, 'reference');
  await select('F1');
  await shows(0, target, 3, 'F1', '対象のある指摘へ戻る');
  assert.equal((await read(0)).note, '', '前の指摘の知らせを持ち越さない');

  // 続けて切り替えても、最後に選んだ文書とページだけが残る。
  await mode('compare');
  for (const id of ['F3', 'F1', 'F4', 'F3', 'F4', 'F1', 'F3']) await page.locator(`.finding[data-id="${id}"] .finding-title`).evaluate(el => el.click());
  await shows(0, target, 8, 'F3', '連続切り替え：対象');
  await shows(1, second, 2, 'F3', '連続切り替え：資料');
  // 紙面の送り。
  await page.locator('.viewer').nth(0).getByRole('button', { name: '次へ' }).click();
  await shows(0, target, 9, '', '次のページへ');
  assert.match((await read(0)).place, /^9 \/ 26$/);

  // 検索欄に打った r は文字のまま。
  await page.locator('input[type=search]').click();
  await page.keyboard.type('r');
  assert.equal((await state()).mode, 'compare');
  assert.equal(await page.locator('.viewer .doc-p').count(), 0, '文字だけの表示に落ちていない');
  assert.deepEqual(errors, []);
  console.log('Test-ReportViewSwitch: PASS');
} finally {
  await browser.close();
  rmSync(temp, { recursive: true, force: true });
}
