import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadDocument } from '../js/doc-loaders.mjs';
import { createReviewKit } from '../js/report-exporter.mjs';
import { createNativePdfEngine, buildNativeAnnotatedPdf, openNativePdfDocument } from '../js/native-pdf.mjs';

const fixtures = new URL('fixtures/native-pdf/',import.meta.url);
const existing = new URL('../docs/benchmarks/fixtures/',import.meta.url);
const baseline = JSON.parse(readFileSync(new URL('pdfjs-baseline.json',fixtures)));
const gold = JSON.parse(readFileSync(new URL('gold-long.json',existing)));
const kit = createReviewKit();
const standalone = new Function('return (' + createNativePdfEngine.toString() + ')()')();
const norm = s => s.replace(/\s+/g,' ').trim();
const compact = s => s.normalize('NFKC').toLowerCase().replace(/[\s,]/g,'');
const names = [fixtures,existing].flatMap(root=>readdirSync(root).filter(n=>n.endsWith('.pdf')));
assert.deepEqual(names.sort(),Object.keys(baseline).sort());
assert.equal(names.length,10);
let hits=0, pages=0, tables=0, minIoU=1, maxX=0, maxY=0;
const rendering=[];
function compare(doc, expected) {
  assert.equal(doc.unitCount,expected.count);
  assert.equal(doc.units.length,expected.pages.length);
  assert.deepEqual(doc.uncheckedReasons,[]);
  doc.units.forEach((unit,i)=>{
    const p = expected.pages[i], label = doc.fileName+' page '+(i+1);
    assert.equal(norm(unit.plainText),p.plain,label);
    assert.equal(norm(unit.checkText),p.check,label);
    assert.deepEqual(unit.blocks.filter(b=>b.table).map(b=>b.table.rows.map(r=>r.map(c=>norm(c.text)))),p.tables,label);
  });
}
function checkBox(a,b) {
  const diff=a.map((x,i)=>Math.abs(x-b[i]));
  maxX=Math.max(maxX,diff[0],diff[2]);
  maxY=Math.max(maxY,diff[1],diff[3]);
  const area=r=>(r[2]-r[0])*(r[3]-r[1]);
  const intersection=[0,1].reduce((v,i)=>v*Math.max(0,Math.min(a[i+2],b[i+2])-Math.max(a[i],b[i])),1);
  const iou=intersection/(area(a)+area(b)-intersection);
  minIoU=Math.min(minIoU,iou);
  assert.ok(maxX<=12 && maxY<=6 && iou>=.5,JSON.stringify({a,b,iou}));
}
for (const n of names) {
  const bytes=new Uint8Array(readFileSync(new URL(n,n.startsWith('aoi-')?existing:fixtures)));
  const raw=Buffer.from(bytes).toString('latin1').replaceAll('\x00','');
  const producer=/\/Producer\s*\(([^)]*)/.exec(raw)?.[1] || '';
  if (['Word.pdf','Excel.pdf','PowerPoint.pdf','Edge.pdf'].includes(n))
    assert.ok(producer.includes(n==='Edge.pdf'?'Skia':n.split('.')[0]),n);
  if (['Hybrid.pdf','Stream.pdf'].includes(n)) {
    for (const re of [/\/Type\s*\/XRef\b/,/\/Type\s*\/ObjStm\b/,/\/Rotate\s+90\b/,/\/Predictor\s+12/]) assert.match(raw,re);
    assert.equal(/\/XRefStm\b/.test(raw),n==='Hybrid.pdf');
    const pos=Number(/startxref\s+(\d+)/.exec(raw.slice(raw.lastIndexOf('startxref')))[1]);
    assert.equal(Buffer.from(bytes).toString('latin1',pos,pos+4)==='xref',n==='Hybrid.pdf');
  }
  const expected=baseline[n], doc=await loadDocument(bytes,n);
  assert.equal(doc.sha256,expected.sha256);
  compare(doc,expected);
  pages+=doc.unitCount; tables+=doc.tableCount;
  if (n===gold.target_pdf) {
    const texts=doc.units.map(u=>compact(u.plainText)), all=texts.join('');
    assert.equal(gold.packets[0].planted.length,129);
    for (const g of gold.packets[0].planted) {
      const q=compact(g.quote);
      assert.ok(texts[g.page-1].includes(q),g.id);
      assert.equal(all.indexOf(q),all.lastIndexOf(q),g.id);
      for (const a of g.alt || []) assert.ok(texts[a.page-1].includes(compact(a.quote)),g.id);
    }
  }
  assert.ok(expected.hits.length>=3);
  const items=[];
  for (const {page,quote,boxes} of expected.hits) {
    const actual=await kit.locateInPdf(doc.pdfContext,page,quote);
    assert.ok(boxes.length>0);
    assert.equal(actual.length,boxes.length,n+' '+quote);
    actual.forEach((a,i)=>checkBox(a,boxes[i]));
    items.push({pageNumber:page,no:++hits,rects:actual,color:[.95,.7,.3],title:'検査',contents:quote});
  }
  items.push({...items[0],no:999,rects:[]});
  const out=await buildNativeAnnotatedPdf(bytes,{items});
  assert.equal(out.located,items.length-1);
  assert.equal(out.notes,1);
  assert.equal(out.rasterized,false);
  assert.deepEqual(out.bytes.subarray(0,bytes.length),bytes);
  const update=Buffer.from(out.bytes.subarray(bytes.length)).toString('latin1');
  for (const re of [/\/Annots \[/,/\/Subtype \/Highlight/,/\/Subtype \/Text/,/\/IRT /,/\/Prev /,/\/BM \/Multiply/,/\/T <feff/]) assert.match(update,re);
  compare(await loadDocument(out.bytes,n),expected);
  const embedded=await standalone.openPdfDocument(out.bytes);
  assert.equal(embedded.numPages,doc.unitCount);
  assert.ok((await (await embedded.getPage(1)).getTextContent()).items.length);
  rendering.push(doc.unitCount+' '+Buffer.from(out.bytes).toString('base64'));
  console.log(n,producer,doc.unitCount,doc.tableCount,'XRefStm',/\/XRefStm\b/.test(raw),'ObjStm',/\/Type\s*\/ObjStm/.test(raw));
}
assert.ok(hits>=24);

function special(kind, font, show='<0041> Tj') {
  const content='BT /F 10 Tf 20 200 Td '+show+' ET';
  const cmap='1 begincodespacerange\n<00> <FF>\nendcodespacerange\n1 beginbfchar\n<41> <65E5>\nendbfchar';
  const objects=['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F 5 0 R >> >> /Contents 4 0 R >>',
    '<< /Length '+content.length+(kind==='filter'?' /Filter /LZWDecode':'')+' >>\nstream\n'+content+'\nendstream',
    '<< /Type /Font /Subtype '+(font || '/Type0 /Encoding /Identity-H /DescendantFonts [6 0 R]')+' >>',
    font ? '<< /Length '+cmap.length+' >>\nstream\n'+cmap+'\nendstream' : '<< /Type /Font /Subtype /CIDFontType2 /DW 1000 >>',
    '<< /Filter /Standard /V 2 /R 3 >>'];
  let s='%PDF-1.5\n', xref='xref\n0 8\n0000000000 65535 f \n';
  objects.forEach((obj,i)=>{
    xref+=String(s.length).padStart(10,'0')+' 00000 n \n';
    s+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  });
  return new TextEncoder().encode(s+xref+'trailer\n<< /Size 8 /Root 1 0 R '+(kind==='encrypted'?'/Encrypt 7 0 R':'')+' >>\nstartxref\n'+s.length+'\n%%EOF');
}
for (const [kind,re] of [['encrypted',/暗号化/],['filter',/LZWDecode/],['identity',/ToUnicode/]]) {
  const doc=await loadDocument(special(kind),'special.pdf');
  assert.equal(doc.pdfContext.isEncrypted,kind==='encrypted');
  assert.match(doc.uncheckedReasons[0].reason,re);
  assert.equal(doc.units[0].isImageOnly,false);
  assert.deepEqual((await (await doc.pdfContext.getPage(1)).getTextContent()).items,[]);
}

const subset='/TrueType /BaseFont /ABCDEF+CustomFont';
for (const [font,show] of [
  [subset,'<2122232425> Tj'],
  ['/Type3 /Encoding << /Differences [1 /g1 /g2 /g3] >>','[<010203>] TJ'],
  ['/Type3 /Encoding << /Differences [1 /g1 /g2 /g3] >>','[<414243>] TJ'],
  ['/Type1 /BaseFont /ABCDEF+Custom /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /G41 /G42] >>',"<4142> '"],
  [subset+' /ToUnicode 6 0 R','0 0 <4142> "'],
  ['/Type1 /BaseFont /ABCDEF+Helvetica','(AB) Tj'],
  ['/Type1 /BaseFont /Symbol','(AB) Tj'],
  ['/Type1 /BaseFont /Helvetica /FontDescriptor << /Flags 4 >>','(AB) Tj'],
  ['/Type3 /BaseFont /Helvetica','(AB) Tj'],
  [subset+' /Encoding /MacExpertEncoding','(AB) Tj'],
  [subset+' /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /uniD800] >>','(A) Tj'],
  [subset+' /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /u110000] >>','(A) Tj'],
  [subset+' /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /.notdef] >>','(A) Tj'],
]) {
  const bytes=special('simple',font,show);
  const native=await openNativePdfDocument(bytes), page=await native.getPage(1);
  assert.deepEqual((await page.getTextContent()).items,[],font);
  assert.match(page.extractionWarning,/未検査/,font);
  const doc=await loadDocument(bytes,'simple.pdf');
  assert.equal(doc.units[0].plainText,'',font);
  assert.equal(doc.units[0].checkText,'',font);
  assert.equal(doc.uncheckedReasons[0].reason,page.extractionWarning,font);
}
for (const [font,expected] of [
  ['/Type1 /BaseFont /Helvetica','AB'],
  [subset+' /ToUnicode 6 0 R /Encoding /WinAnsiEncoding','日B'],
  [subset+' /Encoding << /BaseEncoding /MacRomanEncoding /Differences [65 /eacute 67 /unknown] >>','éB'],
]) {
  const page=await (await standalone.openPdfDocument(special('simple',font,'(AB) Tj'))).getPage(1);
  assert.equal((await page.getTextContent()).items.map(item=>item.str).join(''),expected,font);
  assert.equal(page.extractionWarning,'',font);
}

// Exercise inheritance, chained filters, nested resources and existing indirect annotations.
function ascii85(data) {
  let result='';
  for (let i=0;i<data.length;i+=4) {
    let n=0, word='';
    for (let j=0;j<4;j++) n=n*256+(data[i+j]||0);
    for (let j=0;j<5;j++) { word=String.fromCharCode(33+n%85)+word; n=Math.floor(n/85); }
    result+=word.slice(0,Math.min(5,data.length-i+1));
  }
  return result+'~>';
}
async function streamsTest() {
  const text='BT /F 12 Tf 20 40 Td (ABC) Tj ET';
  const delta=Uint8Array.from(text,(ch,i)=>(ch.charCodeAt(0)-(text.charCodeAt(i-1)||0))&255);
  const packed=await new Response(new Blob([delta]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer();
  const encoded=ascii85(new Uint8Array(packed));
  const stream=(dict,s)=>'<< '+dict+' /Length '+s.length+' >>\nstream\n'+s+'\nendstream';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] /Rotate 270 /CropBox [10 20 290 380] /MediaBox [0 0 300 400] /Resources << /XObject << /Form 5 0 R /Image 6 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /Contents [4 0 R 7 0 R] /Annots 8 0 R >>',
    stream('/Filter /ASCIIHexDecode',Buffer.from('q 1 0 0 1 5 6 cm /Form Do Q').toString('hex')+'>'),
    stream('/Subtype /Form /BBox [0 0 200 200] /Matrix [1 0 0 1 3 4] /Resources << /Font << /F 10 0 R >> >> /Filter [/ASCII85Decode /FlateDecode] /DecodeParms [null << /Predictor 2 /Columns '+text.length+' >>]',encoded),
    stream('/Subtype /Image /Filter /DCTDecode',''),
    stream('','/Image Do'),
    '[9 0 R]',
    '<< /Type /Annot /Subtype /Text /Rect [50 50 70 70] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [65 /uni65E5 /u1F600 /C] >> >>',
  ];
  let s='%PDF-1.5\n', xref='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  objects.forEach((obj,i)=>{
    xref+=String(s.length).padStart(10,'0')+' 00000 n \n';
    s+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  });
  const source=new TextEncoder().encode(s+xref+'trailer\n<< /Size 11 /Root 1 0 R >>\nstartxref\n'+s.length+'\n%%EOF');
  const plan={items:[{no:1,pageNumber:1,rects:[],color:[1,0,0],title:'注釈',contents:'確認'}]};
  const first=await standalone.buildAnnotatedPdf(source,plan);
  const second=await standalone.buildAnnotatedPdf(first.bytes,plan);
  assert.match(Buffer.from(second.bytes.subarray(first.bytes.length)).toString('latin1'),/\/Annots \[9 0 R \d+ 0 R \d+ 0 R\]/);
  const doc=await standalone.openPdfDocument(second.bytes);
  const page=await doc.getPage(1);
  assert.deepEqual(page.getViewport({scale:2}).convertToViewportPoint(20,40),[680,540]);
  const content=await page.getTextContent();
  assert.equal(page.extractionWarning,'');
  assert.equal(page.hasImages,true);
  assert.equal(content.items[0].str,'日😀C');
  assert.deepEqual(content.items[0].transform,[12,0,0,12,28,50]);
}
await streamsTest();

// Pipe synthetic documents directly to Windows PowerShell, without writing PDFs to disk.
const script=`
$ErrorActionPreference='Stop'
. ./src/PdfRenderer.ps1
$count=0
try {
  while ($line=[Console]::ReadLine()) {
    $parts=$line.Split(' ')
    $info=Register-KoseiPdfSession ([Convert]::FromBase64String($parts[1]))
    if ($info.pageCount -ne [int]$parts[0]) { throw 'page count' }
    for ($i=1;$i -le $info.pageCount;$i++) {
      $image=Invoke-KoseiPdfPageRender $info.sha256 $i 128
      if ([BitConverter]::ToString($image,0,8) -ne '89-50-4E-47-0D-0A-1A-0A') { throw 'PNG' }
      $count++
    }
  }
  [Console]::WriteLine($count)
} finally { Clear-KoseiPdfSessions }
`;
const result=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
  {cwd:fileURLToPath(new URL('../',import.meta.url)),input:rendering.join('\n')+'\n',encoding:'utf8',windowsHide:true,timeout:150000});
assert.ifError(result.error);
assert.equal(result.status,0,result.stderr);
assert.equal(Number(result.stdout.trim()),pages);
console.log('Native PDF parity PASS',{pages,tables,hits,minIoU,maxX,maxY});
