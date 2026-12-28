// Offline, generated pairs. Alter only the value under test, not the checker.
import assert from 'node:assert/strict';
import { loadPastedText } from '../js/doc-loaders.mjs';
import { runLocalChecks, totalKind } from '../js/local-checks.mjs';
import { measurements, equalMeasures } from '../js/quantities.mjs';

const table = rows => rows.map(row => row.join('\t')).join('\n');
const check = async text => runLocalChecks({ target: await loadPastedText(text) }).findings;
async function expect(text, categories = []) {
  const findings = await check(text);
  assert.deepEqual(findings.map(f => f.category).sort(), [...categories].sort(), text + '\n' + JSON.stringify(findings));
  for (const f of findings) {
    assert.ok(f.quote && f.location_label && f.page && f.reason);
    assert.doesNotMatch(f.reason, /undefined|NaN|Infinity/);
  }
  return findings;
}
for (const [x, y, z] of [
  ['1億2,300万円', '¥123 million', '¥12.3 million'],
  ['2万3千円', '23,000 yen', 'US$23,000'],
  ['９０分', '1時間30分', '90秒'],
  ['1.5 kg', '1,500 g', '1,350 g'],
  ['3.5 m³', '3,500 L', '3,500 mL'],
  ['2.75 kilometres', '2,750m', '275 metres'],
  ['1,000 kWh', '1 MWh', '1 MW'],
  ['200 bps', '２ポイント', '2%'],
  ['3,600人', '3,600 participants', '3,600件'],
  ['△1,850万円', '-18.5 million yen', '18.5 million yen'],
  ['120営業日', '120 business days', '120 days'],
  ['3,600個', '3,600 units', '3,601 pieces'],
]) {
  const quantities = [x, y, z].map(s => {
    const [q] = measurements(s);
    assert.equal(q?.raw, s);
    return q;
  });
  assert.ok(equalMeasures(quantities[0], quantities[1]), x + ' ' + y);
  assert.ok(!equalMeasures(quantities[0], quantities[2]), x + ' ' + z);
}
for (const label of ['Summary', 'Summary of work', 'Totally revised', 'Meeting', '集計', '統計', '推計']) assert.equal(totalKind(label), '', label);
const sum = 'sum_mismatch', rate = 'rate_mismatch', product = 'product_mismatch';
const rowSet = [['Department', '2024', '2025'], ['East', 20, 40], ['West', 30, 60]];
await expect(table([...rowSet, ['Total sales', 50, 100]]));
await expect(table([...rowSet, ['Total sales', 90, 110]]), [sum, sum]);
await expect(table([...rowSet, ['Subtotal', 50, 100], ['North', 25, 35], ['South', 11, 12], ['Subtotal', 36, 47], ['Grand total', 86, 147]]));
await expect(table([...rowSet, ['Subtotal', 50, 100], ['North', 25, 35], ['South', 11, 12], ['Subtotal', 136, 147]]), [sum, sum]);
await expect(table([...rowSet, ['Total sales', 50, 100], ['Operating profit', 22, 44], ['Total earnings', 29, 56]]));
await expect(table([...rowSet, ['Unreported', '…', 'N/A'], ['Total', 75, 135]]));
await expect(table([...rowSet, ['Total regional sales', 50, 100], ['Total sales', 75, 135]]));
await expect(table([['Item', 'Current year'], ['Profit before tax', 650], ['Current income taxes', 31], ['Deferred income taxes', 11], ['Total income taxes', 43]]), [sum]);
await expect(table([['Item', 'Current year'], ['Profit before tax', 650], ['Current income taxes', 31], ['Deferred income taxes', 11], ['Total income taxes', 42]]));
await expect(table([['品目', '重量'], ['A', '２kg'], ['B', '900g'], ['合計', '2,900g']]));
await expect(table([['品目', '重量'], ['A', '２kg'], ['B', '900g'], ['合計', '2,300g']]), [sum]);
await expect(table([['品目', '数量'], ['A', '20件'], ['B', '3台'], ['合計', '30台']]));
await expect(table([['品目', '金額（円）'], ['返金', '△200'], ['売上', '700'], ['合計', '500']]));
await expect(table([['品目', '金額（円）'], ['返金', '△200'], ['売上', '700'], ['合計', '△500']]), [sum]);
for (const [name, headings] of [['箱', ['品名', '個数', '単価（円）', '金額（円）']], ['Drawings', ['Item', 'Qty', 'Unit price', 'Amount']]]) {
  await expect(table([headings, [name, 5, 1300, 6500]]));
  const [finding] = await expect(table([headings, [name, 5, 1300, 6510]]), [product]);
  assert.match(finding.reason, /5.*×.*1,300.*=.*6,500/);
}
await expect('商品\t個数\t単価（円）\t割引率\t金額（円）\n枕\t2\t1500\t10%\t2700\n布団\t1\t6000\t0%\t6000');
await expect('品名\t数量\t単価（ドル）\t金額（円）\n器具\t2\t500\t15,000');
await expect('期間\t前期\t当期\t増減（ポイント）\t増加率\n反応率\t20%\t25%\t5\t25%');
await expect('期間\t前期\t当期\t増減（ポイント）\t増加率\n反応率\t20%\t25%\t25\t5%', [rate, rate]);
await expect('対象\t前期\t当期\t増減率\n売上高\t120\t150\t125%', [rate]);
await expect('対象\t前期\t当期\t前年比\n売上高\t120\t150\t125%');
await expect('対象\t前期\t当期\t増減額\n受注数\t120\t130\t△10', [rate]);
await expect('対象\t前期\t当期\t減少額\n受注数\t130\t120\t10');
await expect('対象\t前期\t当期\t達成率\n受注数\t100\t180\t80%', [rate]);
await expect('拠点\t人数\t構成比\n東\t14\t30%\n西\t6\t70%\n合計\t20\t100%', [rate, rate]);
await expect('拠点\t人数\t構成比\n東\t14\t70%\n西\t6\t30%\n合計\t20\t100%');
console.log('ok business arithmetic, units and table boundaries');
