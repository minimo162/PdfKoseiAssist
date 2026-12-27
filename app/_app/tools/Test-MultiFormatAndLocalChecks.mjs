// 5形式（PDF・Word・Excel・PowerPoint・貼り付けテキスト）の合成文書を実行時に組み立てて読み込み、
// 検算の誤りを必ず見つけ、正しい文書では何も指摘しないことを確かめる。実文書は使わない。
import assert from 'node:assert/strict';
import { deflateRawSync, crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadDocument, loadPastedText, normalizeCjkVariants, parseNumericText, detectLanguage, SUPPORTED_EXTENSIONS } from '../js/doc-loaders.mjs';
import { runLocalChecks } from '../js/local-checks.mjs';

// ---- 合成文書の組み立て（Test-FailClosedMaskingAllFormats.mjs からも使う） ---------------------
const encoder = new TextEncoder();
const xmlText = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export function makeZip(files) {
  const local = [], central = [];
  let offset = 0;
  Object.entries(files).forEach(([name, content], index) => {
    const nameBytes = encoder.encode(name), raw = typeof content === 'string' ? encoder.encode(content) : content;
    const stored = index % 3 === 2, body = stored ? raw : deflateRawSync(raw);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x800, 6); head.writeUInt16LE(stored ? 0 : 8, 8); head.writeUInt32LE(crc32(raw), 14); head.writeUInt32LE(body.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46); entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(0x800, 8); entry.writeUInt16LE(stored ? 0 : 8, 10); entry.writeUInt32LE(crc32(raw), 16); entry.writeUInt32LE(body.length, 20); entry.writeUInt32LE(raw.length, 24); entry.writeUInt16LE(nameBytes.length, 28); entry.writeUInt32LE(offset, 42);
    local.push(head, nameBytes, body); central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + body.length;
  });
  const directory = Buffer.concat(central), end = Buffer.alloc(22), count = Object.keys(files).length;
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...local, directory, end]));
}
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relsXml = items => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

/** blocks: 文字列（段落）/ { heading } / { rows, spans } / { xml }。 */
export function makeDocx(blocks, { header = '', footer = '', footnote = '' } = {}) {
  const run = text => `<w:r><w:t xml:space="preserve">${xmlText(text)}</w:t></w:r>`;
  const paragraph = (text, style = '') => `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}${run(text)}</w:p>`;
  const body = blocks.map(block => {
    if (typeof block === 'string') return paragraph(block);
    if (block.heading) return paragraph(block.heading, 'H1');
    if (block.xml) return block.xml;
    return `<w:tbl>${block.rows.map(row => `<w:tr>${row.map(cell => (typeof cell === 'object' ? `<w:tc><w:tcPr>${cell.span ? `<w:gridSpan w:val="${cell.span}"/>` : ''}${cell.merge ? `<w:vMerge${cell.merge === 'restart' ? ' w:val="restart"' : ''}/>` : ''}</w:tcPr>${paragraph(cell.text || '')}</w:tc>` : `<w:tc>${paragraph(cell)}</w:tc>`)).join('')}</w:tr>`).join('')}</w:tbl>`;
  }).join('') + (footnote ? '<w:p><w:r><w:t>脚注を参照</w:t></w:r><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' : '');
  const ns = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="${REL}"`;
  return makeZip({
    '_rels/.rels': relsXml([['rId1', 'officeDocument', 'word/document.xml']]),
    'word/_rels/document.xml.rels': relsXml([['rId1', 'styles', 'styles.xml'], ['rId2', 'header', 'header1.xml'], ['rId3', 'footer', 'footer1.xml'], ['rId4', 'footnotes', 'footnotes.xml']]),
    'word/document.xml': `${XML}<w:document ${ns}><w:body>${body}<w:sectPr/></w:body></w:document>`,
    'word/styles.xml': `${XML}<w:styles ${ns}><w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/></w:style></w:styles>`,
    'word/header1.xml': `${XML}<w:hdr ${ns}>${header ? paragraph(header) : ''}</w:hdr>`,
    'word/footer1.xml': `${XML}<w:ftr ${ns}>${footer ? paragraph(footer) : ''}</w:ftr>`,
    'word/footnotes.xml': `${XML}<w:footnotes ${ns}><w:footnote w:type="separator" w:id="0"><w:p/></w:footnote><w:footnote w:id="2">${paragraph(footnote)}</w:footnote></w:footnotes>`,
  });
}
/** sheets: [{ name, rows: [[文字列 | 数値 | { v, f, s }]], header, state }]。s: 0 標準 / 1 桁区切り / 2 日付 / 3 百分率 / 4 日付（曜日つき）。 */
export function makeXlsx(sheets) {
  const letter = col => String.fromCharCode(65 + col);
  const cellXml = (cell, r, c) => {
    if (cell === null || cell === undefined || cell === '') return '';
    const ref = `${letter(c)}${r + 1}`;
    if (typeof cell === 'string') return `<c r="${ref}" t="inlineStr"><is><t>${xmlText(cell)}</t></is></c>`;
    const item = typeof cell === 'number' ? { v: cell, s: 1 } : cell;
    return `<c r="${ref}" s="${item.s ?? 1}">${item.f ? `<f>${xmlText(item.f)}</f>` : ''}<v>${item.v}</v></c>`;
  };
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const files = {
    '_rels/.rels': relsXml([['rId1', 'officeDocument', 'xl/workbook.xml']]),
    'xl/workbook.xml': `${XML}<workbook ${main} xmlns:r="${REL}"><sheets>${sheets.map((sheet, i) => `<sheet name="${xmlText(sheet.name)}" sheetId="${i + 1}"${sheet.state ? ` state="${sheet.state}"` : ''} r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': relsXml([...sheets.map((_, i) => [`rId${i + 1}`, 'worksheet', `worksheets/sheet${i + 1}.xml`]), ['rId90', 'styles', 'styles.xml']]),
    'xl/styles.xml': `${XML}<styleSheet ${main}><numFmts count="1"><numFmt numFmtId="170" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/></numFmts><cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="3"/><xf numFmtId="170"/><xf numFmtId="10"/></cellXfs></styleSheet>`,
  };
  sheets.forEach((sheet, i) => {
    files[`xl/worksheets/sheet${i + 1}.xml`] = `${XML}<worksheet ${main}><sheetData>${sheet.rows.map((row, r) => `<row r="${r + 1}">${row.map((cell, c) => cellXml(cell, r, c)).join('')}</row>`).join('')}</sheetData>${sheet.header ? `<headerFooter><oddHeader>${xmlText(sheet.header)}</oddHeader></headerFooter>` : ''}</worksheet>`;
  });
  return makeZip(files);
}
/** slides: [{ title, texts, rows, notes }] */
export function makePptx(slides) {
  const ns = `xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${REL}"`;
  const shape = (text, type = 'body') => `<p:sp><p:nvSpPr><p:nvPr><p:ph type="${type}"/></p:nvPr></p:nvSpPr><p:txBody>${String(text).split('\n').map(line => `<a:p><a:r><a:t>${xmlText(line)}</a:t></a:r></a:p>`).join('')}</p:txBody></p:sp>`;
  const files = {
    '_rels/.rels': relsXml([['rId1', 'officeDocument', 'ppt/presentation.xml']]),
    'ppt/presentation.xml': `${XML}<p:presentation ${ns}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    // ファイル名の番号と並び順が違っていても、スライドの順に読む。
    'ppt/_rels/presentation.xml.rels': relsXml(slides.map((_, i) => [`rId${i + 1}`, 'slide', `slides/slide${slides.length - i}.xml`])),
  };
  slides.forEach((slide, i) => {
    const n = slides.length - i;
    const table = slide.rows ? `<p:graphicFrame><a:graphic><a:graphicData><a:tbl>${slide.rows.map(row => `<a:tr>${row.map(cell => `<a:tc><a:txBody><a:p><a:r><a:t>${xmlText(cell)}</a:t></a:r></a:p></a:txBody></a:tc>`).join('')}</a:tr>`).join('')}</a:tbl></a:graphicData></a:graphic></p:graphicFrame>` : '';
    files[`ppt/slides/slide${n}.xml`] = `${XML}<p:sld ${ns}><p:cSld><p:spTree>${slide.title ? shape(slide.title, 'title') : ''}${(slide.texts || []).map(text => shape(text)).join('')}${table}</p:spTree></p:cSld></p:sld>`;
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = relsXml(slide.notes ? [['rId1', 'notesSlide', `../notesSlides/notesSlide${n}.xml`]] : []);
    if (slide.notes) files[`ppt/notesSlides/notesSlide${n}.xml`] = `${XML}<p:notes ${ns}><p:cSld><p:spTree>${shape(slide.notes)}${shape(String(i + 1), 'sldNum')}</p:spTree></p:cSld></p:notes>`;
  });
  return makeZip(files);
}
/** pages: [[{ x, y, text, size }]]。日本語は同梱の CMap で読める非埋め込みフォントとして書く。 */
// readAs: 文字を取り出したときに別の文字になる PDF を作る（{ 月: '⽉' } など。Windows の印刷で作った PDF の再現）。
export function makePdf(pages, { readAs = null } = {}) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiKakuGo-W5 /Encoding /UniJIS-UTF16-H /DescendantFonts [4 0 R] >>',
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiKakuGo-W5 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /DW 1000 /W [1 [278 299 353 614 614 721 735 216 323 323 449 529 219 306 219 453 614 614 614 614 614 614 614 614 614 614 219 219 529 529 529 486 744 646 604 617 681 567 537 647 738 320 433 637 566 904 710 716 605 716 623 517 601 690 668 990 681 634 578 316 614 316 529 500 387 509 566 478 565 503 337 549 580 275 266 544 276 854 579 550 578 566 410 444 340 575 512 760 503 529 453 326 380 326 387]] /FontDescriptor 5 0 R >>',
    '<< /Type /FontDescriptor /FontName /HeiseiKakuGo-W5 /Flags 4 /FontBBox [-92 -250 1010 922] /ItalicAngle 0 /Ascent 752 /Descent -221 /CapHeight 737 /StemV 114 >>'];
  const kids = [];
  for (const items of pages) {
    const hex = text => [...text].map(ch => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');
    const stream = items.map(item => `BT /F1 ${item.size || 10} Tf 1 0 0 1 ${item.x} ${item.y} Tm <${hex(item.text)}> Tj ET`).join('\n');
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length} 0 R >>`);
    kids.push(`${objects.length} 0 R`);
  }
  if (readAs) {
    const code = ch => ch.charCodeAt(0).toString(16).padStart(4, '0'), used = [...new Set(pages.flat().map(item => item.text).join(''))];
    const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /T def /CMapType 2 def\n1 begincodespacerange <0000> <ffff> endcodespacerange\n${used.map(ch => `1 beginbfchar <${code(ch)}> <${code(readAs[ch] || ch)}> endbfchar`).join('\n')}\nendcmap end end`;
    objects.push(`<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`);
    objects[2] = objects[2].replace(/ >>$/, ` /ToUnicode ${objects.length} 0 R >>`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj\n${body}\nendobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return encoder.encode(out);
}
const widthOf = (text, size) => [...text].reduce((n, ch) => n + (ch.charCodeAt(0) < 256 ? 0.58 : 1), 0) * size;
/** 段落と表を上から順に置いた1ページ分の部品。数値の列は右寄せにする。 */
export function pdfPage(blocks, { header = '', footer = '' } = {}) {
  const items = [];
  let y = 780;
  if (header) items.push({ x: 50, y: 815, text: header, size: 8 });
  for (const block of blocks) {
    if (typeof block === 'string') {
      const size = 10, limit = 46;
      const chars = [...block], latin = /^[\x00-\x7f¥]*$/.test(block);
      if (latin) { let line = ''; for (const word of block.split(' ')) { if (`${line} ${word}`.length > 88) { items.push({ x: 50, y, text: line, size }); y -= 14; line = word; } else line = line ? `${line} ${word}` : word; } items.push({ x: 50, y, text: line, size }); y -= 28; } else { for (let i = 0; i < chars.length; i += limit) { items.push({ x: 50, y, text: chars.slice(i, i + limit).join(''), size }); y -= 14; } y -= 14; }
    } else if (block.heading) { items.push({ x: 50, y, text: block.heading, size: 15 }); y -= 30; } else {
      const columns = Math.max(...block.rows.map(row => row.length));
      for (const row of block.rows) {
        row.forEach((cell, c) => { const text = typeof cell === 'object' ? cell.text || '' : cell; if (text) items.push({ x: c === 0 ? 50 : 50 + 130 + c * (360 / columns) - widthOf(text, 9), y, text, size: 9 }); });
        y -= 16;
      }
      y -= 16;
    }
  }
  if (footer) items.push({ x: 50, y: 30, text: footer, size: 8 });
  return items;
}

// 住所のない Word 表。隣の列も同じ記載値にし、行引用と値だけで取り違えないことを確認する。
{
  const pair = async (expected, extra = false) => {
    const doc = (ja, total) => loadDocument(makeDocx([ja ? '研修にかかる費用を報告します。' : 'This table shows the estimated training costs.', { rows: [
      [ja ? '項目' : 'Item', ja ? '金額' : 'Amount', 'Budget'],
      ['A', '150,000', '150,000'], ['B', '80,000', '90,000'], ['C', '20,000', '20,000'],
      [ja ? '合計' : 'Total', total, ja ? '250,000' : '260,000'],
    ].map(row => extra ? row : row.slice(0, 2)) }]), ja ? 'source.docx' : 'target.docx');
    const target = await doc(false, '260,000'), source = await doc(true, expected);
    return runLocalChecks({ target, references: [source] }).findings;
  };
  const merged = await pair('250,000');
  assert.deepEqual(merged.map(f => f.category), ['sum_mismatch']);
  const [sum] = merged;
  assert.deepEqual([sum.cell_address, sum.stated_value, sum.quote], ['', '260,000', 'Total | 260,000']);
  assert.deepEqual([sum.reference_file, sum.reference_page, sum.reference_quote], ['source.docx', 1, '合計 | 250,000']);
  assert.match(sum.reference_location_label, /表/);
  assert.match(sum.reason, /原文の表では 250,000/);
  for (const findings of [await pair('240,000'), await pair('250,000', true)]) {
    assert.deepEqual(findings.map(f => f.category), ['sum_mismatch', 'unit_conversion_mismatch']);
  }
}

// ---- 検査 --------------------------------------------------------------------
/** 同じ内容を、5つの形式の文書にする。 */
async function inEveryFormat({ paragraphs, rows, sheetRows }) {
  const blocks = [paragraphs[0], { rows }, ...paragraphs.slice(1)];
  const sheet = [[paragraphs[0]], [], ...(sheetRows || rows.map(row => row.map(cell => { const n = parseNumericText(cell); return n ? (n.percent ? { v: n.value / 100, s: 3 } : n.value) : cell; }))), [], [], ...paragraphs.slice(1).map(text => [text])];
  return {
    pdf: await loadDocument(makePdf([pdfPage(blocks)]), 'sample.pdf'),
    docx: await loadDocument(makeDocx(blocks), 'sample.docx'),
    xlsx: await loadDocument(makeXlsx([{ name: '集計', rows: sheet }]), 'sample.xlsx'),
    pptx: await loadDocument(makePptx([{ title: '集計', texts: [paragraphs[0]], rows, notes: paragraphs.slice(1).join('\n') }]), 'sample.pptx'),
    text: await loadPastedText([paragraphs[0], '', ...rows.map(row => row.join('\t')), '', ...paragraphs.slice(1).flatMap(text => [text, ''])].join('\n'), '貼り付けテキスト.txt'),
  };
}
const show = findings => JSON.stringify(findings.map(item => [item.category, item.location_label, item.quote, item.reason]), null, 1);
const has = (findings, category, pattern, label) => assert.ok(findings.some(item => item.category === category && pattern.test(`${item.quote} ${item.issue_summary} ${item.reason} ${item.suggestion}`)), `${label}: ${category} ${pattern} が見つからない\n${show(findings)}`);

async function main() {
  const goodRows = [['部門', '第1期', '第2期', '第3期', '合計'], ['営業部', '1,200', '1,350', '1,410', '3,960'], ['開発部', '980', '1,020', '1,105', '3,105'], ['管理部', '410', '395', '402', '1,207'], ['合計', '2,590', '2,765', '2,917', '8,272']];
  const badColumn = goodRows.map(row => [...row]); badColumn[4][2] = '2,785'; badColumn[4][4] = '8,292';
  const badRow = goodRows.map(row => [...row]); badRow[2][4] = '3,150'; badRow[4][4] = '8,317';

  // ① 縦計・横計
  for (const [format, document] of Object.entries(await inEveryFormat({ paragraphs: ['部門ごとの集計です。', '以上のとおり報告します。'], rows: badColumn }))) {
    const { findings } = runLocalChecks({ target: document });
    has(findings, 'sum_mismatch', /2,765/, `${format} 縦計`);
    assert.equal(findings.filter(item => item.severity === 'high' && item.category === 'sum_mismatch' && /営業部|開発部|管理部/.test(item.issue_summary)).length, 0, `${format} 正しい行を指摘した ${show(findings)}`);
  }
  for (const [format, document] of Object.entries(await inEveryFormat({ paragraphs: ['部門ごとの集計です。', '以上のとおり報告します。'], rows: badRow }))) has(runLocalChecks({ target: document }).findings, 'sum_mismatch', /開発部[\s\S]*3,105/, `${format} 横計`);

  // ② 増減率（表と本文）
  const rateRows = [['項目', '前期', '当期', '増減額', '増減率'], ['売上高', '1,000', '1,250', '250', '25.0%'], ['営業利益', '200', '230', '30', '18.0%'], ['経常利益', '180', '207', '27', '15.0%'], ['当期純利益', '120', '132', '12', '10.0%']];
  for (const [format, document] of Object.entries(await inEveryFormat({ paragraphs: ['業績の推移です。', '売上高は1,000百万円から1,250百万円へ増加（+28.0%）しました。'], rows: rateRows }))) {
    const { findings } = runLocalChecks({ target: document });
    has(findings, 'rate_mismatch', /18\.0+%[\s\S]*15\.0+%|15\.0+%[\s\S]*18\.0+%/, `${format} 表の増減率`);
    has(findings, 'rate_mismatch', /28\.0%[\s\S]*25\.0%|25\.0%[\s\S]*28\.0%/, `${format} 本文の増減率`);
    assert.equal(findings.filter(item => item.category === 'rate_mismatch').length, 2, `${format} 正しい率を指摘した ${show(findings)}`);
  }

  // ③ 日英の単位換算
  const japanese = { paragraphs: ['当期の売上高は1億2,500万円、営業利益は3,200万円でした。広告費は1,280百万円です。'], rows: [['区分', '人数'], ['正社員', '320'], ['契約社員', '45']] };
  const english = { paragraphs: ['Net sales were 12.5 million yen and operating profit was 32 million yen. Advertising expenses were 1,820 million yen.'], rows: [['Category', 'Headcount'], ['Regular employees', '320'], ['Contract employees', '45']] };
  const sources = await inEveryFormat(japanese), translations = await inEveryFormat(english);
  for (const format of Object.keys(sources)) {
    assert.equal(translations[format].language, 'en', `${format} 英語の判定`);
    const { findings } = runLocalChecks({ target: translations[format], references: [sources[format]] });
    has(findings, 'unit_conversion_mismatch', /12\.5 million yen[\s\S]*1億2,500万円|1億2,500万円[\s\S]*12\.5 million yen/, `${format} 桁違い`);
    has(findings, 'unit_conversion_mismatch', /1,820[\s\S]*1,280|1,280[\s\S]*1,820/, `${format} 転記ミス`);
    assert.equal(findings.length, 2, `${format} 余計な指摘 ${show(findings)}`);
    const wrong = findings.find(item => /12\.5/.test(item.issue_summary));
    assert.equal(wrong.reference_file, sources[format].fileName); assert.ok(wrong.reference_quote && wrong.reference_page === 1); assert.equal(wrong.group, 'source');
  }
  const correct = await inEveryFormat({ ...english, paragraphs: ['Net sales were ¥125 million and operating profit was 32 million yen. Advertising expenses were ¥1.28 billion.'] });
  for (const format of Object.keys(sources)) { const { findings } = runLocalChecks({ target: correct[format], references: [sources[format]] }); assert.equal(findings.length, 0, `${format} 正しい換算を指摘した ${show(findings)}`); }

  // ④ 曜日
  for (const [format, document] of Object.entries(await inEveryFormat({ paragraphs: ['開催日は2026年12月25日（木）です。', '締切は令和8年12月18日（金）です。'], rows: [['会場', '定員'], ['本社', '120'], ['支社', '80']] }))) {
    const { findings } = runLocalChecks({ target: document });
    has(findings, 'date_weekday_mismatch', /2026年12月25日（木）[\s\S]*金曜日/, `${format} 曜日`);
    assert.equal(findings.length, 1, `${format} 余計な指摘 ${show(findings)}`);
    assert.equal(findings[0].suggestion, '2026年12月25日（金）');
  }
  // 印刷で作った PDF のように、「月」「日」「木」が部首用の文字（⽉⽇⽊）で取り出される文書でも見つける。
  {
    const readAs = { 月: '⽉', 日: '⽇', 木: '⽊', 金: '⾦', 長: '⻑' };
    const document = await loadDocument(makePdf([pdfPage(['部長会は2026年12月25日(木)です。①資料を確認します。', { rows: [['日付', '曜日', '金額'], ['2026年12月25日', '木', '100'], ['2026年12月26日', '土', '200'], ['合計', '', '350']] }])], { readAs }), 'printed.pdf');
    const unit = document.units[0], cells = unit.blocks.filter(block => block.table).flatMap(block => block.table.rows.flat().map(cell => cell.text));
    for (const text of [unit.plainText, ...unit.blocks.map(block => block.text), ...cells]) assert.doesNotMatch(text, /[\u2E80-\u2FDF\uF900-\uFAFF]/);
    assert.match(unit.plainText, /部長会は2026年12月25日\(木\)です。①資料/); assert.ok(cells.includes('金額'), JSON.stringify(cells));
    const { findings } = runLocalChecks({ target: document });
    assert.equal(findings.find(item => item.quote === '2026年12月25日(木)')?.suggestion, '2026年12月25日(金)', show(findings));
    has(findings, 'date_weekday_mismatch', /2026年12月25日 \| 木/, '曜日の列'); has(findings, 'sum_mismatch', /350/, '部首用の文字がある表の合計');
    // 直す前の文字のまま渡された文書でも、検算の入口で直す。元の文書は書き換えない。
    const raw = await loadPastedText('開催日は2026年12⽉25⽇(⽊)です。', 'raw.txt'), before = raw.units[0].plainText, found = runLocalChecks({ target: raw }).findings;
    assert.deepEqual(found.map(item => [item.category, item.suggestion]), [['date_weekday_mismatch', '2026年12月25日(金)']]); assert.equal(raw.units[0].plainText, before);
    assert.equal(normalizeCjkVariants('⽉⽇⽊⾦⻑⺠⻄⻘⻝⻩\uF9DD①㈱（１）％ｱ﨑'), '月日木金長民西青食黄利①㈱（１）％ｱ﨑');
  }
  const dates = await loadPastedText('Kickoff: Thursday, December 25, 2026.\nReview: Dec 25, 2026 (Thu)\nDeadline: Friday, December 25, 2026.\n和暦の誤り: 2026年（令和7年）度\n正しい併記: 2019年（令和元年）、2026年（令和8年）、平成31年（2019年）\n存在しない日: 2026年2月30日\n期間: 2026年12月25日〜2026年12月1日\n', 'dates.txt');
  const dateFindings = runLocalChecks({ target: dates }).findings.filter(item => item.category === 'date_weekday_mismatch');
  has(dateFindings, 'date_weekday_mismatch', /Friday, December 25, 2026/, '英文の曜日'); has(dateFindings, 'date_weekday_mismatch', /Dec 25, 2026 \(Fri\)/, '英文の曜日（略記）');
  has(dateFindings, 'date_weekday_mismatch', /2025年/, '和暦'); has(dateFindings, 'date_weekday_mismatch', /2月30日/, '存在しない日'); has(dateFindings, 'date_weekday_mismatch', /終わりが始まりより前/, '期間');
  assert.equal(dateFindings.length, 5, show(dateFindings));

  // 正しい文書では、どの形式でも1件も指摘しない。
  for (const [format, document] of Object.entries(await inEveryFormat({ paragraphs: ['部門ごとの集計です。', '売上高は1,000百万円から1,250百万円へ増加（+25.0%）しました。', '開催日は2026年12月25日（金）、締切は12月18日（金）です。'], rows: goodRows }))) {
    const { findings, coverage } = runLocalChecks({ target: document });
    assert.equal(findings.length, 0, `${format} 正しい文書を指摘した ${show(findings)}`);
    assert.ok(coverage.tablesChecked >= 1, `${format} 表を確認していない`); assert.equal(coverage.checkedUnitsLocal, document.unitCount);
  }
  const quiet = async (label, text, options = {}) => { const { findings } = runLocalChecks({ target: await loadPastedText(text, `${label}.txt`), ...options }); assert.equal(findings.length, 0, `${label}: ${show(findings)}`); };
  const table = rows => rows.map(row => row.join('\t')).join('\n');
  await quiet('小計のある表', table([['科目', '金額'], ['人件費', '300'], ['旅費', '50'], ['小計', '350'], ['広告費', '120'], ['外注費', '80'], ['小計', '200'], ['合計', '550']]));
  await quiet('小計の後に単独行がある表', table([['科目', '金額'], ['人件費', '300'], ['旅費', '50'], ['小計', '350'], ['予備費', '30'], ['合計', '380']]));
  await quiet('平均と率の列', table([['店舗', '売上', '平均単価', '構成比'], ['東店', '600', '1,200', '60.0%'], ['西店', '400', '980', '40.0%'], ['合計', '1,000', '1,112', '100.0%']]));
  await quiet('端数処理（百万円）', `（単位：百万円）\n\n${table([['区分', '2025年', '2026年'], ['国内', '1,234', '1,301'], ['海外', '567', '602'], ['その他', '89', '95'], ['合計', '1,891', '1,997']])}`);
  await quiet('収支の表', table([['項目', '金額'], ['収入', '5,000'], ['支出', '4,200'], ['差引', '800']]));
  await quiet('主な内訳', `主な内訳は次のとおりです。\n\n${table([['顧客', '金額'], ['A社', '300'], ['B社', '200'], ['合計', '900']])}`);
  await quiet('見積書', table([['品名', '数量', '単価', '金額'], ['椅子', '4', '12,000', '48,000'], ['机', '2', '35,000', '70,000'], ['合計', '', '', '118,000']]));
  await quiet('見積書（税）', table([['品名', '金額'], ['椅子', '48,000'], ['机', '70,000'], ['小計', '118,000'], ['消費税（10%）', '11,800'], ['合計', '129,800']]));
  await quiet('契約書', '第1条（目的）\n本契約は、委託業務の条件を定める。\n第2条（期間）\n契約期間は2026年4月1日から2027年3月31日までとする。\n第3条（報酬）\n報酬は第2条の期間につき月額30万円とし、会社法第362条及び民法第643条に従う。');
  await quiet('英文の普通の文章', 'The number of employees increased from 120 to 150 (up 25.0%). He had had enough. See Figure 1 for details.\n\nFigure 1 Overview\n\nWe expect that that policy will change.');
  // 端数の差（円単位）は、断定せず確認事項にする。
  const rounding = runLocalChecks({ target: await loadPastedText(table([['科目', '金額'], ['A', '333'], ['B', '333'], ['C', '333'], ['合計', '1,000']]), 'r.txt') }).findings;
  assert.equal(rounding.length, 1); assert.equal(rounding[0].severity, 'low'); assert.match(rounding[0].issue_summary, /端数処理/);

  // Excel: 数式と直接入力、日付の通し番号、セル番地
  const workbook = await loadDocument(makeXlsx([
    { name: '経費', rows: [['日付', '内容', '4月', '5月', '6月'], [{ v: 46381, s: 2 }, '交通費', 1200, 1300, 1250], [{ v: 46382, s: 2 }, '会議費', 800, 900, 950], [{ v: 46383, s: 2 }, '備品', 500, 450, 600], ['', '合計', { v: 2500, f: 'SUM(C2:C4)' }, { v: 2650, f: 'SUM(D2:D4)' }, { v: 2900, s: 1 }]] },
    { name: '控え', state: 'hidden', rows: [['メモ'], ['旧データ']] },
  ]), 'keihi.xlsx');
  assert.deepEqual(workbook.units.map(unit => unit.sheetName), ['経費', '控え']); assert.equal(workbook.unitKind, 'sheet');
  const cells = workbook.units[0].blocks.find(block => block.table).table.rows.flat();
  assert.equal(cells.find(cell => cell.address === 'A2').text, '2026年12月25日'); assert.equal(cells.find(cell => cell.address === 'A2').numericValue, null); assert.equal(cells.find(cell => cell.address === 'C5').formula, '=SUM(C2:C4)');
  const excel = runLocalChecks({ target: workbook }).findings;
  assert.equal(excel.length, 1, show(excel)); assert.equal(excel[0].cell_address, 'E5'); assert.equal(excel[0].severity, 'high'); assert.match(excel[0].reason, /2,800[\s\S]*100[\s\S]*直接入力/); assert.equal(excel[0].location_label, 'シート「経費」 E5');
  const typed = runLocalChecks({ target: await loadDocument(makeXlsx([{ name: 'S', rows: [['内容', '4月', '5月', '6月'], ['A', 1, 2, 3], ['B', 4, 5, 6], ['合計', { v: 5, f: 'SUM(B2:B3)' }, { v: 7, f: 'SUM(C2:C3)' }, { v: 9, s: 1 }]] }]), 't.xlsx') }).findings;
  assert.deepEqual(typed.map(item => [item.category, item.severity, item.cell_address]), [['hardcoded_total', 'low', 'D4']]);

  // Word: 変更履歴の削除、結合セル、ヘッダー、脚注
  const word = await loadDocument(makeDocx([{ heading: '報告' }, { xml: '<w:p><w:r><w:t>残る文です。</w:t></w:r><w:del><w:r><w:delText>消えた文です。</w:delText></w:r></w:del></w:p>' }, { rows: [[{ text: '区分', merge: 'restart' }, { text: '実績', span: 2 }], [{ merge: 'on' }, '上期', '下期'], ['A', '10', '20'], ['B', '30', '40'], ['合計', '40', '60']] }], { header: '社外秘', footer: '総務部', footnote: '税抜の金額です。' }), 'w.docx');
  const wordText = word.units.map(unit => unit.plainText).join('\n');
  assert.match(wordText, /残る文/); assert.doesNotMatch(wordText, /消えた文/); assert.match(wordText, /社外秘[\s\S]*総務部/); assert.match(wordText, /脚注1 税抜の金額/);
  const merged = word.units[0].blocks.find(block => block.table).table; assert.equal(merged.rows[0][0].rowSpan, 2); assert.equal(merged.rows[0][1].colSpan, 2); assert.equal(runLocalChecks({ target: word }).findings.length, 0);
  assert.ok(word.uncheckedReasons.some(item => /変更履歴/.test(item.reason)));

  // PowerPoint: 並び順と発表者ノート
  const deck = await loadDocument(makePptx([{ title: '最初', texts: ['概要'], notes: '話す内容' }, { title: '次', texts: ['詳細'] }]), 'd.pptx');
  assert.match(deck.units[0].plainText, /最初/); assert.match(deck.units[0].plainText, /話す内容/); assert.doesNotMatch(deck.units[0].plainText, /^1$/m); assert.equal(deck.unitKind, 'slide');

  // PDF: 画像だけのページ
  const scan = await loadDocument(makePdf([pdfPage(['本文のあるページです。']), []]), 's.pdf');
  assert.equal(scan.units[0].isImageOnly, false); assert.equal(scan.units[1].isImageOnly, true); assert.ok(scan.uncheckedReasons.some(item => item.unitNumber === 2));
  assert.equal(runLocalChecks({ target: scan }).coverage.isPartial, true);

  // CSV: 引用符・改行・文字コード
  const sjis = Uint8Array.from([0x8b, 0x93, 0x93, 0x58, 0x2c, 0x8b, 0xe0, 0x8a, 0x7a, 0x0d, 0x0a, 0x41, 0x2c, 0x31, 0x30, 0x0d, 0x0a]);
  assert.match((await loadDocument(sjis, 'a.csv')).units[0].plainText, /金額/);
  const csv = await loadDocument(encoder.encode('品名,金額\r\n"椅子, 木製","1,200"\r\n"机""大""",800\r\n合計,"2,100"\r\n'), 'b.csv');
  const csvFindings = runLocalChecks({ target: csv }).findings; assert.equal(csvFindings.length, 1); assert.equal(csvFindings[0].cell_address, 'B4');

  // Markdown の表・見出し
  const markdown = await loadDocument(encoder.encode('# 報告\n\n| 科目 | 金額 |\n|---|---:|\n| A | 10 |\n| B | 25 |\n| 合計 | 45 |\n'), 'c.md');
  has(runLocalChecks({ target: markdown }).findings, 'sum_mismatch', /35/, 'Markdown');

  // 表記・参照
  const writing = runLocalChecks({ target: await loadPastedText('図1 全体の流れ\n\n図2 体制\n\n体制は図4を参照してください（別途説明します。\n\nサーバーを設定します。サーバーは2台、予備のサーバは1台です。\n\nこの件をを確認します。We checked the the report.', 'w.txt') }).findings;
  has(writing, 'numbering', /図4/, '参照切れ'); has(writing, 'notation', /括弧/, '括弧'); has(writing, 'notation', /サーバー[\s\S]*サーバ/, '表記ゆれ'); has(writing, 'notation', /をを/, '助詞の重複'); has(writing, 'notation', /the the/, '単語の重複');

  // 本文と表の食い違い
  const cross = runLocalChecks({ target: await loadPastedText(`売上高は1,280百万円でした。\n\n業績（単位：百万円）\n\n${table([['項目', '当期'], ['売上高', '1,820'], ['営業利益', '150']])}`, 'x.txt') }).findings;
  has(cross, 'cross_value_mismatch', /1,280[\s\S]*1,820/, '本文と表');

  // 英文の表と原文の表
  const pair = { ja: `（単位：百万円）\n\n${table([['項目', '2025年', '2026年'], ['売上高', '1,000', '1,280'], ['営業利益', '90', '110'], ['純利益', '60', '75']])}`, en: `(Millions of yen)\n\n${table([['Item', '2025', '2026'], ['Net sales', '1,000', '1,820'], ['Operating profit', '90', '110'], ['Net income', '60', '75']])}` };
  const paired = runLocalChecks({ target: await loadPastedText(pair.en, 'en.txt'), references: [await loadPastedText(pair.ja, 'ja.txt')] }).findings;
  assert.equal(paired.length, 1, show(paired)); assert.equal(paired[0].suggestion, '1,280'); assert.equal(paired[0].category, 'unit_conversion_mismatch');

  // 文中の「合計（内訳）」
  const lone = async (text, source) => runLocalChecks({ target: await loadPastedText(text, 'a.txt'), references: source ? [await loadPastedText(source, 'b.txt')] : [] }).findings;
  const only = async (label, category, pattern, ...input) => { const findings = await lone(...input); assert.equal(findings.length, 1, `${label}: ${show(findings)}`); has(findings, category, pattern, label); return findings[0]; };
  await only('内訳（人数）', 'sum_mismatch', /計算では 170名/, '参加者は合計 180名（パートナー企業 110名、社内関係者 60名）です。');
  await only('内訳（金額）', 'sum_mismatch', /計算では 450万円/, '予算は計 500万円（A部門 300万円、B部門 150万円）とする。');
  await only('内訳（億と万）', 'sum_mismatch', /計算では 1億1,000万円/, '総額1億2,000万円（設備 8,000万円、工事 3,000万円）を投じる。');
  for (const text of ['合計 170名（パートナー企業 110名、社内関係者 60名）です。', '合計 180名（パートナー企業 110名、社内関係者 60名ほか）です。', '合計 180名（うちパートナー企業 110名、社内関係者 60名）です。', '合計 180名（A社 110名、B社 60名など）です。', '合計 180名（前年 170名、前々年 160名）です。', '合計 180名（男性 100名、女性 80名、東京 120名、大阪 60名）です。', '累計 200件（4月 50件、5月 60件）です。', '総額 5.2億円（国内 3.1億円、海外 2.0億円）です。', '合計 180名（定員 200名、申込 190名）です。', '合計 180名（会場 2か所、スタッフ 60名）です。']) await quiet(`内訳: ${text}`, text);
  // 文中の基準値・増減率・増減額
  await only('3値', 'rate_mismatch', /\+25\.0%/, '開催費は前回の200,000円と比較して +30.0%（+50,000円）となりました。'); await only('3値（かっこ）', 'rate_mismatch', /\+25\.0%/, '前年（200,000円）比 +30.0%（+50,000円）です。');
  await only('3値（当期も書く）', 'rate_mismatch', /\+25\.0%/, '開催費は250,000円で、前年の200,000円と比較して +30.0%（+50,000円）です。'); await only('3値（向き）', 'rate_mismatch', /向きが逆/, '前年（200,000円）比 +25.0%（△50,000円）です。');
  for (const text of ['前年（200,000円）比 +25.0%（+50,000円）です。', '3,000百万円に対し +3.3%（+100百万円）です。', '前年（200,000円）比 約30%（約50,000円）の増加です。', '売上は200,000円で、広告費の比率は30.0%（50,000円）です。']) await quiet(`3値: ${text}`, text);
  // 表の合計と、直後の段落の合計
  const costs = table([['項目', '金額（円）'], ['会場費', '800,000'], ['飲食費', '450,000'], ['合計', '1,250,000']]);
  await only('表の直後の総額', 'cross_value_mismatch', /1,350,000円[\s\S]*1,250,000/, `${costs}\n\n総額 1,350,000円を予算として申請します。`);
  await only('表の直後の人数', 'cross_value_mismatch', /130名[\s\S]*120/, `${table([['区分', '人数'], ['社員', '80'], ['招待', '40'], ['合計', '120']])}\n\n参加者の合計は130名です。`);
  for (const text of ['総額 125万円を予算として申請します。', '総額は約1,300,000円です。', '3年間の総額は1,900,000円です。', '総額は1,375,000円（税込）です。', '人件費は1,300,000円です。']) await quiet(`表の直後: ${text}`, `${costs}\n\n${text}`);
  // 日英: 桁区切りの無い番号と日付
  const extension = await only('内線', 'unit_conversion_mismatch', /3680[\s\S]*3860/, 'Contact: General Affairs (Ext. 3680)', '連絡先：総務部（内線 3860）'); assert.equal(extension.group, 'source'); assert.match(extension.reference_quote, /内線 3860/);
  await only('内線（1桁違い）', 'unit_conversion_mismatch', /3960[\s\S]*3860/, 'Contact: General Affairs (Ext. 3960)', '連絡先：総務部（内線 3860）'); await only('西暦に見える量', 'unit_conversion_mismatch', /2050[\s\S]*2500/, 'A total of 2050 units were sold.', '合計2500台を販売しました。');
  for (const source of ['承認日：5月15日', '承認日：2026年5月15日']) { const finding = await only('日付', 'date_mismatch', /May 18, 2026[\s\S]*5月15日/, 'Approval Date: May 18, 2026', source); assert.equal(finding.category_label, '原文との日付の不一致'); }
  await only('日付（2つのうち1つ）', 'date_mismatch', /June 25, 2026[\s\S]*6月20日/, 'Start date: April 1, 2026.\nDeadline: June 25, 2026.', '開始日：2026年4月1日\n締切：2026年6月20日');
  for (const [text, source] of [['Contact: General Affairs (Ext. 3860)', '連絡先：総務部（内線 3860）'], ['Our model 4821 is on sale now.', '受付番号 7350 を控えてください。'], ['Approval Date: May 15, 2026', '承認日：2026年5月15日'], ['The meetings are on May 15, 2026 and June 20, 2026.', '会議は2026年6月20日と5月15日です。'], ['Sales in fiscal 2025 rose, as of March 31, 2026.', '2024年度の売上は増加しました。2026年3月31日現在です。'], ['The meeting starts on May 14, 2026 (EST).', '会議は2026年5月15日に始まります。']]) assert.equal((await lone(text, source)).length, 0, `${text} ${show(await lone(text, source))}`);
  // どの形式でも、同じ4種類を見つける。
  const plan = { paragraphs: ['連絡先は内線 3860 です。承認日：2026年5月15日', '参加者は合計 170名（パートナー企業 110名、社内関係者 60名）です。', '開催費は前回の200,000円と比較して +25.0%（+50,000円）となりました。'], rows: [['区分', '人数'], ['正社員', '320'], ['契約社員', '45']] };
  const wrongJa = await inEveryFormat({ ...plan, paragraphs: [plan.paragraphs[0], '参加者は合計 180名（パートナー企業 110名、社内関係者 60名）です。', '開催費は前回の200,000円と比較して +30.0%（+50,000円）となりました。'] }), rightJa = await inEveryFormat(plan);
  const wrongEn = await inEveryFormat({ paragraphs: ['Please contact Ext. 3680 for details. Approval Date: May 18, 2026', 'Thank you for your cooperation.'], rows: [['Category', 'Headcount'], ['Regular employees', '320'], ['Contract employees', '45']] });
  for (const format of Object.keys(wrongJa)) {
    assert.deepEqual(runLocalChecks({ target: wrongJa[format] }).findings.map(item => item.category).sort(), ['rate_mismatch', 'sum_mismatch'], format); assert.equal(runLocalChecks({ target: rightJa[format] }).findings.length, 0, format);
    const { findings } = runLocalChecks({ target: wrongEn[format], references: [rightJa[format]] }); assert.deepEqual(findings.map(item => item.category).sort(), ['date_mismatch', 'unit_conversion_mismatch'], `${format} ${show(findings)}`);
  }

  // 範囲の指定、id の安定、言語、速さ
  const ranged = runLocalChecks({ target: scan, units: new Set([1]) }); assert.equal(ranged.coverage.checkedUnitsLocal, 1);
  const again = (await inEveryFormat({ paragraphs: ['集計'], rows: badColumn })).text; assert.deepEqual(runLocalChecks({ target: again }).findings.map(item => item.id), runLocalChecks({ target: again }).findings.map(item => item.id));
  assert.equal(detectLanguage('短い和文です'), 'ja'); assert.equal(detectLanguage('A short English sentence.'), 'en'); assert.equal(detectLanguage('12'), 'unknown');
  assert.deepEqual(SUPPORTED_EXTENSIONS, ['.pdf', '.docx', '.xlsx', '.xlsm', '.csv', '.tsv', '.pptx', '.txt', '.md']);
  const large = await loadPastedText(Array.from({ length: 300 }, (_, i) => `第${i + 1}四半期の売上高は1,000百万円から1,250百万円へ増加（+25.0%）しました。\n\n${table(goodRows)}\n`).join('\n'), 'large.txt');
  const started = performance.now(); const largeResult = runLocalChecks({ target: large }); const elapsed = performance.now() - started;
  assert.equal(largeResult.findings.length, 0, show(largeResult.findings.slice(0, 5))); assert.ok(elapsed < 1000, `検算に${Math.round(elapsed)}msかかった`);
  console.log(`ok multi-format loaders and local checks (large document ${Math.round(elapsed)}ms)`);
}
if (process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase()) await main();
