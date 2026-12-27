// 指摘レポートの書き出し（js/report-exporter.mjs）。結果フォルダの中身・CSV・Markdown・ZIP・HTML への埋め込みを確かめる。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReportCsv, buildReportData, buildReportFiles, buildReportMarkdown, buildReportZip, buildStandaloneReportHtml, safeFileBase } from '../js/report-exporter.mjs';
import { SUPPORTED_EXTENSIONS } from '../js/engine-controller.mjs';

const assets = { css: 'body{color:#000}', pdfPayload: async () => 'window.__PDF_KOSEI_PDFJS__={};' };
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

const wrong = SUPPORTED_EXTENSIONS.filter(ext => safeFileBase('資料' + ext) !== '資料');
// 表示上の名前だけの問題なので、失敗にはせず知らせる（結果フォルダの名前は「送る」では PowerShell 側が決める）。
if (wrong.length) console.log('  note レポート名に元の拡張子が残る形式: ' + wrong.join(', '));
console.log('Test-ReportExporter: PASS');
