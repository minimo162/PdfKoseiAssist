import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const start = html.indexOf('    async function buildHtmlReportOutput(');
const end = html.indexOf('    async function exportAnnotatedPdf(', start);
const context = vm.createContext({ originalPdfBytes: new Uint8Array([1]), findings: [], originalFileName: 'sample.pdf', referenceList: [],
  buildReportDataWithHighlights: async () => ({findings: [], highlight_error_count: 0}), safeFileBase: () => 'sample',
  reportCsvText: () => '', setImportStatus() {}, buildHtmlReportFiles: async () => [], buildZip: () => new Uint8Array([80,75,3,4]),
  currentAppVersion: () => '95.5', els: {}, showToast() {}, downloadBlob() { throw new Error('unexpected download'); }, console });
vm.runInContext(html.slice(start,end),context);
await assert.rejects(vm.runInContext('buildHtmlReportZipBytes()',context), /Copilot/);
const result = await vm.runInContext('buildHtmlReportZipBytes({allowEmpty:true})',context);
assert.equal(result.zipBytes[0],80);
assert.equal(result.findings,0);
assert.equal(result.excluded,0);
await vm.runInContext('exportHtmlReportZip()',context); // zero findings never downloads
context.buildReportDataWithHighlights = async () => ({findings:[{}, {excluded_reason:'quote-not-found'}],highlight_error_count:1});
const mixed = await vm.runInContext('buildHtmlReportZipBytes({allowEmpty:true})',context);
assert.equal(mixed.findings,1); assert.equal(mixed.excluded,1);
// 書き出す app_version は配信中の VERSION を使う（直書きの古い版名にしない）。
assert.match(html.slice(start,end), /data\.app_version = currentAppVersion\(\);/);
assert(!html.includes('app_version: "v93-copilot-text-first-no-fallback"'), 'buildReportData must not hard-code an old version');
context.findings=[{}];
let chosen=0, downloads=0, saved=0;
context.window={showDirectoryPicker:async()=>{chosen++;throw Object.assign(Error('cancel'),{name:'AbortError'});}};
context.navigator={};context.downloadBlob=()=>downloads++;
context.writeReportFolder=async()=>{saved++;return 'sample_校正結果';};
await vm.runInContext('exportHtmlReportZip()',context);
assert.equal(chosen,1);assert.equal(saved,0);assert.equal(downloads,0);
context.window.showDirectoryPicker=async options=>{assert.equal(options.mode,'readwrite');return {name:'Documents'};};
await vm.runInContext('exportHtmlReportZip()',context);
assert.equal(saved,1);assert.equal(downloads,0);
delete context.window.showDirectoryPicker;
await vm.runInContext('exportHtmlReportZip()',context);
assert.equal(downloads,1);
console.log('PASS DropReportExport');
