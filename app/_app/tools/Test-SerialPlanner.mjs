// 直列で送る回数と範囲、原文の対応づけ、回答の取り込み、まとめを確かめる。
import assert from 'node:assert/strict';
import { loadPastedText } from '../js/doc-loaders.mjs';
import { LIMITS, buildReviewPlan, formatRange, importAnswer, layoutPlan, mergeFindings, parseJsonLoose, parseRange } from '../js/serial-planner.mjs';

/** 単位の数と文字数を決めた合成文書。原文は language で切り替える。 */
export function makeDocument(name, texts, { language = 'ja', kind = 'section' } = {}) {
  const units = texts.map((text, i) => ({ unitNumber: i + 1, unitLabel: `セクション ${i + 1}`, sheetName: '', plainText: text, blocks: text.split('\n').map((line, b) => ({ blockId: `u${i + 1}b${b + 1}`, type: 'paragraph', headingLevel: 0, text: line, table: null, bbox: null })), isImageOnly: false, extractionWarnings: [] }));
  return { id: `doc-${name}`, fileName: name, format: 'txt', rawBytes: null, sha256: '0'.repeat(63) + (language === 'ja' ? '1' : '2'), language, languageLabel: language === 'ja' ? '日本語' : '英語', unitCount: units.length, unitKind: kind, totalChars: texts.join('').length, tableCount: 0, units, uncheckedReasons: [], pdfContext: null };
}
const WORDS = ['設備の点検', '人材の育成', '品質の管理', '顧客との対話', '環境への配慮', '調達の見直し'];
const filler = (chars, tag) => { let out = `${tag}の方針を示します。`; for (let i = 0; out.length < chars; i++) out += `${tag}では${WORDS[i % WORDS.length]}を${WORDS[(i * 5 + 1) % WORDS.length]}と合わせて進めます。`; return out.slice(0, chars - 1) + '。'; };
const TAGS = [...'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥天地玄黄宇宙洪荒日月盈昃'];
const doc = (count, chars, options) => makeDocument(options?.language === 'en' ? 'en.txt' : 'ja.txt', Array.from({ length: count }, (_, i) => filler(chars, `${TAGS[i % TAGS.length]}部`)), options);
const plan = (target, references = [], options = {}) => buildReviewPlan({ target, references, options, seed: 11 });
const covered = layout => { const seen = new Map(); for (const pass of layout.passes.filter(item => item.role !== 'overview')) for (const piece of pass.pieces) seen.set(piece.unit.unitNumber, (seen.get(piece.unit.unitNumber) || 0) + piece.end - piece.start); return seen; };

async function main() {
  // ---- 範囲 ----
  assert.deepEqual([...parseRange('1-3, 5', 10)], [1, 2, 3, 5]);
  assert.deepEqual([...parseRange('２～４、７', 10)], [2, 3, 4, 7]);
  assert.equal(parseRange('', 5), null); assert.equal(parseRange('すべて', 5), null);
  for (const text of ['２１ー４０', '21ｰ40', '21 to 40', '21から40', '２１－４０', '21〜40', '21 - 40', 'P.21-40', '21ページから40ページまで']) assert.equal(formatRange(parseRange(text, 60)), '21-40', text);
  for (const [text, expected] of [['1-5, 8', '1-5, 8'], ['P.3, P.5', '3, 5'], ['1-3と7', '1-3, 7'], ['3 5', '3, 5']]) assert.equal(formatRange(parseRange(text, 60)), expected, text);
  for (const text of ['21?40', '1-2-3', '5-', '三']) assert.throws(() => parseRange(text, 60), /範囲/, text);
  assert.throws(() => parseRange('abc', 5)); assert.throws(() => parseRange('9', 5));
  assert.equal(formatRange([5, 1, 2, 3]), '1-3, 5');

  // ---- 1つの文書: 15,000字かつ12単位までは1回 ----
  assert.equal(layoutPlan({ target: doc(1, LIMITS.singleChars) }).passes.length, 1);
  assert.equal(layoutPlan({ target: doc(12, 1250) }).passes.length, 1);
  for (const target of [doc(1, LIMITS.singleChars + 1), doc(13, 100)]) { const { passes } = layoutPlan({ target }); assert.equal(passes[0].role, 'overview'); assert.equal(passes.length, 2); }
  const cases = [
    { target: doc(30, 3000), chars: 18000, units: 18 }, { target: doc(40, 300), chars: 18000, units: 18 }, { target: doc(2, 50000), chars: 18000, units: 18 },
    { target: doc(30, 3000), chars: 8000, units: 8, options: { depth: 'thorough' } }, { target: doc(3, 500), chars: 8000, units: 8, options: { depth: 'thorough' } },
    { target: doc(30, 2000, { language: 'en' }), references: [doc(30, 1000)], chars: 12000, units: 12 },
  ];
  for (const { target, references, chars, units, options } of cases) {
    const layout = layoutPlan({ target, references, options });
    assert.equal(layout.passes[0].role, 'overview');
    assert.equal(layout.passes.filter(pass => pass.role === 'overview').length, 1);
    for (const pass of layout.passes.slice(1)) { assert.ok(pass.pieces.reduce((n, piece) => n + piece.end - piece.start, 0) <= chars); assert.ok(new Set(pass.pieces.map(piece => piece.unit.unitNumber)).size <= units); }
    // どの単位も、最初の字から最後の字まで、ちょうど1回ずつ読む。
    const seen = covered(layout);
    for (const unit of target.units) assert.equal(seen.get(unit.unitNumber), unit.plainText.length);
    assert.deepEqual(layout.uncheckedItems, []);
  }
  // ---- 日英の照合: 合計16,000字かつ対象8単位までは1回 ----
  assert.equal(layoutPlan({ target: doc(8, 1000, { language: 'en' }), references: [doc(8, 1000)] }).passes.length, 1);
  assert.equal(layoutPlan({ target: doc(9, 100, { language: 'en' }), references: [doc(9, 100)] }).passes[0].role, 'overview');
  assert.equal(layoutPlan({ target: doc(8, 1001, { language: 'en' }), references: [doc(8, 1000)] }).passes[0].role, 'overview');
  // 翻訳の照合を外せば、原文は送らない。
  assert.equal(plan(doc(2, 100), [doc(2, 100)], { checkTranslation: false }).packets[0].has_ref, false);

  // ---- クイックは必ず1回。入りきらない範囲を黙って落とさない ----
  {
    const long = plan(doc(30, 3000), [], { depth: 'quick' });
    assert.equal(long.packets.length, 1); assert.ok(long.uncheckedItems.length >= 24); assert.ok(long.warnings.length);
    const sent = new Set(long.packets[0].target_pages);
    for (let n = 1; n <= 30; n++) assert.ok(sent.has(n) || long.uncheckedItems.some(item => item.unitNumber === n));
    assert.deepEqual(plan(doc(3, 300), [], { depth: 'quick' }).uncheckedItems, []);
    assert.equal(plan(doc(1, 40000), [], { depth: 'quick' }).uncheckedItems[0].unitNumber, 1);
  }
  // ---- 送る中身: 前後の文脈、全体確認の見出し、原文の対応 ----
  {
    const target = doc(40, 300), made = plan(target);
    assert.deepEqual(made.packets.map(packet => packet.packet_id), ['KOSEI_P001', 'KOSEI_P002', 'KOSEI_P003', 'KOSEI_P004']);
    assert.match(made.packets[2].text, /P\.18 \/ TARGET_CONTEXT[\s\S]*P\.19 \/ TARGET_CHECK[\s\S]*P\.36 \/ TARGET_CHECK[\s\S]*P\.37 \/ TARGET_CONTEXT/);
    for (let n = 1; n <= 40; n++) assert.ok(made.packets[0].text.includes(`P.${n} / TARGET_CHECK`), `全体確認に ${n} が無い`);
    const big = plan(doc(60, 3000));
    for (let n = 1; n <= 60; n++) assert.ok(big.packets[0].text.includes(`P.${n} / TARGET_CHECK`));
    assert.ok(big.packets[0].text.length < 60000);
    const ja = makeDocument('ja.txt', Array.from({ length: 24 }, (_, i) => `${filler(400, `${TAGS[i]}部`)}\n${TAGS[i]}部の売上高は${1200 + i * 37}百万円です。`)), en = makeDocument('en.txt', Array.from({ length: 24 }, (_, i) => `Net sales of division ${String.fromCharCode(65 + i)}X were ${1200 + i * 37} million yen. ${'The division improved its operations. '.repeat(20)}`), { language: 'en' });
    const paired = plan(en, [ja]), readers = paired.packets.slice(1);
    assert.ok(readers.length >= 2); assert.equal(paired.translation, true);
    const matched = new Set(readers.flatMap(packet => packet.reference_units.map(item => item.page)));
    assert.equal(matched.size, 24, '原文のどこかが、どの回にも入っていない');
    for (const packet of readers) for (const page of packet.target_pages) assert.ok(packet.reference_units.some(item => item.page === page), `対象 ${page} の原文が同じ回に無い`);
  }
  // 同じ種なら、同じ依頼を作り直せる（前回の回答を復元するため）。
  assert.deepEqual(plan(doc(14, 200)).packets, plan(doc(14, 200)).packets);

  // ---- 回答の取り込み ----
  const target = await loadPastedText('Net sales were ¥1,280 million in fiscal 2025.\nThe company must submit the report by March 31, 2026.\nOperating income incresed to ¥96 million.', 'en.txt');
  const source = await loadPastedText('2025年度の売上高は1,250百万円でした。\n当社は2026年3月31日までに報告書を提出することができます。\n営業利益は96百万円に増加しました。', 'ja.txt');
  const made = plan(target, [source]), [packet] = made.packets, line = (role, start) => packet.text.split('=====').slice(1).join('=====').split('\n').find(text => text.includes(start));
  assert.equal(made.packets.length, 1);
  const answer = findings => JSON.stringify({ packet_id: 'KOSEI_P001', target_pages: [1], checked_pages: [1], checked_pages_all: true, no_findings_reason: '', read_error: '', findings });
  const typo = { page: 1, severity: 'medium', category: 'typo', issue_summary: 'つづりの誤り', quote: line('', 'incresed'), suggestion: line('', 'incresed').replace('incresed', 'increased'), suggestion_kind: 'replacement', reason: 'つづりが違います。' };
  const nuance = { page: 1, severity: 'high', category: 'nuance', issue_summary: 'REF1 では任意だが、TARGET_CHECK では義務になっている', quote: 'The company must submit the report', suggestion: 'The company may submit the report', suggestion_kind: 'replacement', reason: '原文は「できます」です。', reference_file: 'REF1', reference_pages: [1], reference_quote: '報告書を提出することができます' };
  const numeric = { page: 1, severity: 'high', category: 'number_mismatch', issue_summary: `売上高が原文と違う（${line('', '売上高').match(/⟦#[A-Z]+⟧/)[0]}）`, quote: line('', 'Net sales'), suggestion: '原文の売上高に合わせる', suggestion_kind: 'action', reason: '同じ年度の売上高です。', reference_file: 'REF1', reference_pages: [1], reference_quote: line('', '売上高') };
  const wrapped = `確認しました。\n\`\`\`json\n${answer([typo, nuance, numeric])}\n\`\`\`\nKOSEI_END`;
  const good = await importAnswer(wrapped, packet, made);
  assert.equal(good.findings.length, 3, JSON.stringify(good.rejected)); assert.deepEqual(good.checked, [1]);
  const byCategory = Object.fromEntries(good.findings.map(item => [item.category, item]));
  assert.equal(byCategory.typo.quote, 'Operating income incresed to ¥96 million.'); assert.equal(byCategory.typo.suggestion, 'Operating income increased to ¥96 million.');
  assert.equal(byCategory.nuance.reference_file, 'ja.txt'); assert.equal(byCategory.nuance.group, 'source'); assert.doesNotMatch(byCategory.nuance.issue_summary, /REF|TARGET/);
  assert.ok(byCategory.number_mismatch.quote.includes('1,280') && byCategory.number_mismatch.reference_quote.includes('1,250') && byCategory.number_mismatch.issue_summary.includes('1,250'));
  for (const item of good.findings) assert.doesNotMatch(JSON.stringify(item), /⟦|⟧/, '記号が利用者に見えている');

  // 文書に無い引用、直しても変わらない提案、同じ記号どうしの「違い」は落とす。
  const bad = await importAnswer(answer([
    { ...typo, quote: 'This sentence does not exist in the file.' }, { ...typo, suggestion: typo.quote }, { ...nuance, reference_quote: '原文に存在しない文です' },
    { page: 1, severity: 'high', category: 'number_mismatch', issue_summary: '営業利益が違う', quote: line('', 'incresed'), suggestion: '確認する', suggestion_kind: 'action', reason: '数値が一致しません。', reference_file: 'REF1', reference_pages: [1], reference_quote: line('', '営業利益') },
  ]), packet, made);
  assert.deepEqual(bad.findings, []); assert.deepEqual(bad.rejected.length, 4);
  assert.deepEqual((await importAnswer(answer([]), packet, made)).findings, []);
  await assert.rejects(importAnswer(answer([]).replace('KOSEI_P001', 'KOSEI_P009'), packet, made), /別の依頼/);
  await assert.rejects(importAnswer('申し訳ありません。', packet, made), /JSON/);
  await assert.rejects(importAnswer('{"packet_id":"KOSEI_P001"}', packet, made), /findings/);
  await assert.rejects(importAnswer('{"packet_id":"KOSEI_P001","read_error":"開けない","findings":null}', packet, made), /読み取れません/);
  assert.deepEqual(parseJsonLoose('{"findings":[{"a":"1行目\n2行目",}],}\nKOSEI_END'), { findings: [{ a: '1行目\n2行目' }] });

  // ---- まとめ ----
  {
    const base = { page: 1, severity: 'high', category: 'cross_value_mismatch', source: 'local', quote: 'Net sales were ¥1,280 million', suggestion: '', id: 'L-1' };
    const merged = mergeFindings([[base], [{ ...base, id: 'A-1', source: 'ai', category: 'number_mismatch', reference_quote: '売上高', reference_file: 'ja.txt' }, { ...base, id: 'A-2', source: 'ai', category: 'typo', suggestion: 'x' }, { ...base, id: 'A-3', source: 'ai', category: 'number_mismatch', page: 2 }], good.findings]);
    assert.equal(merged.find(item => item.id === 'L-1').source, 'local'); assert.equal(merged.find(item => item.id === 'L-1').reference_quote, '売上高');
    assert.ok(!merged.some(item => item.id === 'A-1')); assert.ok(merged.some(item => item.id === 'A-2')); assert.ok(merged.some(item => item.id === 'A-3'));
    // 同じ指摘が別の回からも来たら1つにする。
    assert.equal(mergeFindings([[], good.findings, good.findings]).length, 3);
  }
  console.log('Test-SerialPlanner: ok');
}
await main();
