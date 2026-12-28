import assert from 'node:assert/strict';
import {buildReportFiles} from '../js/report-exporter.mjs';
import {loadDocument} from '../js/doc-loaders.mjs';
import {readFileSync} from 'node:fs';
import {writeReportFolder} from '../js/report-folder.mjs';
const word=await loadDocument(new Uint8Array(readFileSync(new URL('fixtures/native-pdf/Word.pdf',import.meta.url))),'決算短信.pdf');
const jpeg=Uint8Array.from([0xff,0xd8,0xff,0xc0,0,11,8,8,0xd9,6,0x40,1,1,0x11,0,0xff,0xd9]);
const {files,folderName}=await buildReportFiles({target:word,references:[{...word,id:'r',fileName:'原文.pdf'}]},{css:''},{renderPageImage:async()=>new Blob([jpeg],{type:'image/jpeg'})});
assert.equal(folderName,'決算短信_校正結果');
// 結果フォルダの上の階層は入口の .cmd と _data だけ。レポート本体は _data の中（#203）。
assert.deepEqual(Array.from(files).filter(f=>!f.name.startsWith('_data/')).map(f=>f.name),['指摘レポートを開く.cmd']);
assert(files.some(f=>f.name==='_data/指摘レポート.html'),'report HTML is inside _data');
assert(!files.some(f=>f.name==='指摘レポート.html'),'report HTML is not at the top');
// HTML は _data の中から自分のフォルダを起点に assets/ を参照する。
const html=new TextDecoder().decode(files.find(f=>f.name==='_data/指摘レポート.html').bytes);
const scripts=[...html.matchAll(/<script src="([^"]+)"/g)].map(m=>m[1]);
assert(!files.some(f=>/pdfjs|pdflib|cmaps|pdf-lib/i.test(f.name)) && !/pdfjs/i.test(html),'no third-party PDF parts');
// 原本の分割ファイルは、名前と書き方を変えない（配布物の検査と「元の PDF を開く」が読む）。
for(const [key,global] of [['target','__PDF_KOSEI_TARGET_PDF_B64_CHUNKS__'],['ref1','__PDF_KOSEI_REF_PDF_B64_CHUNKS_1__']]) {
 const chunks=files.filter(f=>new RegExp('^_data/assets/pdf_chunks/'+key+'_\\d{5}\\.js$').test(f.name));
 assert(chunks.length>1);
 const parts=chunks.map(f=>new TextDecoder().decode(f.bytes).match(/^window\.(\w+)\.push\("([a-zA-Z0-9+/=]+)"\);\n$/));
 assert(parts.every(m=>m[1]===global));
 assert(Buffer.concat(parts.map(m=>Buffer.from(m[2],'base64'))).equals(Buffer.from(word.rawBytes)),key+' keeps the original PDF');
 assert(scripts.includes(`assets/pdf_chunks/${key}_init.js`));
 // file:// でも読めるよう、紙面の画像は fetch ではなく script で読む。
 for(let n=1;n<=word.unitCount;n++) assert(scripts.includes(`assets/page_images/${key}_${String(n).padStart(5,'0')}.js`),`${key} page ${n}`);
}
assert.equal(scripts.length,files.filter(f=>f.name.startsWith('_data/assets/')).length,'every asset is linked');
const serverScript=new TextDecoder().decode(files.find(f=>f.name==='_data/report-server.ps1').bytes);
assert(/^[\x00-\x7f]*$/.test(serverScript),'the server script is saved without a BOM, so it stays ASCII');
assert(serverScript.includes('/api/pdf/session') && serverScript.includes('/api/pdf/render') && serverScript.includes('Windows.Data.Pdf'));
assert(!/TypeDefinition|Add-Type[^\n]*-(?:LiteralPath|Path)\b|MemberDefinition/i.test(serverScript),'nothing is compiled on the user\'s PC');
for(const name of scripts) assert(files.some(f=>f.name==='_data/'+name),'missing '+name);
class Directory {
 constructor(name, fail=false) { this.name=name;this.children=new Map();this.fail=fail; }
 async getDirectoryHandle(name,options={}) {
  if(!this.children.has(name)) {
   if(!options.create) throw Object.assign(new Error('missing'),{name:'NotFoundError'});
   this.children.set(name,new Directory(name,this.fail));
  }
  const value=this.children.get(name);
  if(!(value instanceof Directory)) throw Object.assign(new Error('file'),{name:'TypeMismatchError'});
  return value;
 }
 async getFileHandle(name) {
  return {createWritable:async()=>({write:async bytes=>{if(this.fail)throw Error('write failed');this.children.set(name,bytes);},close:async()=>{},abort:async()=>{}})};
 }
 async removeEntry(name) {this.children.delete(name);}
}
const parent=new Directory('documents');
const first=await writeReportFolder(parent,'結果',files);
assert.equal(first,'結果');
const existing=parent.children.get('結果');
assert.equal(await writeReportFolder(parent,'結果',files),'結果 (2)');
assert.equal(parent.children.get('結果'),existing);
parent.children.set('file',new Uint8Array([1]));
assert.equal(await writeReportFolder(parent,'file',files),'file (2)');
const failure=new Directory('readonly',true);
await assert.rejects(writeReportFolder(failure,'結果',files),/write failed/);
assert.equal(failure.children.size,0,'partial directory removed');
await assert.rejects(writeReportFolder(parent,'結果',[{name:'../escape',bytes:[]}]),/不正/);
assert.deepEqual(Array.from(parent.children.get('結果').children.keys()).sort(),['_data','指摘レポートを開く.cmd'].sort());
const written=parent.children.get('結果').children.get('_data').children.get('指摘レポート.html');
assert.deepEqual(written,files.find(f=>f.name==='_data/指摘レポート.html').bytes);
console.log('PASS ReportFolderLayout');
