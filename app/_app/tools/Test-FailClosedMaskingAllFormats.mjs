// 全形式の本文・表・ヘッダー・フッター・脚注・ノート・シート名・ファイル名に置いた秘密の数値が、
// Copilot へ渡す依頼文と添付テキストに1件も残らないことを確かめる。伏せきれないときは例外で止まる。
import assert from 'node:assert/strict';
import { loadDocument, loadPastedText } from '../js/doc-loaders.mjs';
import { assertMasked, buildReviewPlan, importAnswer, toServerPacket } from '../js/serial-planner.mjs';
import { yearStarts } from '../js/number-mask.mjs';
import { makeDocx, makePdf, makePptx, makeXlsx, pdfPage } from './Test-MultiFormatAndLocalChecks.mjs';

const text = value => new TextEncoder().encode(value);
// 置く場所ごとに違う数値にして、どこから漏れたかも分かるようにする。
const SECRET = { body: '9876543', decimal: '4321.99', comma: '7,654,321', wide: '８７６５４３２', table: '6543.21', header: '5432198', footer: '3219876', note: '2198765.4', sheet: '1987654', name: '8765439', small: '731', percent: '47.3', phone: '03-5287-6194', kanji: '三百四十二億円', english: '918.7' };
const plain = value => value.normalize('NFKC').replace(/,/g, '');
const needles = [...new Set(Object.values(SECRET).flatMap(value => [value, value.normalize('NFKC'), plain(value), plain(value).replace(/\B(?=(\d{3})+$)/g, ',')]))].filter(value => value !== SECRET.small && value !== '47.3');
const paragraphs = [
  `2026年4月1日現在の受注残高は${SECRET.body}円、単価は${SECRET.decimal}円です。`,
  `契約番号${SECRET.wide}の総額は${SECRET.comma}円で、社員は${SECRET.small}人、比率は${SECRET.percent}%です。`,
  `投資の総額は${SECRET.kanji}です。連絡先は${SECRET.phone}です。`,
  `Net sales were ¥${SECRET.english} million, up from ${SECRET.body} units.`,
];
const rows = [['項目', '金額'], ['売上高', SECRET.table], ['受注残高', SECRET.body], ['単価', SECRET.decimal]];
const fileName = extension => `受注${SECRET.name}_${SECRET.decimal}.${extension}`;
const lines = [...paragraphs, SECRET.header, SECRET.footer, SECRET.note, ...rows.map(row => row.join('\t'))];
const inputs = {
  pdf: makePdf([pdfPage([...paragraphs, { rows }], { header: `社外秘 ${SECRET.header}`, footer: `管理番号 ${SECRET.footer}` })]),
  docx: makeDocx([{ heading: `受注 ${SECRET.body} の状況` }, ...paragraphs, { rows }], { header: `管理番号 ${SECRET.header}`, footer: `受付 ${SECRET.footer}`, footnote: `注記の金額は${SECRET.note}円` }),
  xlsx: makeXlsx([{ name: `集計${SECRET.sheet}`, rows: [[paragraphs[0]], [paragraphs[1]], ['売上高', { v: 6543.21, s: 0 }], ['受注残高', 9876543], ['単価', { v: 4321.99, s: 0 }]], header: `管理番号 ${SECRET.header}` }, { name: `控え ${SECRET.decimal}`, rows: [[paragraphs[2]], [paragraphs[3]]] }]),
  pptx: makePptx([{ title: `受注 ${SECRET.body}`, texts: paragraphs, rows, notes: `発表では${SECRET.note}円と話す。${SECRET.header}` }]),
  csv: text(rows.map(row => row.join(',')).join('\r\n')), tsv: text(rows.map(row => row.join('\t')).join('\r\n')),
  txt: text(lines.join('\n')), md: text(`# 受注 ${SECRET.body}\n\n${paragraphs.join('\n\n')}\n\n| 項目 | 金額 |\n|---|---|\n${rows.slice(1).map(row => `| ${row.join(' | ')} |`).join('\n')}\n`),
};
inputs.xlsm = inputs.xlsx;

function assertClean(plan, where) {
  assert.ok(plan.packets.length, `${where}: 依頼が作られていない`);
  for (const packet of plan.packets) {
    const server = toServerPacket(packet), sent = JSON.stringify(server), folded = sent.normalize('NFKC');
    assert.deepEqual(Object.keys(server).sort(), ['has_ref', 'kind', 'packet_id', 'profile', 'prompt', 'prompt_name', 'target_pages', 'text', 'text_name'], `${where}: 余分な項目を送ろうとしている`);
    for (const needle of needles) assert.ok(!sent.includes(needle) && !folded.includes(needle), `${where}: ${packet.packet_id} に ${needle} が残っている`);
    assert.doesNotMatch(server.text, /47\.3|731\s*人/, `${where}: 小さな数値が残っている`);
    assert.match(server.text_name, /^[a-z_]+\.txt$/i, `${where}: 添付名に数字がある`);
    assert.doesNotMatch(server.prompt, /`|\*\*/, `${where}: 依頼文に記法が混じっている`);
    assert.ok(server.prompt.length < 60000);
  }
}
const documents = {};
for (const [extension, bytes] of Object.entries(inputs)) documents[extension] = await loadDocument(bytes, fileName(extension));
documents.paste = await loadPastedText(lines.join('\n'), `貼り付け ${SECRET.name}`);

for (const [extension, document] of Object.entries(documents)) {
  const joined = document.units.map(unit => `${unit.sheetName || ''}\n${unit.plainText}`).join('\n').normalize('NFKC').replace(/,/g, '');
  assert.ok(joined.includes('9876543') && joined.includes('4321.99'), `${extension}: 合成文書に秘密の数値が入っていない`);
  if (['docx', 'pptx'].includes(extension)) assert.ok(joined.includes('2198765.4'), `${extension}: 脚注・ノートを読めていない`);
  if (['xlsx', 'xlsm'].includes(extension)) assert.ok(joined.includes('1987654'), `${extension}: シート名を読めていない`);
  for (const depth of ['quick', 'standard', 'thorough']) assertClean(buildReviewPlan({ target: document, options: { depth }, seed: 20261225 }), `${extension} ${depth}`);
}
// 照合でも、対象と原文の両方で残らない。すべての形式を対象・原文に回す。
const names = Object.keys(documents);
for (const [index, name] of names.entries()) {
  const others = [documents[names[(index + 1) % names.length]], documents[names[(index + 4) % names.length]]];
  for (const depth of ['quick', 'standard', 'thorough']) assertClean(buildReviewPlan({ target: documents[name], references: others, options: { depth }, seed: 77 }), `${name} と原文 ${depth}`);
}
// 何度作っても（どの辞書でも）残らない。
for (let seed = 1; seed <= 12; seed++) assertClean(buildReviewPlan({ target: documents.docx, references: [documents.xlsx], seed }), `seed ${seed}`);

// 年月日は残し、同じ量は言語・単位の書き方が違っても同じ記号にする。
{
  const ja = await loadPastedText('2026年4月1日の売上高は125百万円です。', '原文.txt'), en = await loadPastedText('On April 1, 2026, net sales were ¥125 million.', 'en.txt');
  const { packets: [packet] } = buildReviewPlan({ target: en, references: [ja], seed: 5 }), symbols = packet.text.match(/⟦#[A-Z]{3}⟧/g);
  assert.equal(symbols.length, 2); assert.equal(symbols[0], symbols[1]);
  assert.ok(packet.text.includes('2026年4月1日') && packet.text.includes('April 1, 2026'));
}
// 1900〜2099 でも、年・日付だと言い切れない数は、どの形式でも1件も残さない。
{
  const amounts = ['参加費は2000円、上限は¥1999です', 'The fee is $2050 and 1999 units were sold', '社員数は2035名／受注は1998件', '減少は2011株、比率は2030%', '参加費は２０００円、内線は2047、合計は2046です', 'Orders grew from 1997 to 2049, and 2045 stores opened in 2031 cities'];
  const dates = ['開催日は2026年12月25日、2026年度の計画です', '改訂は 2025/03/31 と 2026-12-25 です', 'Signed on May 22, 2026 and 25 Dec 2026 for FY2026, up from the level in 2025.'];
  const cells = [['項目', '2025', '2026'], ['売上', '2048', '2031'], ['原価', '1999', '2044']], single = [['項目', '金額'], ['売上', '2031'], ['人数', '2048']];
  const raw = ['2000', '1999', '2050', '2035', '1998', '2011', '2030', '2031', '2048', '2047', '2046', '1997', '2049', '2045', '2044'], pattern = new RegExp(`(?<!\\d)(?:${raw.join('|')})(?!\\d)`);
  const texts = [...amounts, ...dates], numeric = rows => rows.map(row => row.map(cell => (/^\d+$/.test(cell) ? { v: Number(cell), s: 0 } : cell)));
  const files = {
    pdf: makePdf([pdfPage([...texts, { rows: cells }, '単位：百万円', { rows: single }], { header: '管理番号 2031', footer: '受付 2048' })]),
    docx: makeDocx([...texts, { rows: cells }, '単位：百万円', { rows: single }], { header: '管理番号 2031', footer: '受付 2048', footnote: '注記の金額は2050円' }),
    xlsx: makeXlsx([{ name: '集計2031', rows: [...texts.map(text => [text]), [], ...numeric(cells)] }, { name: '2048', rows: [['単位：百万円'], ...numeric(single)] }]),
    pptx: makePptx([{ title: '受注 2031', texts, rows: cells, notes: '発表では2050円と話す。' }]),
    csv: text(single.map(row => row.join(',')).join('\r\n')), tsv: text(cells.map(row => row.join('\t')).join('\r\n')),
    txt: text([...texts, '売上,2031', ...single.map(row => row.join('\t')), '', '2031', '2048'].join('\n')), md: text(`${texts.join('\n\n')}\n\n| 項目 | 金額 |\n|---|---|\n| 売上 | 2031 |\n| 人数 | 2048 |\n`),
  };
  const loaded = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([extension, bytes]) => [extension, await loadDocument(bytes, `受注2031.${extension}`)]))), list = Object.keys(loaded);
  for (const [index, extension] of list.entries()) for (const depth of ['quick', 'standard', 'thorough']) for (const references of [[], [loaded[list[(index + 1) % list.length]]]]) {
    const plan = buildReviewPlan({ target: loaded[extension], references, options: { depth }, seed: 31 });
    for (const packet of plan.packets) { const sent = JSON.stringify(toServerPacket(packet)).normalize('NFKC'), hit = sent.match(pattern); assert.equal(hit, null, `${extension} ${depth}: 量の ${hit?.[0]} が残っている …${sent.slice(Math.max(0, (hit?.index || 0) - 30), (hit?.index || 0) + 20)}`); }
    if (extension === 'csv') continue;
    const sent = plan.packets.map(packet => packet.text).join('\n');
    if (extension !== 'tsv') for (const date of ['2026年12月25日', '2026年度', '2025/03/31', '2026-12-25', 'May 22, 2026', '25 Dec 2026', 'FY2026', 'in 2025']) assert.ok(sent.includes(date), `${extension} ${depth}: 日付「${date}」まで伏せている`);
    if (!['txt', 'md'].includes(extension)) assert.match(sent, /項目[ |]+2025[ |]+2026/, `${extension} ${depth}: 表の年見出しまで伏せている`);
  }
}
// 長い文書の抜粋では、表の1行だけを切り出して年の手がかりが外れることがある。止まらずに伏せ、引用は元の年で見つける。
{
  const rows = Array.from({ length: 90 }, (_, i) => `${2000 + i % 30} | ${(10000 + i * 37).toLocaleString('en-US')} | ${'説明の文です。'.repeat(4)}`), long = ['年度 | 金額 | 備考', ...rows].join('\n');
  const document = { fileName: 'long.txt', id: 'x', sha256: 'x', unitKind: 'section', language: 'ja', tableCount: 0, units: Array.from({ length: 20 }, (_, i) => ({ unitNumber: i + 1, unitLabel: `セクション ${i + 1}`, sheetName: '', plainText: long, blocks: [{ blockId: `b${i}`, type: 'paragraph', text: long, table: null }] })) };
  const plan = buildReviewPlan({ target: document, seed: 9 }), overview = plan.packets.find(packet => packet.role === 'overview'), line = overview.text.split('\n').find(item => /^⟦#[A-Z]{3}⟧ \| ⟦#/.test(item));
  assert.ok(line, '抜粋に表の行が無い'); assert.match(plan.packets.find(packet => packet.role === 'detail').text, /^2000 \| ⟦#/m);
  const { findings } = await importAnswer(JSON.stringify({ packet_id: overview.packet_id, checked_pages_all: true, findings: [{ page: 1, category: 'wording', severity: 'medium', issue_summary: '備考が同じ文の繰り返しです', quote: line, suggestion: '備考を1回だけ書く', suggestion_kind: 'action', reason: '同じ文が続いています' }] }), overview, plan);
  assert.equal(findings.length, 1); assert.match(findings[0].quote, /^20\d\d \| 1\d,\d{3}/);
}
// ページの境目や、文脈として途中で切った所でも、組み立てと送信直前の検査で判定が食い違わず、止まらない。
{
  const page = (body, i) => ({ unitNumber: i + 1, unitLabel: `${i + 1}ページ`, sheetName: '', plainText: body, blocks: [{ blockId: `b${i}`, type: 'paragraph', text: body, table: null }] });
  const body = `2025 2026\n売上 1,234 2048\n${'第12条は2026年度の規程です。'.repeat(700)}\n合計 5,678`, units = Array.from({ length: 4 }, (_, i) => page(body, i));
  const plan = buildReviewPlan({ target: { fileName: 'p.pdf', id: 'p', sha256: 'p', unitKind: 'page', language: 'ja', tableCount: 0, units }, seed: 4 });
  assert.ok(plan.packets.length > 2);
  for (const packet of plan.packets) { assert.match(packet.text, /^2025 2026$/m); assert.doesNotMatch(packet.text, /2048|1,234|5,678/); assert.doesNotMatch(packet.text, /第1?$|^2?条|年度の規程です。第12$/m); }
}
// 年かどうかは前後の書き方だけで決め、分からないものは年とみなさない。
for (const quantity of ['2000円', '¥1999', '$2050', '1999 units', '2035名', '1998件', '2011株', '2030%', '売上,2031', '売上 | 2048', 'JPY 2030', '2031 million yen', '2000年間', '1998〜2031人', 'sold in 2031 stores.', 'in 2031 to 2048 units', 'resulted in 2031.', 'from 1998 to 2031', 'In March 2031 units were sold', '受注 1998 1999', '2031\n2032\n2033', '定員2031 年齢不問', '人数 2031\n年度 金額', '上期 | 下期\n2031 | 2032\n1,500 | 1,600', 'INV-2031-12-25']) assert.equal(yearStarts(quantity).size, 0, quantity);
for (const year of ['2026年12月25日', '2026 年度', '２０２６年', '2025/03/31', '2026-12-25', 'May 22, 2026', '25 Dec 2026', 'FY2026', 'FY 2026 units', 'in 2025', 'As of 2025.', '2026Q1', 'Year end March\n2025 2026\n1,234 2,345', '項目 | 2025 | 2026', '年度 | 売上\n2025 | 1,234', '2025〜2030年', '© 2026']) assert.equal(yearStarts(year).size, (year.match(/(?:19|20|２０)[\d２６]{2}/g) || []).length, year);
for (const bad of ['参加費は2000円', '売上 | 2048', '内線 2031']) assert.throws(() => assertMasked(bad), /伏せきれなかった/, bad);
// 送信直前の検査は、残った数値を必ず止める。
for (const bad of ['売上高は1,234円', '番号 9876543', '値は 12345.6', '1⟦#ABC⟧', '⟦#ABC⟧9', '三百四十二億円']) assert.throws(() => assertMasked(bad), /伏せきれなかった/, bad);
assert.throws(() => assertMasked('合言葉 4321', new Set(['4321'])), /伏せきれなかった/);
assert.throws(() => assertMasked('値は４３２１', new Set(['4321']), { prompt: true }), /伏せきれなかった/);
assert.equal(assertMasked('2026年4月1日 ⟦#ABC⟧円 第3条'), '2026年4月1日 ⟦#ABC⟧円 第3条');
console.log(`Test-FailClosedMaskingAllFormats: ok (${names.length} inputs)`);
