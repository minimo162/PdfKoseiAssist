// Use the supplied synthetic PDF through the production loader. No UI, network or files written.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadDocument, tableToText } from '../js/doc-loaders.mjs';
import { runLocalChecks } from '../js/local-checks.mjs';

async function read(name) {
  return loadDocument(new Uint8Array(readFileSync(new URL('../docs/benchmarks/fixtures/' + name, import.meta.url))), name);
}
for (const [name, pages] of [['seiki', 26], ['long', 200]]) {
  const target = await read('aoi-' + name + '_en_TARGET.pdf');
  assert.equal(target.units.length, pages);
  const { coverage, findings } = runLocalChecks({ target });
  assert.ok(coverage.tablesChecked >= (pages > 100 ? 50 : 10));
  assert.equal(coverage.checkedUnitsLocal, pages);
  assert.deepEqual(findings.filter(f => f.category === 'sum_mismatch'), []);
  if (pages === 200) {
    assert.ok(findings.some(f => f.category === 'grammar' && /\bnumber of\b/i.test(f.quote)));
    for (const page of [90, 91, 92, 93]) {
      const unit = target.units[page - 1];
      const blocks = structuredClone(unit.blocks);
      const block = blocks.find(b => b.table);
      const subtotal = block.table.rows.find(row => /^Total /.test(row[0].text));
      for (const [index, cell] of subtotal.slice(1).entries()) {
        cell.numericValue = (index + 1) * 8701;
        cell.text = cell.numericValue.toLocaleString('en-US');
      }
      block.text = tableToText(block.table);
      const altered = { ...target, units: [{ ...unit, blocks }] };
      const actual = runLocalChecks({ target: altered }).findings.filter(f => f.category === 'sum_mismatch');
      assert.deepEqual(actual.map(f => f.stated_value).sort(), subtotal.slice(1).map(cell => cell.text).sort(), 'P' + page);
      for (const f of actual) {
        assert.equal(f.page, page);
        assert.match(f.reason, / \+ .* = /);
        assert.match(f.reason, /yen/i);
      }
    }
  }
  await target.pdfContext?.destroy?.();
  console.log('ok synthetic PDF', pages, 'pages,', coverage.tablesChecked, 'tables');
}
