import assert from 'node:assert/strict';
import { makePdf, pdfPage } from './Test-MultiFormatAndLocalChecks.mjs';
import { loadDocument, loadPastedText, preparePdfCheckText, withRunningOnce } from '../js/doc-loaders.mjs';
import { buildReviewPlan, importAnswer, mergeFindings, toServerPacket } from '../js/serial-planner.mjs';
import { createReviewKit } from '../js/report-exporter.mjs';
import { runLocalChecks } from '../js/local-checks.mjs';
import { findNumberingIssues, findRepeatedWords, findSpellingVariants, findUnbalancedBrackets, detectNumberOfAgreementCandidate } from '../js/structural-checks.mjs';
import { isNoOpSuggestionFinding } from '../js/finding-quality.mjs';
import { sameNumbers } from '../js/answer-checks.mjs';
import { isMaskedPlaceholderOnlyMismatchFinding } from '../js/review-merge.mjs';

const doc = (...texts) => ({ language: 'en', unitKind: 'page', format: 'txt', units: texts.map((plainText, i) =>
  ({ plainText, unitNumber: i + 1, unitLabel: String(i + 1), blocks: [{ text: plainText, blockId: 'b' + i }] })) });
const plan = (target, options = {}, references = []) => buildReviewPlan({ target, options, references, seed: 7 });
const ai = async (made, change, expected, packet = made.packets[0], extra = {}) => {
  const claim = { page: 1, category: 'typo', quote: 'infomation', suggestion: 'information', reason: '綴りが誤っています。', ...change };
  const result = await importAnswer(JSON.stringify({ findings: [claim], checked_pages_all: true, ...extra }), packet, made);
  assert.equal(result.findings.length, expected, JSON.stringify({ claim, result }));
  return result;
};
const pages = ['Alpha', 'Beta', 'Gamma'].map(name => pdfPage([name + ' report.'], { header: 'Header the the', footer: 'Footer the the' })
  .map(item => item.y === 780 ? { ...item, y: 680 } : item));
const pdf = await loadDocument(makePdf(pages), 'guard.pdf');
assert.match(pdf.units[0].plainText, /Header/);
assert.equal(pdf.units[0].blocks.filter(block => block.running).length, 2);
assert.equal(runLocalChecks({ target: pdf }).findings.length, 2);
const pdfPlan = plan(pdf);
const packetText = made => made.packets.map(packet => packet.text).join('\n');
for (const label of ['Header', 'Footer']) {
  const quote = label + ' the the';
  assert.equal(packetText(pdfPlan).split(quote).length - 1, 1);
  await ai(pdfPlan, { quote, suggestion: label + ' the', reason: 'the が重複しています。' }, 1);
}

// 欄外の数値が変わっても、ページ番号との対応がなければ各ページを検査する。
async function checkMargins(labels, role, runningPages = [], folio = false) {
  const target = await loadDocument(makePdf(labels.map((label, i) => [
    { text: label, x: 50, y: role === 'header' ? 815 : 25, size: 8 },
    { text: 'Body ' + (i + 1), x: 50, y: 680, size: 10 },
  ])), 'margins.pdf');
  const checked = withRunningOnce(target);
  const keys = new Set();
  labels.forEach((label, i) => {
    const block = target.units[i].blocks.find(item => item.text === label);
    assert.equal(block?.type, role, label);
    const running = runningPages.includes(i + 1);
    assert.equal(!!block.running, running, label);
    if (running && !folio) keys.add(block.runningKey);
    assert.equal(checked.units[i].checkText.includes(label), !running || (!folio && i + 1 === runningPages[0]), label);
  });
  if (runningPages.length && !folio) assert.equal(keys.size, 1);
}
await checkMargins(['小計 300', '小計 450', '小計 999'], 'footer');
await checkMargins(['当月の売上高は 120', '当月の売上高は 340', '当月の売上高は 560'], 'footer');
const years = ['Annual Report 2023', 'Annual Report 2024', 'Annual Report 2023'];
await checkMargins(years, 'header');
await checkMargins([...years, years[0]], 'footer', [1, 3, 4]);
await checkMargins(['300 subtotal', '450 subtotal', '999 subtotal'], 'header');
await checkMargins(Array(3).fill('Sample Annual Review'), 'header', [1, 2, 3]);
await checkMargins(['1 / 3', '2 / 3', '3 / 3'], 'footer', [1, 2, 3], true);
await checkMargins(['1 / 3', '2 / 4', '3 / 5'], 'footer');
await checkMargins(['Sample Report - 11', 'Sample Report - 12', 'Sample Report - 13'], 'footer', [1, 2, 3]);
await checkMargins(['11 Sample Report', '12 Sample Report', '13 Sample Report'], 'header', [1, 2, 3]);

const once = await loadDocument(makePdf([pdfPage(['Please check the the report.'], { header: 'Title is is wrong' })]), 'title.pdf');
assert.equal(runLocalChecks({ target: once }).findings.length, 2);
assert.match(plan(once).packets[0].text, /Title is is/);

// 同じ欄外ブロック内にある単発見出しを残す。
const mixed = await loadDocument(makePdf(['Alpha', 'Beta', 'Gamma'].map(name =>
  pdfPage([name + ' is is here.'], { header: 'Header the the' }))), 'mixed.pdf');
assert.equal(runLocalChecks({ target: mixed }).findings.length, 4);
assert.equal(packetText(plan(mixed)).match(/Header/g).length, 1);

const cell = (text, x, y) => ({ text, x, y, size: 10 });
const continued = await loadDocument(makePdf(['A', 'C', 'E'].map(name => [
  ['Item', 'East', 'West', 'Total'], [name, '100', '200', '300'],
  [name + '2', '200', '200', '480'], [name + '3', '200', '200', '400']
].flatMap((row, i) => row.map((text, j) => cell(text, 60 + j * 130, 785 - i * 16))))), 'continued.pdf');
for (const unit of continued.units) {
  const rows = unit.blocks.find(block => block.table).table.rows;
  assert.deepEqual(rows[0].map(c => c.text), ['Item', 'East', 'West', 'Total']);
  assert.equal(rows.length, 4);
}
assert.deepEqual(runLocalChecks({ target: continued }).findings.map(f => [f.category, f.page, f.quote]),
  ['A', 'C', 'E'].map((name, i) => ['sum_mismatch', i + 1, name + '2 | 200 | 200 | 480']));
const ranged = await loadDocument(makePdf([1, 2, 3, 4].map(n => [
  cell('Report the the draft', 60, 815), cell('Body ' + 'ABCD'[n - 1], 60, 600), cell('- ' + (n + 10) + ' -', 280, 22)
])), 'range.pdf');
assert.deepEqual(runLocalChecks({ target: ranged, units: new Set([2, 3]) }).findings.map(f => f.page), [2]);
const rangeText = packetText(plan(ranged, { targetRange: '2-3' }));
assert.equal(rangeText.match(/draft/g).length, 1);
assert.doesNotMatch(rangeText, /- (?:12|13) -/);

const realWrap = await loadDocument(makePdf([pdfPage(['informa-', 'tion is useful.', 'Read the information.'])]), 'wrap.pdf');
assert.match(realWrap.units[0].checkText, /^information is useful/);
assert.ok(realWrap.units[0].wrappedHyphens.length);
await ai(plan(realWrap), { quote: 'information is useful', suggestion: 'informa-tion is useful' }, 0);

const { findQuote } = createReviewKit();
for (const raw of ['informa-\ntion', 'short-\nterm', 'year-\nend', 'decision-\nmaking']) {
  const joined = raw.replace('-\n', ''), dashed = raw.replace('\n', '');
  for (const witness of ['', raw.startsWith('informa') ? joined : dashed]) {
    const target = doc(raw + ' infomation', witness);
    target.format = 'pdf';
    preparePdfCheckText(target.units.map(unit => Object.assign(unit, { text: unit.plainText })));
    const made = plan(target), form = witness || dashed;
    assert.equal(target.units[0].checkText, form + ' infomation');
    assert.ok(findQuote([{ text: raw }], form));
    assert.equal(findSpellingVariants(target.units).length, 0);
    await ai(made, { quote: form, suggestion: form === joined ? dashed : joined, reason: '綴りが異なります。' }, 0);
    await ai(made, { quote: form, suggestion: '「' + joined + '」に統一する', suggestion_kind: 'action' }, 0);
    await ai(made, {}, 1);
  }
}
const made = plan(doc('The infomation from alpha near beta is here. We use alot and a  lot. 共通の箇所です。', 'Unique target. 共通の箇所です。'));
assert.equal(Object.keys(toServerPacket(made.packets[0])).length, 9);
assert.match(made.packets[0].prompt, /折り返しハイフン/);
assert.doesNotMatch(made.packets[0].prompt, /[\x60*]|^[-#] /m);
for (const confidence of [0, 0.2, 0.49]) assert.equal((await ai(made, { confidence }, 0)).rejected[0].why, 'low-confidence');
for (const confidence of [0.5, 0.7, undefined]) assert.equal((await ai(made, { confidence }, 1)).findings[0].confidence, confidence ?? 0.7);
for (const reason of ['', ' 。！？', '確認してください']) assert.equal((await ai(made, { reason, suggestion: '' }, 0)).rejected[0].why, 'empty-claim');
await ai(made, { suggestion: '', reason: '助詞が抜けています' }, 1);
const style = plan({ ...doc('費用を計上した。'), language: 'ja' });
for (const reason of ['誤りではないが、こちらの方が自然です', '間違いではありませんが', '文法的には正しいが', 'どちらでも通じるが', '好みの問題', '誤りではありません', '間違いではない', '文法上は問題ない', 'どちらでも正しい', 'このままでも問題ない', 'このままでも通じる']) {
  assert.equal((await ai(style, { quote: '費用を計上した', suggestion: '支出を記録した', reason }, 0)).rejected[0].why, 'optional-style');
  await ai(made, { reason }, 1);
}
for (const reason of ['助詞が誤っています。こちらの方が自然です', '文法の誤りで、こちらの方が自然です', '誤字です。こちらの方が自然です']) await ai(made, { reason }, 1);
await ai(made, { quote: 'alot', suggestion: 'a lot', reason: '「alot」は「a lot」のスペース抜けです。' }, 1);
await ai(made, { quote: 'a  lot', suggestion: 'a lot' }, 0);
for (const quote of ['beta…alpha', 'alpha...alpha', 'fo', 'alpha…欠…beta']) await ai(made, { quote }, 0);
await ai(made, { quote: 'alpha…beta' }, 1);
await ai(plan(doc('alpha' + '遠'.repeat(300) + 'beta')), { quote: 'alpha...beta' }, 0);
assert.equal((await ai(made, { page: 15 }, 1)).findings[0].page, 1);
assert.equal((await ai(made, { page: 99, quote: '共通の箇所' }, 1)).findings[0].needs_human_review, true);
await ai(made, { page: 99, quote: 'The' }, 0);
await ai(made, { page: 15, quote: 'not present' }, 0);
assert.equal((await ai(made, { page: undefined, quote: '共通の箇所' }, 1)).findings[0].needs_human_review, true);
await ai(made, { page: 2, quote: '共通の箇所' }, 1);
for (const page of [1, undefined]) assert.equal((await ai(made, { page, quote: 'Unique target' }, 1)).findings[0].page, 2);
const split = plan(doc('文'.repeat(7900) + 'infomation。' + '次'.repeat(1200)), { depth: 'thorough' });
assert.match(split.packets[2].text, /infomation/);
await ai(split, {}, 0, split.packets[2]);
await ai(split, {}, 1, split.packets[1]);
for (const read_error of [true, '添付ファイルを開けません']) assert.deepEqual((await ai(made, {}, 0, undefined, { read_error })).checked, []);
await ai(made, {}, 1, undefined, { read_error: 'P.2は図表の数値が抽出本文にないため確認できません。' });
await ai(made, {}, 1, undefined, { read_error: '資料の図3は読み取れませんでした。' });
const amounts = plan(doc('Sales 1250 and sales 1520.'));
const numeric = { category: 'number_mismatch', quote: 'Sales 1250', suggestion: '照合する', suggestion_kind: 'action' };
for (const reason of ['伏字になっており確認できない', 'マスクされているため照合不可', '伏字記号が異なる']) {
  assert.ok(isMaskedPlaceholderOnlyMismatchFinding({ ...numeric, reason }));
  await ai(amounts, { ...numeric, reason, compared_values: [{ quote: '1250' }, { quote: '9999' }] }, 0);
}
await ai(amounts, { ...numeric, reason: '伏字記号が異なる', compared_values: [{ quote: '1250' }, { quote: '1520' }] }, 1);
for (const sign of ['△', '▲', '-']) {
  assert.equal(sameNumbers(sign + '100 と 100'), false);
  await ai(plan(doc('Sales ' + sign + '100 versus 100')), { ...numeric, quote: 'Sales ' + sign + '100 versus 100', reason: sign + '100 と 100 の符号が違う' }, 1);
}
assert.ok(sameNumbers('△100 と -100'));

const paired = plan(doc('Sales 100'), {}, [doc('売上 200')]);
const comparison = { ...numeric, quote: 'Sales 100', reference_quote: '売上 200' };
await ai(paired, { ...comparison, reason: 'マスクされているため照合不可' }, 0);
await ai(paired, { ...comparison, reason: '原文と金額が異なる' }, 1);
assert.equal((await ai(amounts, { category: 'other', quote: 'Sales 1250', suggestion: '', reason: '伏字になっており確認できない' }, 0)).rejected[0].why, 'placeholder-only');
await ai(plan(doc('入力値はマスクされる。入力値はそのまま表示される。')), {
  category: 'logic', quote: '入力値はそのまま表示される', suggestion: '記述をそろえる',
  reason: '前の説明では入力値はマスクされるとしており、記述が異なります。'
}, 1);
await ai(made, { category: 'formatting', reason: '通貨記号が異なる' }, 1);
const symbols = amounts.packets[0].text.match(/⟦#[A-Z]+⟧/g);
assert.equal(symbols.length, 2);
await ai(amounts, { ...numeric, reason: '伏字記号が異なる', compared_values: symbols.map(quote => ({ quote })) }, 1);
await ai(amounts, { ...numeric, reason: '伏字記号が異なる', compared_values: [{ quote: '1250' }, { quote: '152' }] }, 0);
await ai(amounts, { ...numeric, reason: '伏字記号が異なる', compared_values: [{ quote: '1250' }, { quote: '1520', page: 99 }] }, 0);
const sourceFinding = { id: 'A-existing', page: 1, source: 'ai', category: 'number_mismatch', quote: 'Sales 1250', reference_file: 'a', reference_quote: '売上 1520' };
assert.equal(mergeFindings([[sourceFinding, sourceFinding]]).length, 1);
const distinct = mergeFindings([[sourceFinding, { ...sourceFinding, reference_file: 'b', reference_quote: '売上 1200' }]]);
assert.equal(new Set(distinct.map(item => item.id)).size, 2);
assert.equal(distinct[0].id, sourceFinding.id);
assert.ok(isNoOpSuggestionFinding({ quote: 'a\nlot', suggestion: 'a lot' }));
assert.ok(isNoOpSuggestionFinding({ quote: 'infor\nmation', suggestion: 'information' }));
assert.ok(!isNoOpSuggestionFinding({ quote: 'alot', suggestion: 'a lot' }));
assert.ok(isNoOpSuggestionFinding({ quote: 'T otal', suggestion: 'Total' }));

const local = async (text, source) => runLocalChecks({ target: await loadPastedText(text), references: source ? [await loadPastedText(source)] : [] }).findings;
for (const name of ['単価', '平均', '構成比', '割合', '最高', '最低', '最大', '最小', '中央値', '指数', '数量', '金額', '売上', '件数']) {
  const rows = '項目\t東\t西\t合計\n' + name + '\t100\t200\t180\nその他\t100\t200\t300';
  assert.equal((await local(rows)).filter(f => f.category === 'sum_mismatch').length, ['数量', '金額', '売上', '件数'].includes(name) ? 1 : 0, name);
}
for (const [a, b] of [['当期', '子会社'], ['連結', '単体'], ['国内', '海外'], ['A事業', 'B事業'], ['連結', '連結']]) {
  for (const sep of ['は', ' ']) {
    const findings = await local(a + 'の売上高' + sep + '1,250百万円。\n\n' + b + 'の売上高' + sep + '1,520百万円。');
    assert.equal(findings.filter(f => f.category === 'cross_value_mismatch').length, a === b && sep !== ' ' ? 1 : 0, a + b + sep);
  }
}
assert.equal((await local('2026年12月31日から1月1日（金）')).length, 0);
assert.equal((await local('2026年12月31日から1月1日（木）')).length, 1);
assert.equal((await local('Product model 3680', '受付番号 3860')).length, 0);
assert.equal((await local('Extension 3680', '内線 3860')).length, 1);
assert.equal((await local('Deadline: May 18, 2026', '承認日：2026年5月15日')).length, 0);
assert.equal((await local('Approval: May 18, 2026', '承認日：2026年5月15日')).length, 1);
const decrease = '項目\t前期\t当期\t減少率\n売上\t100\t80\t20%\n利益\t100\t75\t';
assert.equal((await local(decrease + '25%')).length, 0);
assert.equal((await local(decrease + '35%')).length, 1);
const target = await loadPastedText('Category\tEast\tWest\nSales\t100\t200\nProfit\t300\t400');
const refs = await Promise.all([410, 420].map(x => loadPastedText('部門\t東\t西\n売上高\t100\t200\n営業利益\t300\t' + x)));
assert.equal(runLocalChecks({ target, references: refs }).findings.length, 1);
assert.equal(runLocalChecks({ target, references: refs.slice(0, 1) }).findings.length, 1);
assert.equal((await local('連結の売上高は1,250百万円。連結の売上高は1,520百万円。')).length, 0);
assert.equal((await local('連結の売上高は1,250百万円。単体の売上高は1,520百万円。')).length, 0);
assert.ok(!detectNumberOfAgreementCandidate('The number of users is low and prices are high.', 1));
for (const text of ['(see https://example.com/path)', '（詳細はhttps://example.jp/a）をご覧ください', '(https://example.com/a).', 'https://example.test/a(b', '[0, 1)', '(0, 1]', '[-1.5, 2.5)', '(https://example.test/path)']) assert.equal(findUnbalancedBrackets(text).length, 0, text);
for (const text of ['[サンプル', '(サンプル']) assert.equal(findUnbalancedBrackets(text).length, 1);
for (const verb of ['log', 'sign', 'check', 'fill', 'opt', 'step', 'hand', 'turn']) assert.equal(findRepeatedWords('Please ' + verb + ' in in the portal.').length, 0);
assert.equal(findRepeatedWords('He had had that that day.').length, 0);
for (const text of ['Please check the the portal.', 'This is is wrong.']) assert.equal(findRepeatedWords(text).length, 1);
assert.ok(!detectNumberOfAgreementCandidate('The number of people who are ready is low.', 1));
assert.ok(detectNumberOfAgreementCandidate('The number of people are low.', 1));
for (const text of ['バリュ社とバリュー', 'バリュ株式会社のバリュー', 'The Programme Office and a program', 'Centre Point and a center']) assert.equal(findSpellingVariants(doc(text).units).length, 0, text);
for (const text of ['バリュ社とバリュー社', 'バリュ株式会社とバリュー株式会社', 'programme and program', 'The Programme Office and The Program Office']) assert.equal(findSpellingVariants(doc(text).units).length, 1, text);
const articles = '第1条（目的）\n第2条（期間）\n';
const figures = '図1 概要\n図2 詳細\n';
for (const text of ['本文で第38条を参照', articles + '借地借家の第38条、民法上の第90条、定款の第12条', figures + '他の地図3を見る。組織図3、路線図3、設計図3、平面図3、配線図3']) assert.equal(findNumberingIssues(doc(text).units).length, 0, text);
assert.equal(findNumberingIssues(doc(articles + '本件は第9条を参照').units).length, 0);
for (const text of [articles + '第3条（責任）\n本件は第9条を参照', articles + '第4条（期間）', ...['（図3参照）', '次頁図3', '詳細図3', '右の図3', '図3に示す'].map(s => figures + s)]) assert.equal(findNumberingIssues(doc(text).units).length, 1, text);
const japanese = plan({ ...doc('当社は販売をを行う。意外の費用を計上した。サージカル・マスクを販売。'), language: 'ja' });
for (const reason of ['「を」が重複しています。', 'このままでも通じますが誤りです。', '好みの問題ではなく、「を」の重複という誤りです。']) {
  await ai(japanese, { quote: 'をを', suggestion: 'を', reason }, 1);
}
for (const reason of ['「を」が二重です。このほうが読みやすくなります。', '「を」が余分です。削除した方が自然です。', '「を」の誤りではないでしょうか。']) {
  await ai(japanese, { quote: '当社は販売をを行う。', suggestion: '当社は販売を行う。', reason }, 1);
}
await ai(japanese, { quote: '意外の費用', suggestion: '以外の費用', reason: '「以外」とする方が自然です。' }, 1);
for (const reason of ['この方が自然です', '「販売する」という表現も検討できます', '「販売する」と言い換えることも可能です']) {
  await ai(japanese, { quote: '費用を計上した', suggestion: '支出を記録した', reason }, 0);
}
await ai(japanese, { page: 15, quote: 'サージカル・マスク', suggestion: 'サージカルマスク', reason: '文書内で『サージカルマスク』と表記ゆれしています' }, 1);
for (const field of ['quote', 'reference_quote', 'referenceQuote']) for (const word of ['サージカル・マスク', '伏字', '記号']) {
  assert.equal(isMaskedPlaceholderOnlyMismatchFinding({ ...numeric, [field]: word, reason: word + 'が異なる' }), false);
}
for (const reason of ['マスクの形状が異なる', '記号が異なる', 'マスク製品の数値が不一致']) assert.equal(isMaskedPlaceholderOnlyMismatchFinding({ ...numeric, reason }), false);
for (const reason of ['秘匿されているため比較できない', '数値が隠されているため確認できません', '伏字になっているため照合できない', 'placeholder mismatch', '⟦#ABC⟧が異なる']) assert.ok(isMaskedPlaceholderOnlyMismatchFinding({ ...numeric, reason }));
await ai(split, { page: 15 }, 0, split.packets[2]);
const mixedPrompt = plan({ ...doc('日本語とEnglish'), language: 'mixed' }).packets[0].prompt;
assert.match(mixedPrompt, /日本語と英語が混ざった業務文書です/);
assert.doesNotMatch(mixedPrompt, /[\x60*]|^[-#] /m);

const additive = ['Share-based payments', '効率化投資', '最大手向け売上', '比率改善額', '単価差損益', '最高級品売上', '最小ロット数', 'Average sales', 'Share expense'];
const stats = ['営業利益率（%）', '構成比', '前年比', '前月比', '対比', '平均単価(円)', '平均気温', '最大値', '最低気温', '最高気温', 'Unit price', 'Market share', 'Average', 'Median', 'Ratio', 'Rate', 'Margin', 'Percentage', 'Pct', 'Share'];
for (const label of [...additive, ...stats]) {
  const rows = '項目\t東\t西\t合計\n' + label + '\t100\t200\t180\nその他\t100\t200\t300';
  assert.equal((await local(rows)).filter(f => f.category === 'sum_mismatch').length, Number(additive.includes(label)), label);
}
for (const text of ['目標 1,250百万円を掲げます。\n\n目標 1,520百万円の案件もあります。', 'A店の売上高 1,250百万円。\n\nB店の売上高 1,520百万円。', '東京支店の売上高は1,250百万円です。\n\n大阪支店の売上高は1,520百万円です。']) assert.equal((await local(text)).length, 0, text);
const crossCount = findings => findings.filter(f => f.category === 'cross_value_mismatch').length;
for (const suffix of ['支店', '店', '拠点', '営業所', '工場', '本部', '部', '課', '事業', 'セグメント', '社']) {
  assert.equal(crossCount(await local('A' + suffix + 'の営業利益は1,250百万円。\n\nB' + suffix + 'の営業利益は1,520百万円。')), 0, suffix);
}
const tableProfit = header => '業績（単位：百万円）\n\n項目\t' + header + '\n営業利益\t1,250\n売上高\t2,000\n\n';
for (const scope of ['', '当社の', '弊社の', '連結の', '単体の', '個別の', '子会社の', '親会社の', '関連会社の', '国内の', '海外の']) {
  const expected = Number(['', '当社の', '弊社の', '連結の'].includes(scope));
  const sentence = scope + '営業利益は1,520百万円です。';
  for (const prefix of [tableProfit('2026年度'), tableProfit('金額'), '営業利益は1,250百万円です。\n\n']) assert.equal(crossCount(await local(prefix + sentence)), expected, prefix + sentence);
}
for (const [a, b] of [['2025年度', '2026年度'], ['前期', '当期']]) {
  for (const prefix of [tableProfit(a), a + 'の営業利益は1,250百万円です。\n\n']) assert.equal(crossCount(await local(prefix + b + 'の営業利益は1,520百万円です。')), 0);
}
for (const [second, count] of [['連結の営業利益', 0], ['単体の営業利益', 0], ['連結の売上高', 0]]) {
  const pageDoc = { ...doc('連結の営業利益は800百万円です。', second + 'は850百万円です。'), language: 'ja' };
  assert.equal(crossCount(runLocalChecks({ target: pageDoc }).findings), count, second);
}
for (const [a, b, count] of [
  ['連結', '連結', 1], ['連結', '子会社', 0], ['東京支店', '東京支店', 1], ['東京支店', '大阪支店', 0],
  ['4月の国内', '5月の国内', 0], ['中間期の連結', '通期の連結', 0], ['修正前の連結', '修正後の連結', 0]
]) {
  const pages = { ...doc(a + 'の営業利益は1,250百万円です。', b + 'の営業利益は1,520百万円です。'), language: 'ja' };
  assert.equal(crossCount(runLocalChecks({ target: pages }).findings), count, a + '/' + b);
}
for (const prefix of [...'上下右左次前後本同当別付附各', '前掲', '後掲', '上記', '下記', '前記', '後記', '別紙', '別添']) assert.equal(findNumberingIssues(doc(figures + prefix + '図3を参照。').units).length, 1, prefix);
for (const noun of '地図 路線図 組織図 構内図 配線図 配置図 設計図 平面図 断面図 立面図 展開図 海図 星図 天気図 系図 絵図 縮図 略図 意図 合図 指図 企図 構図 全体図 概念図'.split(' ')) assert.equal(findNumberingIssues(doc(figures + noun + '3を参照。').units).length, 0, noun);
console.log('Test-FalsePositiveGuards: PASS');
