// 指摘レポートの書き出し（js/report-exporter.mjs）。結果フォルダの中身・CSV・Markdown・ZIP・HTML への埋め込みを確かめる。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDocument } from '../js/doc-loaders.mjs';
import { buildAnnotatedPdf, buildReportCsv, buildReportData, buildReportFiles, buildReportMarkdown, buildReportZip, buildStandaloneReportHtml, safeFileBase } from '../js/report-exporter.mjs';
import { SUPPORTED_EXTENSIONS } from '../js/engine-controller.mjs';

const assets = { css: 'body{color:#000}' };
const hostile = '</script><script>alert(1)</script>';
const source = {
  version: '96.0', exportedAt: '2026-12-25T00:00:00.000Z',
  target: { id: 't', fileName: '決算短信.docx', format: 'docx', unitCount: 2, unitKind: 'section', units: [{ unitNumber: 1, unitLabel: '第1節', plainText: hostile, blocks: [{ blockId: 'b1', type: 'paragraph', text: hostile }] }] },
  references: [{ id: 'r', fileName: '原文.txt', format: 'txt', unitCount: 1, units: [] }],
  findings: [
    { id: 'F1', page: 1, location_label: '第1節', severity: 'high', category: 'number', category_label: '数値', issue_summary: '合計が一致しません', quote: '=1+1', suggestion: '1,820', reason: '改行\nあり', review_status: 'open' },
    { id: 'F2', page: 2, severity: 'medium', category: 'text', issue_summary: hostile, quote: 'a,b"c', suggestion: '-1,250', review_status: 'resolved' },
  ],
  coverage: { totalUnits: 2, checkedUnitsLocal: 2, checkedUnitsAi: 1, isPartial: true, uncheckedItems: [{ unitNumber: 2, label: '第2節', reason: '上限' }] },
};

const data = buildReportData(source);
assert.equal(data.app_version, '96.0');
assert.deepEqual(data.findings.map(f => [f.no, f.id, f.review_status]), [[1, 'F1', 'open'], [2, 'F2', 'resolved']]);

const csv = buildReportCsv(data);
assert(csv.startsWith('\ufeff番号,'), 'Excel で文字化けしない');
assert(csv.includes("'=1+1") && !/,=1\+1/.test(csv), '数式として動かさない');
assert(csv.includes('"a,b""c"') && csv.includes('"-1,250"'), '区切り文字を含む値を囲み、負の数値はそのまま');

const md = buildReportMarkdown(data);
assert.match(md, /決算短信\.docx/);
assert.match(md, /未検査：/, '調べていない範囲を隠さない');

const { files, folderName } = await buildReportFiles(source, assets);
assert.equal(folderName, '決算短信_校正結果');
const names = files.map(f => f.name), text = name => new TextDecoder().decode(files.find(f => f.name === name).bytes);
assert.deepEqual(names.filter(n => !n.startsWith('_data/')), ['指摘レポートを開く.cmd']);
for (const name of ['指摘レポート.html', '指摘.json', '指摘.csv', '確認状況.json', 'report-server.ps1', 'README_使い方.txt']) assert(names.includes('_data/' + name), name);
assert.deepEqual(JSON.parse(text('_data/確認状況.json')).statuses, { F2: 'resolved' });
assert.equal(JSON.parse(text('_data/指摘.json')).findings.length, 2);

const appIcon = readFileSync(new URL('../index.html', import.meta.url), 'utf8').match(/<link rel="icon" href="([^"]+)">/)[1];
for (const html of [text('_data/指摘レポート.html'), await buildStandaloneReportHtml(source, assets)]) {
  assert(!html.includes(hostile), '文書の中身が HTML として動かない');
  assert.doesNotMatch(html, /__PDF_KOSEI_PDFJS__|pdfjs|pdf-lib|cMapUrl/i, '外部の PDF 部品を含まない');
  assert.match(html, /<meta http-equiv="X-UA-Compatible" content="IE=edge">/);
  assert.doesNotMatch(html, /<script[^>]+src="https?:|<link[^>]+href="https?:/, '外部の部品を読み込まない');
  // 印は HTML の中に持つ。無いと、ブラウザが /favicon.ico を探して 404 になる。
  const icons = html.slice(0, html.indexOf('</head>')).match(/<link[^>]+rel="icon"[^>]*>/g) || [];
  assert.equal(icons.length, 1, 'ファビコンは1つ');
  const href = icons[0].match(/href="([^"]*)"/)[1];
  assert.match(href, /^data:image\/svg\+xml,/, 'ファビコンを外から読み込まない');
  assert.equal(href, appIcon, 'アプリ本体と同じ印');
  assert.doesNotMatch(decodeURIComponent(href).replace("xmlns='http://www.w3.org/2000/svg'", ''), /https?:|url\(|href/, '印の中にも外部の参照がない');
  const embedded = JSON.parse(html.match(/<script type="application\/json" id="report-data">([\s\S]*?)<\/script>/)[1]);
  assert.equal(embedded.findings[1].issue_summary, hostile);
}
// フォルダの HTML を直接開いたときは、入口の .cmd を案内する。
assert.match(text('_data/指摘レポート.html'), /id="report-direct-open-guard"[\s\S]*指摘レポートを開く\.cmd/);

// ZIP は Windows の標準機能で展開でき、日本語名と中身がそのまま戻る。
const zip = await buildReportZip(source, assets), temp = mkdtempSync(join(tmpdir(), 'kosei-report-zip-'));
try {
  assert.equal(zip.fileName, '決算短信_校正結果.zip');
  writeFileSync(join(temp, 'r.zip'), zip.bytes);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', 'Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::ExtractToDirectory($env:KOSEI_ZIP, $env:KOSEI_OUT)'],
    { env: { ...process.env, KOSEI_ZIP: join(temp, 'r.zip'), KOSEI_OUT: join(temp, 'out') } });
  assert.deepEqual(readdirSync(join(temp, 'out')).sort(), ['_data', '指摘レポートを開く.cmd'].sort());
  for (const file of files) assert(Buffer.from(file.bytes).equals(readFileSync(join(temp, 'out', file.name))), file.name);
} finally { rmSync(temp, { recursive: true, force: true }); }

// 指摘が無くても書き出せる（「送る」では 0 件の結果も保存する）。
assert.match(buildReportMarkdown(buildReportData({ target: { fileName: 'a.txt' } })), /指摘事項は見つかりませんでした/);

// ---- PDF：対象と、すべての照合資料の、全ページの紙面を入れる ----
const fixture = name => loadDocument(new Uint8Array(readFileSync(new URL('fixtures/native-pdf/' + name, import.meta.url))), name);
const [hybrid, word, excel] = await Promise.all(['Hybrid.pdf', 'Word.pdf', 'Excel.pdf'].map(fixture));
const pdfSource = {
  version: '96.0', exportedAt: '2026-12-25T00:00:00.000Z', target: word, references: [excel, hybrid],
  findings: [
    { id: 'P1', page: 1, severity: 'high', category: 'text', issue_summary: '用語', quote: '交通計画', suggestion: '運輸計画', review_status: 'open' },
    { id: 'P2', page: 2, severity: 'medium', category: 'text', issue_summary: '場所なし', quote: 'この文書に無い引用', review_status: 'open' },
    { id: 'P3', page: 1, category: 'text', issue_summary: '対象外', quote: '730', review_status: 'ignored' },
    { id: 'P4', category: 'omission', issue_summary: '訳し漏れ', reference_quote: '調査報告', reference_file: 'Excel.pdf', reference_page: 1, review_status: 'open' },
  ],
};
// 幅 2400 と読める、最小の JPEG（Windows の表示倍率が掛かった画像の代わり）。末尾に、どのページかを書いておく。
const jpeg = tag => new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0x0d, 0x42, 0x09, 0x60, 1, 1, 0x11, 0, 0xff, 0xd9]), tag], { type: 'image/jpeg' });
const asked = [];
let active = 0, busiest = 0;
const renderPageImage = async ({ doc, sha256, rawBytes, pageNumber, destinationWidth, format }) => {
  busiest = Math.max(busiest, ++active);
  await new Promise(done => setTimeout(done, 1));
  active--;
  assert.equal(sha256, doc.sha256); assert.equal(rawBytes.length, doc.rawBytes.length);
  asked.push([doc.fileName, pageNumber, destinationWidth, format]);
  return jpeg(doc.fileName + pageNumber);
};
const wanted = [['Word.pdf', 1], ['Word.pdf', 2], ['Excel.pdf', 1], ['Excel.pdf', 2], ['Hybrid.pdf', 1]].map(([name, n]) => [name, n, 1600, 'jpeg']);
const progress = [];
// 埋め込んだ script を実際に動かし、できた画像の表を読む。
const imagesIn = scripts => { const window = {}; for (const code of scripts) new Function('window', code)(window); return window; };
const checkImages = window => {
  const images = window.__PDF_KOSEI_PAGE_IMAGES__;
  assert.deepEqual(Object.keys(images), ['target:1', 'target:2', 'ref1:1', 'ref1:2', 'ref2:1']);
  wanted.forEach(([name, n], i) => {
    const { width, data } = Object.values(images)[i];
    assert.equal(width, 2400, '実際の画像の幅を持つ');
    assert(Buffer.from(data, 'base64').toString('latin1').endsWith(name + n), name + n);
  });
  const original = list => Buffer.concat(list.map(chunk => Buffer.from(chunk, 'base64')));
  assert(original(window.__PDF_KOSEI_TARGET_PDF_B64_CHUNKS__).equals(Buffer.from(word.rawBytes)));
  assert(original(window.__PDF_KOSEI_REF_PDF_B64_CHUNKS_1__).equals(Buffer.from(excel.rawBytes)));
  assert(original(window.__PDF_KOSEI_REF_PDF_B64_CHUNKS_2__).equals(Buffer.from(hybrid.rawBytes)));
};
const single = await buildStandaloneReportHtml(pdfSource, assets, { renderPageImage, onProgress: (done, total) => progress.push([done, total]) });
assert.deepEqual(asked, wanted, '対象と全資料の全ページを、幅 1600 の JPEG で頼む');
assert.equal(busiest, 1, '1 ページずつ順に頼む');
assert.deepEqual(progress, [1, 2, 3, 4, 5].map(n => [n, 5]));
assert.doesNotMatch(single, /__PDF_KOSEI_PDFJS__|pdfjs|pdf-lib|cMapUrl/i);
assert.match(single, /const createNativePdfEngine = function createNativePdfEngine\(\)/, '自作の PDF 部品を持つ');
checkImages(imagesIn([...single.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1])));

const folder = await buildReportFiles(pdfSource, assets, { renderPageImage });
const folderText = name => new TextDecoder().decode(folder.files.find(f => f.name === name).bytes);
const linked = [...folderText('_data/指摘レポート.html').matchAll(/<script src="([^"]+)"/g)].map(m => m[1]);
assert.equal(linked.filter(name => name.startsWith('assets/page_images/')).length, 5);
checkImages(imagesIn(linked.map(name => folderText('_data/' + name))));

// 1 ページでも用意できなければ、書き出し全体をやめる（対象・2 件目の資料の最後のページ、どちらでも）。
for (const [name, n, bad] of [
  ['Word.pdf', 2, () => { throw new TypeError('Failed to fetch'); }],
  ['Hybrid.pdf', 1, () => { throw Object.assign(new Error('HTTP 500'), { status: 500 }); }],
  ['Excel.pdf', 1, () => { throw Object.assign(new Error('PDFを開けませんでした。'), { code: 'pdf_unreadable' }); }],
  ['Excel.pdf', 2, () => new Blob([])],
  ['Excel.pdf', 2, () => new Blob(['<html>'], { type: 'image/jpeg' })],
]) {
  const broken = async page => (page.doc.fileName === name && page.pageNumber === n ? bad() : renderPageImage(page));
  for (const build of [buildStandaloneReportHtml, buildReportFiles, buildReportZip]) {
    await assert.rejects(build(pdfSource, assets, { renderPageImage: broken }), error => error.message.includes(`「${name}」の${n}ページ`) && !!error.cause, `${build.name} ${name} ${n}`);
  }
}
// 暗号化されていて描けないと分かっている PDF だけは、画像なしで残りを書き出す。通信の失敗なら、暗号化でも止める。
const locked = { ...excel, pdfContext: { ...excel.pdfContext, isEncrypted: true } }, lockedSource = { ...pdfSource, references: [locked, hybrid] };
const refuse = error => async doc => { if (doc === locked) throw error; return doc.pdfContext; };
const partial = await buildStandaloneReportHtml(lockedSource, assets, { renderPageImage, getPdf: refuse(Object.assign(new Error('x'), { code: 'pdf_unreadable' })) });
const docsIn = html => JSON.parse(html.match(/id="report-documents">([\s\S]*?)<\/script>/)[1]);
assert.deepEqual([docsIn(partial).target.pageImages, ...docsIn(partial).references.map(d => d.pageImages)], [2, 0, 1]);
await assert.rejects(buildStandaloneReportHtml(lockedSource, assets, { renderPageImage, getPdf: refuse(new TypeError('Failed to fetch')) }), /Excel\.pdf/);
// 画像を渡さない呼び方（この検査のような単体の利用）は、画像なしの HTML になる。
assert.equal(docsIn(await buildStandaloneReportHtml(pdfSource, assets)).target.pageImages, 0);

// 注釈付き PDF。原本の後ろに書き足し、対象ページのない指摘は数えて知らせる。
const annotated = await buildAnnotatedPdf(pdfSource, word.pdfContext);
assert.deepEqual({ ...annotated, bytes: 0 }, { bytes: 0, located: 1, notes: 1, skipped: 1, rasterized: false });
assert(Buffer.from(annotated.bytes.subarray(0, word.rawBytes.length)).equals(Buffer.from(word.rawBytes)), '原本を変えずに書き足す');
assert.equal((await loadDocument(annotated.bytes, 'annotated.pdf')).units[0].plainText, word.units[0].plainText);
const added = Buffer.from(annotated.bytes.subarray(word.rawBytes.length)).toString('latin1');
const hexText = text => [...text].map(c => c.charCodeAt(0).toString(16).padStart(4, '0')).join('');
assert(added.includes(hexText('1. 用語\n修正案：運輸計画')) && added.includes(hexText('要修正・text')), '番号・概要・修正案・重要度を書く');
assert(!added.includes(hexText('対象外')), '対象外にした指摘は書かない');

const wrong = SUPPORTED_EXTENSIONS.filter(ext => safeFileBase('資料' + ext) !== '資料');
// 表示上の名前だけの問題なので、失敗にはせず知らせる（結果フォルダの名前は「送る」では PowerShell 側が決める）。
if (wrong.length) console.log('  note レポート名に元の拡張子が残る形式: ' + wrong.join(', '));
console.log('Test-ReportExporter: PASS');
