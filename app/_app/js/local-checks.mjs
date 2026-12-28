// 端末の中だけで行う検算・日付・表記の確認。通信はしない。伏字にする前の NormalizedDocument を読む。
// 方針: 計算の前提（どの行を足すか、どの列が前期か）を言い切れないときは指摘しない。
import { normalizeCjkVariants, parseNumericText, withRunningOnce } from './doc-loaders.mjs';
import { yearStarts } from './number-mask.mjs';
import { JP_SCALE, adjusted, approximate, describeUnit, formatValue, inUnit, isCurrency, isRateUnit, measurements, sameFamily } from './quantities.mjs';
import {
  detectNumberOfAgreementCandidate, findUnbalancedBrackets, findRepeatedWords, findSpellingVariants, findNumberingIssues,
} from './structural-checks.mjs';

const CATEGORY_LABELS = {
  sum_mismatch: '合計の不一致', product_mismatch: '計算の不一致', hardcoded_total: '合計の直接入力', rate_mismatch: '増減・比率の不一致',
  cross_value_mismatch: '同じ項目の値の不一致', unit_conversion_mismatch: '原文との数値の不一致', date_weekday_mismatch: '日付・曜日の誤り', date_mismatch: '原文との日付の不一致',
  notation: '表記', numbering: '番号・参照', grammar: '文法',
};
const GROUPS = { unit_conversion_mismatch: 'source', date_mismatch: 'source', notation: 'term', numbering: 'term', grammar: 'text' };

// ---- 文字と数 ---------------------------------------------------------------
// 長さを変えずに全角の数字・記号だけを半角へ寄せる（位置を元の文へ戻せるようにする）。
const fold = text => String(text ?? '').replace(/[０-９，．％（）＋：／　]/g, ch => (ch === '　' ? ' ' : String.fromCharCode(ch.charCodeAt(0) - 0xfee0))).replace(/[−–—]/g, '-').replace(/￥/g, '¥');
const compact = text => String(text ?? '').normalize('NFKC').replace(/[\s​]+/g, '').toLowerCase();
const comma = (value, decimals = 0) => { const [whole, rest] = Math.abs(value).toFixed(decimals).split('.'); return `${value < 0 && Number(Math.abs(value).toFixed(decimals)) ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${rest ? `.${rest}` : ''}`; };
function hash(text) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (const ch of String(text)) { const c = ch.codePointAt(0); a = Math.imul(a ^ c, 0x01000193) >>> 0; b = Math.imul(b ^ c, 0x85ebca6b) >>> 0; }
  return a.toString(36) + b.toString(36);
}
/** 同じ文書・同じ箇所の指摘には毎回同じ id を付ける（対応済みの記録を読み直しても引き継ぐため）。 */
export const stableFindingId = (prefix, ...parts) => `${prefix}-${hash(parts.map(compact).join('|'))}`;

export function locationOf(unit, block = null, address = '') {
  const base = unit.sheetName ? `シート「${unit.sheetName}」` : unit.unitLabel;
  if (address) return `${base} ${address}`;
  if (!block?.table) return base;
  const tables = unit.blocks.filter(item => item.table);
  return tables.length > 1 ? `${base} 表${tables.indexOf(block) + 1}` : `${base} 表`;
}
function makeFinding(type, { unit, block = null, cell = null, severity = 'high', summary, quote, suggestion = '', kind = '', reason, reference = null, confidence = 0.95, scope = '', key = '', stated = cell?.text || '' }) {
  const address = cell?.address || '';
  return {
    id: stableFindingId('L', type, unit?.unitNumber, address, quote, key || summary), page: unit?.unitNumber || 1, location_label: unit ? locationOf(unit, block, address) : '文書全体',
    cell_address: address, block_id: block?.blockId || '', severity, group: GROUPS[type] || 'numeric', category: type, category_label: CATEGORY_LABELS[type] || '確認', source: 'local',
    issue_summary: summary, quote: String(quote || '').slice(0, 400), suggestion, suggestion_kind: suggestion ? kind || 'replacement' : '', reason,
    reference_file: reference?.document?.fileName || '', reference_page: reference?.unit?.unitNumber || null,
    reference_location_label: reference?.unit ? locationOf(reference.unit, reference.block, reference.cell?.address || '') : '', reference_quote: String(reference?.quote || '').slice(0, 400),
    // 文書に書かれていた、誤りと判定した値そのもの。同じ誤りを指す AI の指摘を見分けるのに使う。
    stated_value: String(stated).slice(0, 80),
    review_status: 'open', issue_scope: scope || (GROUPS[type] === 'source' ? 'translation_consistency' : 'document_check'), confidence, needs_human_review: severity !== 'high',
  };
}

// ---- 表の読み取り -------------------------------------------------------------
const RATE_HEADER = /率|割合|比(?:$|[（(])|比率|平均|単価|構成比|シェア|利回り|順位|倍率|[%％]|\bavg\b|average|\brate\b|ratio|margin|per\s|price|share\b|yoy|\bpct\b/i;
const CODE_HEADER = /コード|番号|^no\.?$|^#$|\bid\b|\bcode\b|年月日|日付|^年$|\bdate\b|電話|郵便/i;
const QUANTITY_HEADER = /数量|個数|人数|工数|時間数|台数|件数|\b(?:qty|quantity|hours|units)\b/i, UNIT_PRICE_HEADER = /単価|unit\s*(?:price|cost)|\bprice\b|\brate\b/i, AMOUNT_HEADER = /金額|小計|合計|amount|subtotal|total|line\s*cost/i;
const PARTIAL_TABLE = /主な|主要|抜粋|一部|上位|ベスト|省略|明細略|\btop\s*\d|\b(?:major|selected|excerpt|omitted|partial|sample)\b/i;
const isYear = parsed => parsed && (!parsed.suffix || parsed.suffix === '年') && parsed.decimals === 0 && parsed.value >= 1900 && parsed.value <= 2100;

export function totalKind(label) {
  const text = compact(label).replace(/[（(【\[].*$/, '').replace(/^[■●・*※<>＜＞\-]+/, '');
  if (!text) return '';
  if (/^(?:差引|差引額|差引残高|差引合計|純計|純額|net|nettotal)$/.test(text)) return 'net';
  if (/(?:小計|中計)(?:額|金額|数|件数|人数)?$|^sub-?total/.test(text)) return 'sub';
  if (/(?:会|設|統|時|家|推|集|余|累)計(?:額)?$/.test(text)) return '';
  if (/(?:総合計|総計|合計|計)(?:額|金額|数|件数|人数)?$/.test(text) || /^(?:合計|総計|総額)/.test(text) || /^(?:grandtotal|total|sum)$/.test(text) || /^(?:grand\s+)?total\b|\btotal\s*(?:$|\()/i.test(fold(label).trim())) return /総|grand/.test(text) ? 'grand' : 'total';
  return '';
}
function numberOf(cell) {
  if (!cell || cell.isDate) return null;
  const parsed = parseNumericText(cell.text);
  if (cell.address && cell.numericValue !== null && cell.numericValue !== undefined && (cell.formula || !parsed || /\d/.test(cell.text))) {
    // Excel は表示の丸めではなく中の値で検算し、許容する差だけ表示の桁から決める。
    const percent = /[%％]/.test(cell.text), shown = parsed ? Math.abs(parsed.value) : NaN, actual = Math.abs(cell.numericValue) * (percent ? 100 : 1);
    const power = shown > 0 && actual > 0 ? Math.round(Math.log10(actual / shown) / 3) * 3 : 0;
    return { value: cell.numericValue * (percent ? 100 : 1), decimals: parsed?.decimals ?? 0, unit: 10 ** (power - (parsed?.decimals ?? 0)), percent, suffix: parsed?.suffix || '', shown: cell.text };
  }
  return parsed ? { ...parsed, unit: 10 ** -parsed.decimals, shown: cell.text } : null;
}
const isBlank = cell => !cell || /^[\s\-－―ー–—]*$/.test(cell.text);
export function readTable(block, context = '') {
  const rows = block.table.rows.map(cells => ({ cells, byColumn: new Map(cells.map(cell => [cell.col, cell])) }));
  const covered = new Map();
  for (const cell of block.table.rows.flat()) if (cell.rowSpan > 1) for (let r = cell.row + 1; r < cell.row + cell.rowSpan; r++) covered.set(`${r}:${cell.col}`, cell);
  let body = false;
  for (const row of rows) {
    row.number = row.cells[0]?.row ?? 0;
    row.numbers = new Map(row.cells.map(cell => [cell.col, numberOf(cell)]).filter(entry => entry[1]));
    const values = [...row.numbers.values()];
    // 年度だけが並ぶ行は見出し。
    row.isHeader = !values.length || (!body && values.every(isYear) && row.cells.length > 1 &&
      !row.cells.some(cell => totalKind(cell.text)) && (values.length > 1 || !rows.indexOf(row) || /年/.test(values[0].shown)));
    if (!row.isHeader) body = true;
    // 罫線の代わりに - を並べた行は無視する。
  }
  const first = rows.findIndex(row => !row.isHeader);
  if (first < 0) return null;
  const headers = rows.slice(0, first), data = rows.slice(first);
  const columns = [...new Set(data.flatMap(row => [...row.numbers.keys()]))].sort((a, b) => a - b);
  const headerOf = new Map(columns.map(col => [col, headers.map(row => {
    const cell = row.byColumn.get(col) || row.cells.find(item => item.colSpan > 1 && item.col <= col && col < item.col + item.colSpan);
    return cell && !(row.cells.length === 1 && row.cells[0].colSpan === 1 && rows.length > 2 && headers.length > 1) ? cell.text : '';
  }).filter((text, i, all) => text && text !== all[i - 1]).join(' ').trim()]));
  for (const row of data) {
    const texts = row.cells.filter(cell => !row.numbers.has(cell.col) && !isBlank(cell));
    row.label = (texts[0] || covered.get(`${row.number}:${Math.min(...columns)}`))?.text || '';
    row.labels = texts.map(cell => cell.text);
    row.labelFor = col => texts.filter(cell => cell.col < col).pop()?.text || row.label;
    row.kind = row.labels.map(totalKind).find(Boolean) || '';
  }
  const table = { block, rows, headers, data, columns, headerOf, text: `${block.table.title || ''} ${context}` };
  table.caption = tableUnit(table);
  table.units = new Map(columns.map(col => [col, columnUnit(headerOf.get(col), table.caption)]));
  return table;
}
const rowQuote = (row, cell) => (cell.address ? cell.text : row.cells.length <= 7 ? row.cells.map(item => item.text.replace(/\s+/g, ' ')).join(' | ') : `${row.label} | ${cell.text}`);

// ---- 合計・小計 ---------------------------------------------------------------
const near = (a, b, tolerance) => Math.abs(a - b) <= tolerance * 1.0001 + Math.abs(a) * 1e-9;
function columnUnit(header, caption) {
  const text = fold(header).trim();
  const explicit = describeUnit(text) || captionUnit(text);
  if (explicit) return explicit;
  if (/人数|人員|参加者|出席者|headcount|participants|employees/i.test(text)) return describeUnit('人');
  if (/件数/.test(text)) return describeUnit('件');
  if (/台数/.test(text)) return describeUnit('台');
  if (/個数/.test(text)) return describeUnit('個');
  if (/(?:数量|\bqty\b|quantity|時間数|工数|率|構成比|差異率|\brate\b|\bshare\b)/i.test(text)) return null;
  return caption;
}
function numberUnit(number, fallback) {
  if (!number) return null;
  if (number.percent) return describeUnit('%');
  const text = number.shown || '';
  if (/[¥￥$€£]|(?:JPY|USD|EUR|GBP)/i.test(text)) {
    const [quantity] = measurements(text, { cell: true });
    if (quantity) return quantity;
  }
  return (number.suffix && describeUnit(number.suffix)) || fallback;
}
function rowUnit(label) {
  return /[（(\[]|単位/.test(label) ? describeUnit(label) || captionUnit(label) : null;
}
function additive(items, total, totalUnit) {
  const family = totalUnit?.family || '';
  if (isRateUnit(family)) return null;
  const scaled = [];
  for (const item of items) {
    const source = item.measure;
    if (!sameFamily(family, source?.family || '')) return null;
    const factor = (source?.scale || 1) / (totalUnit?.scale || 1);
    const number = item.number;
    scaled.push(factor === 1 ? item : { ...item, number: { ...number, value: number.value * factor, unit: number.unit * factor, decimals: Math.max(0, number.decimals - Math.round(Math.log10(factor))) } });
  }
  const sum = scaled.reduce((n, item) => n + item.number.value, 0);
  const step = [total.unit, ...scaled.map(item => item.number.unit)];
  const unit = items.some(item => item.measure?.scale !== totalUnit?.scale) ? Math.min(...step) : Math.max(...step);
  const best = { list: scaled, total: sum, symbol: totalUnit?.symbol || '', how: '内訳' };
  if (!Number.isFinite(sum)) return null;
  const rounding = !near(sum, total.value, unit * 0.001) && near(sum, total.value, unit);
  return { ok: near(sum, total.value, unit), rounding, unit, best };
}

// Only use siblings at the same level. A named total closes a section. Its
// children are never re-used as details of the next subtotal or of a parent.
const memoLine = /^[\s　(（]*(?:うち|内[、,，数訳]|of\s*which|including\b|注[：:（(0-9]|参考)/i;
const genericTotal = label => /^(?:小計|中計|合計|計|総合計|総計|総額|(?:grand|sub-?)?total|sum)(?:金額|額|数|人数|件数|amount|cost)?$/i.test(compact(label).replace(/\(.*$/, ''));
function components(table, index, total) {
  const groups = [], tail = [];
  const isSub = total.kind === 'sub', generic = genericTotal(total.label);
  let invalid = false;
  for (let i = 0; i < index; i++) {
    const row = table.data[i];
    if (memoLine.test(row.label)) continue;
    if (row.kind) {
      if (row.kind === 'net' || row.kind === 'grand') groups.length = 0;
      groups.push(row);
      tail.length = 0;
      invalid = false;
    } else if (row.isHeader) {
      if (row.cells.every(isBlank)) continue;
      invalid = /[\d…]|非公開|N\/A|未定|集計中|非開示|省略/i.test(row.cells.map(c => c.text).join(' '));
      if (!invalid) tail.length = 0;
    } else {
      if (row.labels.some(nonAdditiveRow) || !row.label && row.cells.some(c => c.col > 1) && table.block.bbox) invalid = true;
      tail.push(row);
    }
  }
  if (invalid) return [];
  if (!isSub && groups.length && (generic || !tail.length || total.kind === 'grand')) {
    // A lone preceding subtotal cannot explain a larger (often cross-page) total.
    if (!tail.length && groups.length === 1) return [];
    if (!tail.length || groups.at(-1).kind === 'sub' || total.kind === 'grand') return [...groups, ...tail];
  }
  if (tail.length < 2) return [];
  if (!generic) {
    // A named total embedded among independent indicators requires evidence
    // for that subject. Only an adjacent, matching breakdown is additive.
    const topic = fold(total.label).replace(/\s*\(.*$/, '').trim().replace(/^total\s+|(?:合計|小計|計)$/i, '');
    const head = topic.match(/[a-z]+$/i)?.[0].toLowerCase().replace(/(?:xes|ies|s)$/, s => s === 'ies' ? 'y' : s === 'xes' ? 'x' : '');
    const belongs = row => {
      const label = fold(row.label).replace(/\s*\(.*$/, '').toLowerCase();
      if (/before|prior to|pre[- ]?tax|税引前|控除前/i.test(label)) return false;
      return head ? label.split(/[\s,-]+/).some(word => word === head || word === head + 's' || word === head + 'es' || word.replace(/ies$/, 'y') === head) : topic.length > 1 && label.includes(topic);
    };
    let first = tail.length;
    while (first && belongs(tail[first - 1])) first--;
    if (tail.length - first >= 2 && first && !belongs(tail[0]) && tail.slice(0, first).some(row => /(?:before|profit|income|loss|expense|margin|sales|revenue|税引|利益|損失|売上|収益)/i.test(row.label))) return tail.slice(first);
    const indicators = tail.filter(row => /(?:\b(?:profit|loss|income|earnings|margin)\b|税引|利益|損失|収益)/i.test(row.label));
    if (first && indicators.length && !belongs(tail.at(-1)) && (indicators.length >= 2 || /(?:tax(?:es)?|税)$/i.test(topic))) return [];
    if (/続き|続表|\bcont(?:inued|['’]d)\b/i.test(table.block.table.title || '') && !groups.length && first === tail.length) return [];
  }
  return tail;
}
function describeSum(best, decimals) {
  const show = value => comma(value, Math.min(decimals, 10));
  const parts = best.list.map(item => show(item.number.value));
  const equation = parts.length <= 8 ? parts.join(' + ').replace(/\+ -/g, '- ') + ' = ' + show(best.total) : best.how + '（' + parts.length + '件）を足すと ' + show(best.total);
  return equation + (best.symbol ? '（単位 ' + best.symbol + '）' : '');
}
function sumFinding({ unit, table, row, cell, total, result, axis, label, header, uncertain }) {
  const decimals = Math.max(total.decimals, ...result.best.list.map(item => item.number.decimals));
  const shown = value => comma(value, decimals), diff = total.value - result.best.total;
  const small = result.rounding;
  const formulaNote = cell.address && !cell.formula ? 'このセルは数式ではなく、数値が直接入力されています。' : '';
  return makeFinding('sum_mismatch', {
    unit, block: table.block, cell, severity: small ? 'low' : uncertain ? 'medium' : 'high', confidence: small || uncertain ? 0.6 : 0.97,
    summary: small ? `「${label}」が内訳の合計と最小桁で1だけ違います（端数処理による差の可能性）` : `「${label}」${header ? `（${header}）` : ''}が内訳の合計と合いません`,
    quote: rowQuote(row, cell), suggestion: `正しい合計を確かめる（計算では ${shown(result.best.total)}）`, kind: 'action',
    reason: `${axis}の検算: ${describeSum(result.best, decimals)}。記載は ${shown(total.value)} で、差は ${shown(diff)} です。${small ? '四捨五入や切り捨てによる差かもしれません。' : ''}${uncertain ? '表に載っていない内訳がある可能性もあります。' : ''}${formulaNote}`,
    key: `${table.block.blockId}|${axis}|${cell.row}:${cell.col}`,
  });
}
function checkSums(unit, table, stats, sumsByCell) {
  const findings = [];
  // 百万円単位や小数の表は、端数処理の差が出るのが普通なので最小桁の差を指摘しない。
  const rounded = /百万円|億円|千円|million|billion|thousand|四捨五入|切り?捨て|端数|単位未満/i.test(`${table.text} ${[...table.headerOf.values()].join(' ')} ${table.headers.map(row => row.cells.map(cell => cell.text).join(' ')).join(' ')}`);
  const usable = col => { const header = table.headerOf.get(col) || ''; return !RATE_HEADER.test(header) && !CODE_HEADER.test(header) && !nonAdditiveRow(header); };
  const report = (checked, make) => {
    const failed = checked.filter(item => !item.result.ok), passed = checked.length - failed.length;
    const none = checked.length >= 2 && !passed;
    if (none && PARTIAL_TABLE.test(table.text)) return;
    const add = (item, uncertain) => {
      const finding = make(item, uncertain);
      findings.push(finding);
      // readTable は行を組み直してもセル自体は共有する。住所がなく同じ値が並ぶ表でも列を区別できる。
      if (!sumsByCell.has(item.cell)) sumsByCell.set(item.cell, []);
      sumsByCell.get(item.cell).push({ finding, expected: item.result.best.total });
    };
    for (const item of failed) add(item, none);
    for (const item of checked) if (item.result.rounding && !rounded && !item.decimals) add(item, false);
  };
  if (!PARTIAL_TABLE.test(table.text)) {
    table.data.forEach((row, index) => {
      if (!row.kind || row.kind === 'net') return;
      const rows = components(table, index, row);
      if (rows.length < 2) return;
      const checked = [];
      for (const col of table.columns.filter(usable)) {
        const cell = row.byColumn.get(col), total = row.numbers.get(col);
        if (!total || total.percent) continue;
        const measure = table.units.get(col);
        // Do not silently drop a wrapped, shifted or unreadable row.
        if (rows.some(above => !above.numbers.has(col) && !/^\s*[-－―ー–—]\s*$/.test(above.byColumn.get(col)?.text || ''))) continue;
        const items = rows.filter(above => above.numbers.has(col)).map(above => {
          const number = above.numbers.get(col);
          return { number, measure: numberUnit(number, rowUnit(above.label) || measure) };
        });
        if (items.length < 2) continue;
        const result = additive(items, total, numberUnit(total, rowUnit(row.label) || measure));
        if (!result) continue;
        stats.numbers += items.length + 1;
        checked.push({ col, cell, total, result, decimals: total.decimals });
      }
      report(checked, (item, uncertain) => sumFinding({ unit, table, row, cell: item.cell, total: item.total, result: item.result, axis: '縦計', label: row.label || '合計', header: table.headerOf.get(item.col) || '', uncertain }));
      // 同じ行のほかの合計が数式なのに、ここだけ数値が直接入っている。
      const numeric = checked.filter(item => item.cell.address);
      const typed = numeric.filter(item => !item.cell.formula);
      if (typed.length && typed.length < numeric.length && numeric.length - typed.length >= typed.length) {
        for (const item of typed.filter(entry => entry.result.ok)) findings.push(makeFinding('hardcoded_total', {
          unit, block: table.block, cell: item.cell, severity: 'low', confidence: 0.8, summary: `「${row.label}」のこのセルだけ、数式ではなく数値が直接入力されています`, quote: item.cell.text,
          suggestion: 'ほかの列と同じ数式にする', kind: 'action', reason: '同じ行のほかの列は数式で合計しています。今の値は合っていますが、内訳を直したときに更新されません。',
        }));
      }
    });
    // 差引（2項の差）
    table.data.forEach((row, index) => {
      if (row.kind !== 'net' || index < 2) return;
      const checked = [];
      for (const col of table.columns.filter(usable)) {
        const total = row.numbers.get(col), values = table.data.slice(0, index).map(item => ({ number: item.numbers.get(col), kind: item.kind })).filter(item => item.number && !item.number.percent);
        if (!total || total.percent || values.length !== 2) continue;
        const [a, b] = values.map(item => item.number), tolerance = Math.max(total.unit, a.unit, b.unit);
        const best = { list: [{ number: a }, { number: { ...b, value: -b.value } }], how: '差引', total: a.value - b.value };
        stats.numbers += 3;
        checked.push({ col, cell: row.byColumn.get(col), total, decimals: total.decimals, result: { ok: [a.value - b.value, b.value - a.value, a.value + b.value].some(value => near(value, total.value, tolerance)), unit: tolerance, best } });
      }
      report(checked, (item, uncertain) => sumFinding({ unit, table, row, cell: item.cell, total: item.total, result: item.result, axis: '差引', label: row.label, header: table.headerOf.get(item.col) || '', uncertain }));
    });
  }
  // 横計
  const totals = table.columns.filter(col => { const kind = totalKind(table.headerOf.get(col) || ''); return kind && kind !== 'net'; });
  for (const col of totals) {
    const left = table.columns.filter(other => other < col);
    const headers = left.map(other => table.headerOf.get(other) || '');
    if (headers.some(header => QUANTITY_HEADER.test(header) || UNIT_PRICE_HEADER.test(header))) continue;
    let parts = left.filter(usable);
    const positions = parts.filter(other => totalKind(table.headerOf.get(other) || ''));
    if (positions.length) parts = [...positions, ...parts.filter(other => other > positions.at(-1))];
    if (parts.length < 2) continue;
    const checked = [];
    for (const row of table.data) {
      if (row.labels.some(nonAdditiveRow)) continue;
      const total = row.numbers.get(col), cell = row.byColumn.get(col);
      if (!total || total.percent) continue;
      const items = parts.map(other => ({ number: row.numbers.get(other), measure: numberUnit(row.numbers.get(other), table.units.get(other)), source: row.byColumn.get(other) }));
      if (items.some(item => !item.number && !/^\s*[-－―ー–—]\s*$/.test(item.source?.text || ''))) continue;
      const present = items.filter(item => item.number && !item.number.percent);
      if (present.length < 2) continue;
      const result = additive(present, total, numberUnit(total, table.units.get(col)));
      if (!result) continue;
      stats.numbers += present.length + 1;
      checked.push({ row, cell, total, result, decimals: total.decimals });
    }
    const passed = checked.filter(item => item.result.ok).length;
    if (checked.length >= 2 && passed * 2 < checked.length) continue;
    report(checked, item => sumFinding({ unit, table, row: item.row, cell: item.cell, total: item.total, result: item.result, axis: '横計', label: `${item.row.label || '各行'}の${(table.headerOf.get(col) || '合計').trim()}`, header: '' }));
  }
  // 数量 × 単価 = 金額。1行の明細でも、列の役割が明示されていれば検算する。
  const pick = pattern => table.columns.filter(col => pattern.test(table.headerOf.get(col) || ''));
  const quantities = pick(QUANTITY_HEADER), prices = pick(UNIT_PRICE_HEADER);
  const amounts = pick(AMOUNT_HEADER).filter(col => !prices.includes(col) && !quantities.includes(col) && !RATE_HEADER.test(table.headerOf.get(col)));
  const adjustments = [...table.headerOf.values()].join(' ') + ' ' + (table.block.table.title || '');
  if (quantities.length === 1 && prices.length === 1 && amounts.length === 1 && !adjusted(adjustments) && !approximate(adjustments)) {
    const [qCol] = quantities, [pCol] = prices, [aCol] = amounts;
    for (const row of table.data) {
      if (row.kind || adjusted(row.labels.join(' ')) || approximate(row.labels.join(' '))) continue;
      const [q, p, a] = [qCol, pCol, aCol].map(col => row.numbers.get(col));
      if (!q || !p || !a || q.percent || p.percent || a.percent || qCol === pCol) continue;
      const quantity = numberUnit(q, table.units.get(qCol)), price = numberUnit(p, table.units.get(pCol)), amount = numberUnit(a, table.units.get(aCol));
      if (isCurrency(quantity?.family) || isRateUnit(quantity?.family) || (price?.family && amount?.family && price.family !== amount.family)) continue;
      if (price && !isCurrency(price.family) || amount && !isCurrency(amount.family)) continue;
      const factor = (price?.scale || 1) / (amount?.scale || 1);
      const expected = q.value * p.value * factor;
      const tolerance = (a.decimals || amount?.scale > 1 ? a.unit / 2 : 0) + (p.decimals ? Math.abs(q.value) * p.unit * factor / 2 : 0);
      stats.numbers += 3;
      if (!Number.isFinite(expected) || near(expected, a.value, tolerance)) continue;
      const cell = row.byColumn.get(aCol);
      const show = (number, measure) => inUnit(number.value * (measure?.scale || 1), measure || {});
      findings.push(makeFinding('product_mismatch', {
        unit, block: table.block, cell, summary: `「${row.label || '明細'}」の金額が数量×単価と合いません`, quote: rowQuote(row, cell), suggestion: `金額を確かめる（計算では ${show({ value: expected }, amount)}）`, kind: 'action',
        reason: `${show(q, quantity)} × ${show(p, price)} = ${show({ value: expected }, amount)} ですが、記載は ${show(a, amount)} です。`,
        key: table.block.blockId + '|' + cell.row + ':' + aCol,
      }));
    }
  }
  return findings;
}
// ---- 増減額・増減率・構成比 ------------------------------------------------------
const PRIOR = /前期|前年|前年度|前回|前月|前四半期|昨年|旧|予算|計画|目標|\b(?:prior|previous|last\s*year|budget|plan|old|baseline)\b/i, CURRENT = /当期|当年|今期|今年|今回|当月|実績|新|\b(?:current|this\s*year|actual|new)\b/i;
const CHANGE_RATE = /増減率|増加率|減少率|伸び率|伸長率|成長率|変化率|前年(?:同期|度|同月)?比|前期比|前月比|対前(?:年|期)|達成率|(?:change|growth|increase|variance|yoy|y\/y).{0,6}(?:%|rate)|%\s*(?:change|growth)|^yoy$/i;
const CHANGE_AMOUNT = /増減(?:額|数|量)?$|差額|差異|増加[額数量]|減少[額数量]|^差$|^(?:change|variance|difference|decrease|increase(?:\s*\/?\s*\(?decrease\)?)?)$/i;
const CHANGE_POINT = /ポイント差|差.*ポイント|増減.*(?:pt|ポイント|bps)|(?:change|difference|variance).*(?:\bpp\b|point|pts?\b|bps)|^(?:percentage\s+points?|pp|ポイント|bps)$/i;
function yearOf(text) {
  const s = fold(text), western = s.match(/(?:19|20)\d{2}/), era = s.match(/(令和|平成|R|H)\s*(元|\d{1,2})/);
  return western ? Number(western[0]) : era ? (/令|R/.test(era[1]) ? 2018 : 1988) + (era[2] === '元' ? 1 : Number(era[2])) : 0;
}
function rateTolerance(stated, a, b, rounded) {
  const step = 10 ** -stated.decimals, base = Math.abs(a.value);
  return step * 0.500001 + (rounded ? 100 * (b.unit / 2 / base + Math.abs(b.value) * (a.unit / 2) / base ** 2) : 0);
}
function checkRates(unit, table, stats) {
  const findings = [], header = col => fold(table.headerOf.get(col) || '').trim();
  const isPoint = col => CHANGE_POINT.test(header(col)), isRate = col => !isPoint(col) && CHANGE_RATE.test(header(col));
  const isDiff = col => !isRate(col) && CHANGE_AMOUNT.test(header(col).replace(/\s*\(.*$/, ''));
  const targets = table.columns.filter(col => isRate(col) || isDiff(col) || isPoint(col));
  const values = table.columns.filter(col => !targets.includes(col) && !CODE_HEADER.test(header(col)) && (!RATE_HEADER.test(header(col)) || PRIOR.test(header(col)) || CURRENT.test(header(col)) || yearOf(header(col))));
  for (const col of targets) {
    const before = values.filter(other => other < col), pool = before.length >= 2 ? before.slice(-2) : before.length + values.filter(other => other > col).length === 2 ? values : [];
    if (pool.length !== 2) continue;
    const [x, y] = pool, hx = table.headerOf.get(x) || '', hy = table.headerOf.get(y) || '';
    const byWords = (PRIOR.test(hx) && !PRIOR.test(hy)) || (CURRENT.test(hy) && !CURRENT.test(hx)) ? 1 : (PRIOR.test(hy) && !PRIOR.test(hx)) || (CURRENT.test(hx) && !CURRENT.test(hy)) ? -1 : 0;
    const byYear = yearOf(hx) && yearOf(hy) ? Math.sign(yearOf(hy) - yearOf(hx)) : 0;
    const orientations = byWords || byYear ? [byWords || byYear] : [1, -1];
    const evaluate = direction => table.data.map(row => {
      const [first, second] = direction > 0 ? [x, y] : [y, x];
      const a = row.numbers.get(first), b = row.numbers.get(second), stated = row.numbers.get(col);
      if (!a || !b || !stated || row.labels.some(approximate)) return null;
      const [ma, mb, ms] = [first, second, col].map(c => numberUnit(row.numbers.get(c), table.units.get(c)));
      if (!sameFamily(ma?.family || '', mb?.family || '') || ma?.scale !== mb?.scale) return null;
      if (isPoint(col) || ms?.family === 'point') {
        if (ma?.family !== 'percent' || stated.percent) return null;
        const factor = ms?.scale || (/\bbps\b/i.test(header(col)) ? 0.01 : 1), expected = (b.value - a.value) / factor;
        return { row, a, b, stated, expected, symbol: factor === 0.01 ? ' bps' : 'ポイント', ok: near(expected, stated.value, stated.unit / 2), formula: `${formatValue(b.value)}% − ${formatValue(a.value)}%` };
      }
      if (isRate(col)) {
        if (a.value <= 0 || b.value < 0) return null;
        // Excel で % 書式でない 0.052 のような値は、率として読む。
        const candidates = stated.percent || !row.byColumn.get(col).address || Math.abs(stated.value) >= 1 ? [stated] : [{ ...stated, value: stated.value * 100, decimals: Math.max(0, stated.decimals - 2) }, stated];
        const change = (b.value - a.value) / a.value * 100, ratio = b.value / a.value * 100;
        // 「減少率」は減った量を正で記載する表もある。
        const decrease = /減少率|\bdecrease/i.test(header(col)) && change < 0;
        const ratioOnly = /達成率/.test(header(col)), either = /比|yoy|y\/y/i.test(header(col));
        const expectedValues = ratioOnly ? [ratio] : decrease ? [change, -change] : either ? [change, ratio] : [change];
        const ok = candidates.some(item => expectedValues.some(value => Math.abs(value - item.value) <= rateTolerance(item, a, b, ma?.scaled || a.decimals || b.decimals)));
        const asRatio = ratioOnly || either && Math.abs(ratio - stated.value) < Math.abs(change - stated.value);
        const av = inUnit(a.value * (ma?.scale || 1), ma || {}), bv = inUnit(b.value * (mb?.scale || 1), mb || {});
        return { row, a, b, stated: candidates[0], ok, expected: asRatio ? ratio : decrease ? -change : change, formula: asRatio ? `${bv} ÷ ${av}` : decrease ? `(${av} − ${bv}) ÷ ${av}` : `(${bv} − ${av}) ÷ ${av}` };
      }
      if (stated.percent || ma?.family === 'percent' || ms && ma && (ms.family !== ma.family || ms.scale !== ma.scale)) return null;
      const decrease = /減少|\bdecrease/i.test(header(col)) && a.value > b.value, expected = decrease ? a.value - b.value : b.value - a.value;
      const ok = near(expected, stated.value, ma?.scaled ? Math.max(a.unit, b.unit, stated.unit) : stated.unit / 2) || decrease && near(-expected, stated.value, stated.unit / 2);
      const av = inUnit(a.value * (ma?.scale || 1), ma || {}), bv = inUnit(b.value * (mb?.scale || 1), mb || {});
      return { row, a, b, stated, ok, expected, symbol: ms?.symbol || ma?.symbol, formula: decrease ? av + ' − ' + bv : bv + ' − ' + av };
    }).filter(Boolean);
    const best = orientations.map(evaluate).sort((p, q) => q.filter(item => item.ok).length - p.filter(item => item.ok).length)[0];
    const passed = best.filter(item => item.ok).length;
    stats.numbers += best.length;
    // 前後関係を数値から推定したときは、別の行でも計算が合うことが必要。
    if (orientations.length > 1 && (!passed || passed * 2 < best.length)) continue;
    for (const item of best.filter(entry => !entry.ok)) {
      const cell = item.row.byColumn.get(col), rate = isRate(col), decimals = rate ? Math.max(1, item.stated.decimals) : item.stated.decimals;
      const expected = `${item.expected > 0 && /^[+＋]/.test(cell.text) ? '+' : ''}${comma(item.expected, decimals)}${item.symbol || (rate ? '%' : '')}`;
      findings.push(makeFinding('rate_mismatch', {
        unit, block: table.block, cell, summary: `「${item.row.label || '各行'}」の${rate ? '増減率・比率' : '増減額'}が、前後の値から計算した結果と合いません`, quote: rowQuote(item.row, cell),
        suggestion: `${rate ? '率' : '増減額'}を確かめる（計算では ${expected}）`, kind: 'action', reason: `${item.formula} = ${expected} ですが、記載は ${cell.text} です。`,
      }));
    }
  }
  // 構成比の内訳は 100% になる。
  for (const col of table.columns.filter(other => /構成比|構成割合|内訳比|share\s*of\s*total|%\s*of\s*(?:the\s*)?total|composition/i.test(table.headerOf.get(other) || ''))) {
    const rows = table.data.filter(row => row.numbers.get(col)), leaves = rows.filter(row => !row.kind && !memoLine.test(row.label)), total = rows.find(row => row.kind === 'total' || row.kind === 'grand');
    const scale = rows.every(row => !row.numbers.get(col).percent && Math.abs(row.numbers.get(col).value) <= 1.0001) && rows.some(row => row.byColumn.get(col).address) ? 100 : 1;
    const sum = leaves.reduce((n, row) => n + row.numbers.get(col).value * scale, 0), step = 10 ** -Math.max(0, ...leaves.map(row => row.numbers.get(col).decimals));
    if (leaves.length < 2 || rows.some(row => row.kind === 'sub') || PARTIAL_TABLE.test(table.text) || !(total && near(total.numbers.get(col).value * scale, 100, 0.5)) && !(sum > 90 && sum < 110)) continue;
    if (rows.length !== table.data.length || rows.filter(row => row.kind).length > 1 || /複数回答|重複|multiple responses/i.test(table.text)) continue;
    stats.numbers += leaves.length;
    const parts = table.columns.filter(c => c !== col && !RATE_HEADER.test(header(c)) && !CODE_HEADER.test(header(c)) && !targets.includes(c));
    if (total && parts.length === 1) {
      const [valueCol] = parts, base = total.numbers.get(valueCol);
      const values = leaves.map(row => row.numbers.get(valueCol));
      if (base?.value > 0 && values.every(x => x && !x.percent && x.value >= 0 && x.suffix === base.suffix) && near(values.reduce((n, x) => n + x.value, 0), base.value, 0)) {
        stats.numbers += values.length + 1;
        const issues = [];
        for (const row of leaves) {
          const own = row.numbers.get(valueCol), stated = row.numbers.get(col), cell = row.byColumn.get(col);
          const expected = own.value / base.value * 100;
          const slack = 0.5 * stated.unit * scale + (table.units.get(valueCol)?.scaled ? 50 * (own.unit + base.unit * own.value / base.value) / base.value : 0);
          if (near(stated.value * scale, expected, slack)) continue;
          const calc = formatValue(expected, Math.max(1, stated.decimals)) + '%';
          issues.push(makeFinding('rate_mismatch', { unit, block: table.block, cell, summary: `「${row.label}」の構成比が内訳と合計から計算した割合と違います`, quote: rowQuote(row, cell),
            suggestion: '構成比を確かめる（計算では ' + calc + '）', kind: 'action', reason: `${own.shown} ÷ ${base.shown} = ${calc} ですが、記載は ${cell.text} です。`, key: table.block.blockId + '|' + cell.row + ':' + col }));
        }
        if (issues.length) { findings.push(...issues); continue; }
      }
    }
    if (Math.abs(sum - 100) <= Math.max(0.5, leaves.length * step / 2) + 1e-9) continue;
    const row = total || leaves[leaves.length - 1], cell = row.byColumn.get(col);
    findings.push(makeFinding('rate_mismatch', {
      unit, block: table.block, cell, summary: `構成比の内訳を足しても100%になりません（${comma(sum, 1)}%）`, quote: rowQuote(row, cell), suggestion: '内訳の割合を確かめる', kind: 'action',
      reason: `${leaves.map(item => item.byColumn.get(col).text).join(' + ')} = ${comma(sum, 1)}% です。`,
    }));
  }
  return findings;
}

// ---- 文中の数量 ----------------------------------------------------------------
const JA_SCALE = JP_SCALE;
const EN_SCALE = { trillion: 1e12, tn: 1e12, billion: 1e9, bn: 1e9, b: 1e9, million: 1e6, mn: 1e6, m: 1e6, thousand: 1e3, k: 1e3 };
const JA_QUANTITY = /([△▲+\-]\s*)?(\d[\d,]*(?:\.\d+)?)\s*(兆|千億|百億|十億|億|千万|百万|十万|万|千)?((?:\s*\d[\d,]*(?:\.\d+)?\s*(?:億|千万|百万|十万|万|千))*)(?:\s*(\d[\d,]*)(?=\s*円))?\s*(円|米ドル|ドル|ユーロ|人民元|%|パーセント|ポイント|pt|bps|件|人|名|社|台|個|株|店舗|拠点|カ国|か国)?/g;
const EN_QUANTITY = /(?:(US\$|\$|¥|€|£|JPY|USD|EUR|GBP)\s*)?(\(|-)?(?:(¥|\$|€|£)\s*)?(\d[\d,]*(?:\.\d+)?)(?:\s*-?\s*(trillion|billion|million|thousand|tn|bn|mn)s?\b|(K|M|B)\b)?\s*(yen|US\s*dollars|dollars|euros|percentage\s*points?|percent|%|bps|pts?\b|units|shares|people|employees|companies|stores)?/gi;
const FAMILY = { 円: 'JPY', yen: 'JPY', '¥': 'JPY', JPY: 'JPY', ドル: 'USD', 米ドル: 'USD', dollars: 'USD', usdollars: 'USD', $: 'USD', US$: 'USD', USD: 'USD', ユーロ: 'EUR', euros: 'EUR', '€': 'EUR', EUR: 'EUR', '£': 'GBP', GBP: 'GBP', '%': 'percent', パーセント: 'percent', percent: 'percent', ポイント: 'point', pt: 'point', pts: 'point', percentagepoint: 'point', percentagepoints: 'point', bps: 'bps' };
export function extractQuantities(text, language) {
  const source = fold(text), out = [];
  const push = (match, value, quantum, unitWord, scaled, currency) => {
    const word = String(unitWord || '').replace(/\s+/g, ''), family = FAMILY[currency] || FAMILY[word] || FAMILY[word.toLowerCase()] || (word ? 'count' : '');
    out.push({ index: match.index + match[0].search(/\S/), end: match.index + match[0].trimEnd().length, raw: String(text).slice(match.index, match.index + match[0].length).trim(), value, quantum, family, scaled, explicit: scaled || Boolean(family && family !== 'count') });
  };
  if (language !== 'en') {
    for (const m of source.matchAll(JA_QUANTITY)) {
      const head = m[2].replace(/,/g, ''), scale = JA_SCALE[m[3]] || 1;
      let value = Number(head) * scale, quantum = scale / 10 ** (head.split('.')[1] || '').length;
      for (const part of (m[4] || '').matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(億|千万|百万|十万|万|千)/g)) { const digits = part[1].replace(/,/g, ''); value += Number(digits) * JA_SCALE[part[2]]; quantum = JA_SCALE[part[2]] / 10 ** (digits.split('.')[1] || '').length; }
      if (m[5]) { value += Number(m[5].replace(/,/g, '')); quantum = 1; }
      // 「第2」「2026年」「3月」などは量ではない。
      const before = source.slice(Math.max(0, m.index - 1), m.index), after = source.slice(m.index + m[0].length, m.index + m[0].length + 2);
      if (/[第A-Za-z\d.\/]/.test(before) || (!m[3] && !m[6] && /^(?:年|月|日|時|分|章|条|項|号|回|期|ページ|つ|\/|:|-\d)/.test(after))) continue;
      push(m, /[△▲\-]/.test(m[1] || '') ? -value : value, quantum, m[6], Boolean(m[3]), '');
    }
  }
  if (language !== 'ja') {
    for (const m of source.matchAll(EN_QUANTITY)) {
      const currency = m[1] || m[3];
      if (m[6] && !currency) continue;
      const word = m[5] || m[6];
      if (language === 'mixed' && !currency && !word && !/[a-z]/i.test(m[7] || '')) continue;
      const digits = m[4].replace(/,/g, ''), scale = word ? EN_SCALE[word.toLowerCase()] : 1;
      if (/[A-Za-z\d.\/]/.test(source.slice(Math.max(0, m.index - 1), m.index)) && !currency) continue;
      push(m, (m[2] ? -1 : 1) * Number(digits) * scale, scale / 10 ** (digits.split('.')[1] || '').length, m[7], Boolean(word), (currency || '').toUpperCase().replace(/\s/g, ''));
    }
  }
  return out;
}
const compatible = (a, b, slack = 0.5) => Math.abs(Math.abs(a.value) - Math.abs(b.value)) <= (a.quantum + b.quantum) * slack * 1.0001 + Math.abs(a.value) * 1e-9;
const significant = value => String(Number(Math.abs(value).toPrecision(12))).replace('.', '').replace(/e.*$/, '').replace(/^0+|0+$/g, '');
/** 転記ミスらしい違いか。隣り合う桁の入れ替え、または4桁以上で1桁だけの違い。 */
export function looksLikeTypo(a, b) {
  const [x, y] = [a, b].map(value => String(Number(Math.abs(value).toPrecision(12))).replace('.', ''));
  if (x.length !== y.length || x === y || x.length < 3) return false;
  const different = [...x].map((ch, i) => (ch === y[i] ? -1 : i)).filter(i => i >= 0);
  if (different.length === 2 && different[1] === different[0] + 1 && x[different[0]] === y[different[1]] && x[different[1]] === y[different[0]]) return true;
  return different.length === 1 && x.replace(/0+$/, '').length >= 4;
}
const isScaleSlip = (a, b) => { const p = significant(a), q = significant(b); if (!p || p !== q || p.length < 2) return false; const power = Math.log10(Math.abs(a / b)); return Math.abs(power - Math.round(power)) < 1e-6 && Math.round(power) !== 0; };
export function sentencesOf(text) {
  const out = [], source = String(text || '');
  let start = 0;
  for (const m of source.matchAll(/[。！？!?]+[」』）)]?|\.(?=\s+[A-Z“"(]|\s*$)|\n/g)) { const end = m.index + m[0].length; if (source.slice(start, end).trim()) out.push({ text: source.slice(start, end), index: start }); start = end; }
  if (source.slice(start).trim()) out.push({ text: source.slice(start), index: start });
  return out;
}

// 表の中の文も、段落と同じように読む（Excel の備考欄など）。
const passagesOf = block => (block.type === 'code' ? [] : block.table ? block.table.rows.flat().filter(cell => cell.text.length >= 8 && !numberOf(cell)).map(cell => ({ text: cell.text, cell })) : [{ text: block.text, cell: null }]);

// ---- 文中の増減の検算 ------------------------------------------------------------
function checkProseRates(unit, block, cell, sentence, language, stats) {
  const text = fold(sentence), quantities = extractQuantities(sentence, language === 'mixed' && !/[ぁ-ん]/.test(sentence) ? 'en' : language === 'unknown' ? 'ja' : language);
  if (quantities.length < 3) return [];
  const amounts = quantities.filter(item => !['percent', 'point', 'bps'].includes(item.family)), rates = quantities.filter(item => item.family === 'percent');
  if (!rates.length || amounts.length < 2) return [];
  const between = (a, b) => text.slice(a.end, b.index), after = (item, length) => text.slice(item.end, item.end + length), before = (item, length) => text.slice(Math.max(0, item.index - length), item.index);
  let a = null, b = null;
  for (let i = 0; i + 1 < amounts.length && !a; i++) {
    const p = amounts[i], q = amounts[i + 1], middle = between(p, q);
    if (/^\s*(?:から|より)\s*$/.test(middle) && /^\s*(?:へ|に|まで|と)/.test(after(q, 4))) [a, b] = [p, q];
    else if (/^\s*to\s*$/i.test(middle) && /\bfrom\s*$/i.test(before(p, 6))) [a, b] = [p, q];
    else if (/^\s*,?\s*(?:\([^)]*\)\s*)?from\s*$/i.test(middle) && /\b(?:to|was|were|of|reached)\s*$/i.test(before(p, 9))) [a, b] = [q, p];
    else if (/[(（、,]\s*(?:前年同期|前年度|前年|前期|前回|前月|昨年)(?:実績|の実績)?(?:は|[:]|が)?\s*$/.test(middle) && !/[。]/.test(middle)) [a, b] = [q, p];
  }
  if (!a || a.value <= 0 || b.value < 0 || (a.family && b.family && a.family !== b.family)) return [];
  // 「125から150百万円へ」のように、後ろの値だけに単位が付く書き方。
  if (!a.scaled && b.scaled && a.value < 1e5) { const scale = b.quantum * 10 ** ((b.raw.split('.')[1] || '').match(/^\d+/)?.[0].length || 0); a = { ...a, value: a.value * scale, quantum: a.quantum * scale }; }
  const change = (b.value - a.value) / a.value * 100, tolerance = item => Math.max(1.5 * item.quantum, item.quantum / 2 + 100 * (b.quantum / 2 / a.value + b.value * (a.quantum / 2) / a.value ** 2));
  const findings = [];
  const judged = rates.map(item => {
    const tail = after(item, 10), lead = before(item, 26);
    const down = /^\s*(?:の)?(?:減|低下|下落|縮小|悪化|マイナス)|^\s*(?:decrease|decline|reduction|drop|lower)/i.test(tail) || /(?:減少|decreas\w*|declin\w*|fell|dropp\w*|down|reduc\w*)\s*(?:by\s*)?(?:of\s*)?(?:約\s*)?[(（]?$/i.test(lead) || item.value < 0 || /[△▲]\s*$/.test(lead);
    const up = /^\s*(?:の)?(?:増|上昇|伸び|成長|拡大|プラス)|^\s*(?:increase|growth|rise|higher)/i.test(tail) || /(?:increas\w*|rose|grew|up|gain\w*|growth)\s*(?:by\s*)?(?:of\s*)?[(（]?$/i.test(lead) || /\+\s*$/.test(lead) || /^\+/.test(item.raw);
    const related = up || down || /(?:前年同期比|前年比|前期比|前年度比|前月比|増減率|増加率|伸び率|減少率|成長率)\s*$/.test(lead) || /[(（]\s*$/.test(lead);
    return { item, down, up, related, expectedValue: Math.abs(item.value) * (down ? -1 : 1) };
  }).filter(entry => entry.related);
  if (!judged.length) return [];
  stats.numbers += 3;
  const ok = judged.some(entry => Math.abs(entry.expectedValue - change) <= tolerance(entry.item) || (!entry.up && !entry.down && (Math.abs(entry.item.value - Math.abs(change)) <= tolerance(entry.item) || Math.abs(entry.item.value - (change + 100)) <= tolerance(entry.item))));
  if (!ok) {
    const entry = judged[0], decimals = Math.max(1, (entry.item.raw.split('.')[1] || '').match(/^\d+/)?.[0].length || 0);
    findings.push(makeFinding('rate_mismatch', {
      unit, block, cell, stated: entry.item.raw, summary: `増減率 ${entry.item.raw} が、前後の値から計算した率と合いません`, quote: sentence.trim(), suggestion: `率を確かめる（計算では ${comma(change, decimals)}%）`, kind: 'action',
      reason: `${a.raw} から ${b.raw} への変化は ${comma(change, decimals)}% です。記載は ${entry.item.raw} です。`,
    }));
  }
  const delta = amounts.filter(item => item !== a && item.index !== a.index && item.index !== b.index).find(item => /^\s*(?:の)?(?:増|減|上昇|低下|増収|減収|増益|減益)/.test(after(item, 8)) || /\b(?:increas\w*|decreas\w*|rose|fell|grew|declin\w*|up|down)\s+(?:by\s+)?$/i.test(before(item, 16)));
  if (delta && delta.family === b.family && (delta.scaled === b.scaled)) {
    const expected = Math.abs(b.value - a.value);
    if (Math.abs(Math.abs(delta.value) - expected) > (a.quantum + b.quantum + delta.quantum) / 2 + 1e-9 && Math.abs(Math.abs(delta.value) - expected) > Math.max(a.quantum, b.quantum, delta.quantum)) {
      const unitSize = delta.scaled ? delta.quantum * 10 ** ((delta.raw.split('.')[1] || '').match(/^\d+/)?.[0].length || 0) : 1;
      findings.push(makeFinding('rate_mismatch', {
        unit, block, cell, stated: delta.raw, summary: `増減額 ${delta.raw} が、前後の値の差と合いません`, quote: sentence.trim(), suggestion: '増減額を確かめる', kind: 'action',
        reason: `${a.raw} と ${b.raw} の差は ${comma(expected / unitSize, 2).replace(/\.?0+$/, '')}（同じ単位）です。記載は ${delta.raw} です。`,
      }));
    }
  }
  return findings;
}

// ---- 文中の「合計（内訳）」 ----------------------------------------------------------
const COUNT_UNITS = '円|米ドル|ドル|ユーロ|人日|人月|人|名|件|社|台|個|株|本|回|時間|日間|日|冊|枚|室|席|店舗|店|校|拠点|か所|カ所|箇所|カ国|か国|世帯|箱|袋|組|票|点|口|トン|kg|km|㎡';
const COUNT_AT_END = new RegExp(`((?:\\d[\\d,]*(?:\\.\\d+)?\\s*(?:兆|千億|百億|十億|億|千万|百万|十万|万|千)\\s*)*\\d[\\d,]*(?:\\.\\d+)?\\s*(?:兆|千億|百億|十億|億|千万|百万|十万|万|千)?)\\s*(${COUNT_UNITS})\\s*$`);
/** 「A部門 300万円」のように、末尾にある「数＋単位」を読む。 */
function countAtEnd(text) {
  const m = text.match(COUNT_AT_END);
  if (!m) return null;
  let value = 0, quantum = Infinity, scaled = false;
  for (const part of m[1].matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(兆|千億|百億|十億|億|千万|百万|十万|万|千)?/g)) {
    const digits = part[1].replace(/,/g, ''), scale = JA_SCALE[part[2]] || 1;
    value += Number(digits) * scale; quantum = Math.min(quantum, scale / 10 ** (digits.split('.')[1] || '').length); scaled ||= scale > 1 || digits.includes('.');
  }
  return { value, quantum, scaled, unit: m[2] === '名' ? '人' : m[2], raw: m[0].trim(), label: text.slice(0, m.index) };
}
// 内訳が一部だけ、または内訳ではないと読める語。1つでもあれば検算しない。
const NOT_BREAKDOWN = /ほか|など|等|一部|うち|(?<!その)他|約|およそ|以上|以下|以内|超|未満|程度|前後|延べ|のべ|重複|平均|各|毎|前[年期月回]|昨[年期]|前年|比|増|減|目標|予定|計画|予算|見込|上限|下限|最大|最小|定員|残|当初|変更|税|〜|～|~|[×xX*]\s*\d/;
function checkProseBreakdown(unit, block, cell, sentence, stats) {
  const text = fold(sentence), findings = [];
  for (const m of text.matchAll(/(?<![会設推統累家集余時一-龠])(合計|総計|総額|計)(?:額|金額|人数|件数|数)?\s*(?:は|が|で|:)?\s*([\d][^()、。]*?)\(([^()]*)\)/g)) {
    const total = countAtEnd(m[2]), inner = m[3];
    if (!total || total.label.trim() || NOT_BREAKDOWN.test(inner)) continue;
    const parts = inner.split(/[、，;+＋／]|・(?=[^・]*\d)|,(?!\d{3}(?!\d))|\/(?!\d)/).map(part => part.trim()).filter(Boolean).map(countAtEnd);
    // 全部の項目が「名前＋同じ単位の数」で、名前に別の数量が混じらないときだけ、内訳だと言い切れる。
    if (parts.length < 2 || parts.some(part => !part || part.unit !== total.unit || part.value > total.value || /\d[\d,]*\s*(?:円|人|名|件|社|台|個|%)/.test(part.label))) continue;
    stats.numbers += parts.length + 1;
    const sum = parts.reduce((n, part) => n + part.value, 0), rounded = total.scaled || parts.some(part => part.scaled);
    const slack = rounded ? (parts.length + 1) * Math.max(total.quantum, ...parts.map(part => part.quantum)) / 2 : 0;
    if (Math.abs(sum - total.value) <= slack + 1e-9) continue;
    // 「男性・女性・東京・大阪」のように、2通りの内訳を続けて書いていることがある。
    let running = 0;
    if (parts.some(part => near(running += part.value, total.value, slack || 1e-6))) continue;
    const scale = Math.min(...[total, ...parts].map(part => part.quantum)), word = Object.entries(JA_SCALE).find(([, size]) => size === scale)?.[0] || '', unitName = total.unit === '人' && /名/.test(total.raw) ? '名' : total.unit;
    const show = value => (scale === 1e4 && value >= 1e8 ? `${comma(Math.floor(value / 1e8))}億${value % 1e8 ? `${comma(value % 1e8 / 1e4)}万` : ''}${unitName}` : `${comma(value / (word ? scale : 1), !word && scale < 1 ? 1 : 0)}${word}${unitName}`);
    findings.push(makeFinding('sum_mismatch', {
      unit, block, cell, stated: total.raw, summary: `「${m[1]} ${total.raw}」が、かっこ内の内訳の合計と合いません`, quote: sentence.trim(), suggestion: `合計か内訳を確かめる（計算では ${show(sum)}）`, kind: 'action',
      reason: `内訳を足すと ${parts.map(part => part.raw).join(' + ')} = ${show(sum)} です。記載は ${total.raw} で、差は ${show(total.value - sum)} です。`, key: total.raw + m.index,
    }));
  }
  return findings;
}

// ---- 文中の「基準値・増減率・増減額」 ---------------------------------------------------
const AFTER_BASE = /^\s*\)?\s*(?:と(?:の)?比較(?:して|し|すると|で)?|に比べ(?:て|ると)?|と比べ(?:て|ると)?|に対し(?:て)?|(?:と)?の?対比(?:で)?|比(?:で|は|では)?|を基準(?:に|として)?|から|より)\s*(?:は|、|,|:)?\s*(?:約\s*)?(?:増減率|増加率|減少率|増減額|増加額|減少額)?\s*(?:は|:)?\s*[+\-△▲(]?\s*$/;
const BEFORE_BASE_EN = /\b(?:compared\s+(?:with|to)|versus|vs\.?|from)\s*(?:[a-z'’\s]{0,30}\bof\s*)?$/i;
/** 200,000円と比較して +30.0%（+50,000円）のように、3つの値が1文にそろっているときだけ確かめる。 */
function checkProseTriple(unit, block, cell, sentence, language, stats) {
  const text = fold(sentence), quantities = extractQuantities(sentence, /[ぁ-んァ-ヶ一-龠]/.test(sentence) ? 'ja' : language === 'ja' ? 'ja' : 'en');
  if (quantities.length < 3) return [];
  const signOf = item => {
    const at = item.index + text.slice(item.index, item.end).search(/\d/), lead = text.slice(Math.max(0, at - 4), at).match(/([+\-△▲])\s*(?:US\$|[¥$€£])?\s*$/)?.[1], tail = text.slice(item.end, item.end + 6);
    return lead ? (lead === '+' ? 1 : -1) : /^\s*の?(?:増|上昇|プラス)/.test(tail) ? 1 : /^\s*の?(?:減|低下|下落|マイナス)/.test(tail) ? -1 : 0;
  };
  const kindOf = item => (item.family === 'count' ? item.raw.replace(/^.*[\d\s]/, '') : item.family), findings = [];
  for (let i = 0; i + 2 < quantities.length; i++) {
    const base = quantities[i], pair = [quantities[i + 1], quantities[i + 2]], rate = pair.find(item => item.family === 'percent'), delta = pair.find(item => item !== rate && !['percent', 'point', 'bps', ''].includes(item.family));
    if (!rate || !delta || base.value <= 0 || kindOf(base) !== kindOf(delta)) continue;
    const gap = text.slice(base.end, pair[0].index), between = text.slice(pair[0].end, pair[1].index);
    if (!AFTER_BASE.test(gap) && !(/^\s*[,(]?\s*[+\-(]?\s*$/.test(gap) && BEFORE_BASE_EN.test(text.slice(0, base.index)))) continue;
    // 率と額は、かっこ・読点だけで隣り合っているものに限る。
    if (!/^\s*(?:の?(?:増加?|減少?))?\s*[(、,\/]\s*(?:増減額|増加額|減少額|増減率|増加率|減少率|差額|金額|率)?\s*(?:は|:)?\s*[+\-△▲]?\s*[¥$€£]?\s*$/.test(between)) continue;
    const up = signOf(rate), change = signOf(delta), [baseText, rateText, deltaText] = [base, rate, delta].map(item => item.raw.replace(/[,、\s]+$/, ''));
    if (!up && !change) continue;
    if (/約|およそ|程度|approximately|about|around/i.test(text.slice(Math.max(0, base.index - 6), pair[1].end + 3))) continue;
    stats.numbers += 3;
    const amount = Math.abs(delta.value), expected = amount / base.value * 100, stated = Math.abs(rate.value);
    const slack = Math.max(1.01 * rate.quantum, 0.5 * rate.quantum + 100 * (delta.quantum / 2 / base.value + amount * (base.quantum / 2) / base.value ** 2));
    const opposite = up && change && up !== change;
    if (Math.abs(stated - expected) <= slack && !opposite) continue;
    const decimals = Math.max(1, (rate.raw.split('.')[1] || '').match(/^\d+/)?.[0].length || 0), sign = (change || up) < 0 ? '-' : '+';
    findings.push(makeFinding('rate_mismatch', {
      unit, block, cell, stated: rate.raw, summary: opposite ? `増減率 ${rateText} と増減額 ${deltaText} の向きが逆です` : `基準の ${baseText}・増減率 ${rateText}・増減額 ${deltaText} の計算が合いません`, quote: sentence.trim(), suggestion: `基準の値・増減率・増減額のどれが正しいか確かめる（基準と増減額から計算すると ${sign}${comma(expected, decimals)}%）`, kind: 'action',
      reason: `${deltaText} ÷ ${baseText} = ${sign}${comma(expected, decimals)}% です。記載は ${rateText} です。`, key: `${base.index}`,
    }));
  }
  return findings;
}

// ---- 表の合計と、直後の段落の合計 ---------------------------------------------------------
/** 表のすぐ後の段落に「総額は○○円」とあるとき、表の合計の行と比べる。 */
function checkTotalAfterTable(unit, table, stats) {
  const next = unit.blocks[unit.blocks.indexOf(table.block) + 1];
  if (!next || next.table || next.type === 'code' || PARTIAL_TABLE.test(table.text)) return [];
  const rows = table.data.filter(row => row.kind === 'total' || row.kind === 'grand');
  if (rows.length !== 1 || rows[0] !== table.data[table.data.length - 1]) return [];
  const caption = tableUnit(table), headers = table.headers.map(row => row.cells.map(cell => cell.text).join(' ')).join(' '), findings = [];
  if (/税/.test(`${table.block.text} ${next.text}`)) return [];
  const columns = [...rows[0].numbers].filter(([col, number]) => !number.percent && !RATE_HEADER.test(table.headerOf.get(col) || '') && !CODE_HEADER.test(table.headerOf.get(col) || ''));
  const readings = columns.map(([col, number]) => {
    const header = fold(table.headerOf.get(col) || ''), suffix = number.suffix || '', cell = rows[0].byColumn.get(col);
    const people = /^[人名]$/.test(suffix) || /人数|人員|参加者|出席者|\([人名]\)/.test(header), yen = /円$/.test(suffix) || /円|金額|費用|予算|価格|見積|支出|収入|売上/.test(header) || (columns.length === 1 && caption?.family === 'JPY');
    if (people === yen) return { col, number, cell, family: '' };
    const own = captionUnit(header)?.scale || (/円$/.test(suffix) ? { 円: 1, 千円: 1e3, 万円: 1e4, 百万円: 1e6, 億円: 1e8, 兆円: 1e12 }[suffix] : 0) || (yen ? caption?.scale : 0);
    return { col, number, cell, family: yen ? 'JPY' : '人', scale: own || 1, declared: people || Boolean(own) };
  });
  const sentence = sentencesOf(next.text)[0], text = fold(sentence?.text || '');
  // 主語が別のもの（「3年間の総額」「2部門の合計」など）になっていない、短い書き出しだけを見る。
  const m = text.match(/^\s*(?:(?:以上|上記|これら|この表|表|今回|本件|全体|(?:総)?予算|費用|経費|開催費|事業費|見積|参加者|参加人数|売上)(?:の|、|より、?)?\s*){0,2}(?:総額|総計|合計)(?:額|金額|人数)?\s*(?:は|が|で|:|として)?\s*、?\s*/);
  if (!m || /約|およそ|概算|除|別途|含/.test(text)) return [];
  const quantity = extractQuantities(sentence.text, 'ja').find(item => item.index >= m[0].length - 1 && item.index <= m[0].length + 1);
  const family = quantity?.family === 'JPY' ? 'JPY' : /[人名]$/.test(quantity?.raw || '') ? '人' : '';
  if (!quantity || !family) return [];
  stats.numbers++;
  const same = readings.filter(item => item.family === family), values = table.data.flatMap(row => [...row.numbers.values()]).map(number => Math.abs(number.value));
  if (same.length !== 1 || readings.some(item => !item.family)) return [];
  const [own] = same, value = own.number.value * own.scale, ratio = quantity.value / value;
  if (Math.abs(quantity.value - value) <= (quantity.quantum + own.number.unit * own.scale) / 2 * 1.0001 || values.some(other => other && significant(other) === significant(quantity.value))) return [];
  // 桁が大きく違うときは、別のものの合計か、表の単位が書かれていないだけかもしれない。
  if (!(ratio > 0.5 && ratio < 2) || /plan|計画|目標/i.test(headers)) return [];
  findings.push(makeFinding('cross_value_mismatch', {
    unit, block: next, stated: quantity.raw, severity: own.declared ? 'high' : 'medium', confidence: own.declared ? 0.95 : 0.8, summary: `本文の合計 ${quantity.raw} が、直前の表の「${rows[0].label}」と違います`, quote: sentence.text.trim(), suggestion: '本文と表のどちらが正しいか確かめて、そろえる', kind: 'action',
    reason: `直前の表の「${rows[0].label}」${table.headerOf.get(own.col) ? `（${table.headerOf.get(own.col)}）` : ''}は ${own.cell.text} ですが、本文では ${quantity.raw} です。`,
  }));
  return findings;
}

// ---- 表の単位 ------------------------------------------------------------------
const CAPTION_UNITS = [
  [/単位\s*[:：]?\s*兆円|\(兆円\)|trillions?\s*of\s*yen|yen\s*in\s*trillions/i, 1e12, 'JPY'], [/単位\s*[:：]?\s*億円|\(億円\)|100\s*millions?\s*of\s*yen/i, 1e8, 'JPY'],
  [/単位\s*[:：]?\s*百万円|\(百万円\)|(?:millions?\s*of\s*yen|yen\s*in\s*millions|¥\s*(?:in\s*)?(?:millions?|mn)|JPY\s*(?:in\s*)?(?:millions?|mn))/i, 1e6, 'JPY'],
  [/billions?\s*of\s*yen|yen\s*in\s*billions|¥\s*(?:in\s*)?(?:billions?|bn)|JPY\s*(?:in\s*)?(?:billions?|bn)/i, 1e9, 'JPY'],
  [/単位\s*[:：]?\s*万円|\(万円\)/i, 1e4, 'JPY'], [/単位\s*[:：]?\s*千円|\(千円\)|thousands?\s*of\s*yen|yen\s*in\s*thousands|¥\s*(?:in\s*)?thousands?/i, 1e3, 'JPY'], [/単位\s*[:：]?\s*円|\(円\)|\(yen\)/i, 1, 'JPY'],
];
export function captionUnit(text) {
  const source = fold(text);
  for (const [pattern, scale, family] of CAPTION_UNITS) {
    const match = pattern.exec(source);
    if (match) return { scale, family, symbol: match[0].replace(/^単位\s*:?\s*|[()]/g, ''), scaled: scale > 1 };
  }
  const unit = /単位\s*:\s*([^\s、,、()]+)|\bunits?\s*:\s*([A-Za-z²³0-9]+)/i.exec(source);
  if (unit) return describeUnit(unit[1] || unit[2]);
  return null;
}
function tableContext(unit, block) {
  const index = unit.blocks.indexOf(block), around = unit.blocks.slice(Math.max(0, index - 3), index).filter(item => !item.table).map(item => item.text.slice(-120));
  return around.join(' ');
}
const tableUnit = table => captionUnit(`${table.block.table.title} ${table.headers.map(row => row.cells.map(cell => cell.text).join(' ')).join(' ')}`) || captionUnit(table.text);

// ---- 同じ項目の値の食い違い ---------------------------------------------------------
const GENERIC_LABEL = /^(?:合計|総計|小計|計|その他|備考|項目|区分|金額|数量|件数|total|subtotal|other|others|item|amount|note)s?$/i;
const metricKey = text => compact(text).replace(/^(?:当社の|当期の|今期の|連結)/, '').replace(/[（(].*?[)）]/g, '').replace(/^[・■●\-*]+/, '');
// 値の主体・範囲。項目名に直接かかる修飾（「子会社の」「東京支店における」）だけを読む。文中に出ただけの語は使わない。
const NEUTRAL_SCOPE = /^(?:当社|弊社|当行|(?:当社)?グループ|当グループ|全社|全体|連結|[当今前]期|前々期|[当今本昨前]年度?|当(?:連結会計|事業)年度|[上下](?:半)?期|第?[1-4一二三四]四半期|[1-4]Q|Q[1-4]|予想|見通し|計画|予算|目標|実績)$/i;
const PART_SCOPE = /(?:会社|社|支店|店舗|店|営業所|拠点|工場|本部|部門|部|課|事業|セグメント|地域)$|^(?:単体|個別|国内|海外|国外|中間期|\d{1,2}月[度分]?)$/;
const scopeChain = before => /(?:[一-龠々ァ-ヶーA-Za-z0-9・]+(?:の|における|では、?|は、?))+$/.exec(before)?.[0] || '';
const scopeTokens = chain => [...new Set(chain.split(/の|における|では、?|は、?/).map(word => word.replace(/^(?:一方|他方)/, '').replace(/^(?:19|20)\d{2}年(?:度|\d{1,2}月期)?/, '')).filter(word => word && !NEUTRAL_SCOPE.test(word)))];
const factScope = (row, header, key) => [...new Set([...(row.labels || [row.label]), header].flatMap(text => fold(text).split(/[\s()（）\/・、,|「」]+/)).filter(word => !NEUTRAL_SCOPE.test(word) && PART_SCOPE.test(word) && metricKey(word) !== key))];
/** 別の主体の値だと言い切れるか。両方に違う修飾があるか、片方だけが全体の一部（子会社・支店・月など）を指すとき。 */
function differentScope(a, b) {
  const onlyA = a.filter(word => !b.includes(word)), onlyB = b.filter(word => !a.includes(word));
  return onlyA.length && onlyB.length ? true : [...onlyA, ...onlyB].some(word => PART_SCOPE.test(word));
}
/** 期間が両方に書かれていて、違うと言い切れるか。 */
function differentPeriod(a, b) {
  const [x, y] = [a, b].map(text => { const s = fold(text), key = periodKey(s).split('/'); return [key[0], key[1], key[3], /前期|前年|前月|前四半期|昨年/.test(s) ? 'prior' : /[当今]期|[当今本]年|当月|実績/.test(s) ? 'current' : '']; });
  return x.some((value, i) => value && y[i] && value !== y[i]);
}
function nonAdditiveRow(label) {
  const name = fold(label).replace(/\s*\([^()]*\)\s*$/u, '').trim();
  if (/(?:投資|額|損益|売上高?|費用|件数|数量|収益|利益|支出|原価|金額)$/.test(name)) return false;
  if (/(?:率|構成比|前年比|前月比|対比|割合|単価|平均|指数|中央値|シェア|利回り|順位|倍率|%)$|^(?:平均|単価)|^(?:最大|最小|最高|最低)(?:値|気温|温度)?$/.test(name)) return true;
  return /^(?:unit\s+price|average|avg\.?|median|ratio|rate|margin|percentage|pct|(?:market\s+)?share)$|\b(?:ratio|percentage)$/i.test(name);
}
const periodKey = text => { const s = fold(text); return [yearOf(s) || '', /第?\s*([1-4一二三四])\s*四半期|\bQ([1-4])\b|\b([1-4])Q\b/i.exec(s)?.slice(1).find(Boolean) || '', PRIOR.test(s) ? 'prior' : '', /上期|上半期|first\s*half/i.test(s) ? 'h1' : /下期|下半期|second\s*half/i.test(s) ? 'h2' : '', /予想|見通し|計画|予算|目標|forecast|plan|budget/i.test(s) ? 'plan' : ''].join('/'); };
function checkCrossValues(document, tables, stats) {
  const findings = [], facts = [], prose = [];
  for (const { unit, table } of tables) {
    const caption = tableUnit(table);
    for (const row of table.data) for (const [col, number] of row.numbers) {
      const header = table.headerOf.get(col) || '', key = metricKey(row.labelFor(col));
      if (key.length < 2 || GENERIC_LABEL.test(key) || row.kind || number.percent || RATE_HEADER.test(header) || CHANGE_AMOUNT.test(header) || CHANGE_RATE.test(header)) continue;
      const own = captionUnit(`${row.label} ${header}`) || caption;
      facts.push({ unit, block: table.block, table, row, col, key, header: compact(header), scope: factScope(row, header, key), headerText: header, period: periodKey(header), scale: own?.scale || 0, family: own?.family || '', value: number.value * (own?.scale || 1), quantum: number.unit * (own?.scale || 1), raw: number.value, cell: row.byColumn.get(col) });
    }
  }
  const byMetric = Map.groupBy ? Map.groupBy(facts, fact => fact.key) : facts.reduce((map, fact) => map.set(fact.key, [...(map.get(fact.key) || []), fact]), new Map());
  const JA = /([一-龠ァ-ヶーA-Za-z・]{2,20})(?:は|が|[:：])\s*(?:約|合計|総額|計)?\s*(?=[\d△▲¥])/g, EN = /\b((?:[A-Z][a-z]+|[a-z]+)(?:\s+[a-z]+){0,3})\s+(?:was|were|totall?ed|amounted\s+to|reached|stood\s+at|came\s+to|of)\s+(?=[¥$\d(]|JPY|USD)/g;
  for (const unit of document.units) for (const block of unit.blocks) {
    for (const passage of passagesOf(block)) for (const sentence of sentencesOf(passage.text)) {
      const source = fold(sentence.text), language = /[ぁ-んァ-ヶ一-龠]/.test(source) ? 'ja' : 'en', quantities = extractQuantities(sentence.text, language);
      if (!quantities.length) continue;
      for (const m of source.matchAll(language === 'ja' ? JA : EN)) {
        const quantity = quantities.find(item => item.index >= m.index + m[0].length - 1 && item.index <= m.index + m[0].length + 1);
        if (!quantity || ['percent', 'point', 'bps'].includes(quantity.family) || !quantity.explicit) continue;
        prose.push({ unit, block, cell: passage.cell, sentence: sentence.text.trim(), quantity, key: metricKey(m[1]).replace(/^the/, ''), scope: scopeTokens(scopeChain(source.slice(0, m.index))), chain: scopeChain(source.slice(0, m.index)), period: periodKey(source.slice(0, m.index + m[0].length)), after: source.slice(quantity.end, quantity.end + 24) });
      }
    }
  }
  for (const item of prose) {
    const related = byMetric.get(item.key);
    if (!related) continue;
    const scaled = related.filter(fact => fact.scale && (!item.quantity.family || !fact.family || item.quantity.family === fact.family));
    if (!scaled.length) continue;
    stats.numbers++;
    if (scaled.some(fact => compatible(item.quantity, fact))) continue;
    const comparable = scaled.filter(fact => !differentScope(fact.scope, item.scope) && !differentPeriod(fact.headerText, item.chain));
    const suspect = comparable.find(fact => looksLikeTypo(item.quantity.value, fact.value) && fact.quantum === item.quantity.quantum) || comparable.find(fact => isScaleSlip(item.quantity.value, fact.value));
    if (!suspect) continue;
    findings.push(makeFinding('cross_value_mismatch', {
      unit: item.unit, block: item.block, cell: item.cell, stated: item.quantity.raw, summary: `「${item.key}」の値が、本文と${locationOf(suspect.unit, suspect.block)}で違います`, quote: item.sentence, suggestion: '本文と表のどちらが正しいか確かめて、そろえる', kind: 'action',
      reason: `本文では ${item.quantity.raw}、${locationOf(suspect.unit, suspect.block, suspect.cell.address)} の「${suspect.row.label}」${suspect.header ? `（${suspect.header}）` : ''}では ${suspect.cell.text} です。`,
    }));
  }
  prose.forEach((item, i) => {
    const other = prose.slice(0, i).find(prior => prior.key === item.key && !differentScope(prior.scope, item.scope) && prior.period === item.period && prior.quantity.family === item.quantity.family && (prior.unit !== item.unit || prior.block !== item.block) && !compatible(prior.quantity, item.quantity)
      && ((prior.quantity.quantum === item.quantity.quantum && looksLikeTypo(prior.quantity.value, item.quantity.value)) || isScaleSlip(prior.quantity.value, item.quantity.value)));
    if (!other || item.key.length < 2) return;
    findings.push(makeFinding('cross_value_mismatch', {
      unit: item.unit, block: item.block, cell: item.cell, stated: item.quantity.raw, summary: `「${item.key}」の値が、${locationOf(other.unit)}の本文と違います`, quote: item.sentence, suggestion: 'どちらが正しいか確かめて、そろえる', kind: 'action',
      reason: `ここでは ${item.quantity.raw}、${locationOf(other.unit)}では ${other.quantity.raw}（「${other.sentence.slice(0, 80)}」）です。`,
    }));
  });
  for (const group of byMetric.values()) {
    group.forEach((fact, i) => {
      if (!/[1-9]/.test(fact.period) && !CURRENT.test(fact.header) && !PRIOR.test(fact.header)) return;
      stats.numbers++;
      const other = group.slice(0, i).find(prior => prior.table !== fact.table && !differentScope(prior.scope, fact.scope) && prior.header === fact.header && prior.period === fact.period && prior.scale === fact.scale && prior.quantum === fact.quantum && looksLikeTypo(prior.raw, fact.raw));
      // どちらかの表で同じ列のほかの項目が一致していれば、同じ範囲の表だと言える。
      if (!other || !group.length) return;
      const sharedRows = fact.table.data.filter(row => row !== fact.row && other.table.data.some(prior => metricKey(prior.label) === metricKey(row.label) && prior.numbers.get(other.col) && row.numbers.get(fact.col) && near(prior.numbers.get(other.col).value, row.numbers.get(fact.col).value, 0)));
      if (!sharedRows.length) return;
      findings.push(makeFinding('cross_value_mismatch', {
        unit: fact.unit, block: fact.block, cell: fact.cell, summary: `「${fact.row.label}」の値が、${locationOf(other.unit, other.block)}と違います`, quote: rowQuote(fact.row, fact.cell), suggestion: 'どちらが正しいか確かめて、そろえる', kind: 'action',
        reason: `同じ項目・同じ期間の値が、ここでは ${fact.cell.text}、${locationOf(other.unit, other.block, other.cell.address)} では ${other.cell.text} です。`,
      }));
    });
  }
  return findings;
}

// ---- 日付 ---------------------------------------------------------------------
const WEEK = '日月火水木金土', EN_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'], EN_MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const ERA_START = { 令和: [2019, 5, 1], 平成: [1989, 1, 8], 昭和: [1926, 12, 25], 大正: [1912, 7, 30], R: [2019, 5, 1], H: [1989, 1, 8], S: [1926, 12, 25] };
const validDate = (y, m, d) => { const date = new Date(Date.UTC(y, m - 1, d)); return m >= 1 && m <= 12 && d >= 1 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d; };
const weekday = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();
const eraToWestern = (era, year) => ERA_START[era][0] + (year === '元' ? 1 : Number(year)) - 1;
const JA_DATE = /(?:(令和|平成|昭和|(?<![A-Za-z])[RHS](?=\d))\s*(元|\d{1,2})\s*(?:年|\.)|((?:19|20)\d{2})\s*[年\/.\-])\s*(\d{1,2})\s*[月\/.\-]\s*(\d{1,2})(?!\d)\s*日?(?:\s*[(（]\s*([日月火水木金土])(?:曜日?)?(?:[・･･\/]?\s*祝)?\s*[)）]|\s*([日月火水木金土])曜日)?/g;
const JA_SHORT = /(?<![\d年\/])(?:(\d{1,2})\s*月)\s*(\d{1,2})\s*日(?:\s*[(（]\s*([日月火水木金土])(?:曜日?)?(?:[・･\/]?\s*祝)?\s*[)）]|\s*([日月火水木金土])曜日)?/g;
const DAY_WORD = '(Sun|Mon|Tues?|Wed(?:nes)?|Thu(?:rs?)?|Fri|Sat(?:ur)?)(?:day)?\\.?', MONTH_WORD = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?';
const EN_DATE = new RegExp(`(?:\\b${DAY_WORD},?\\s+)?\\b(?:${MONTH_WORD}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:\\s*,?\\s*((?:19|20)\\d{2}))?|(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_WORD}(?:\\s*,?\\s*((?:19|20)\\d{2}))?)(?:\\s*\\(\\s*${DAY_WORD}\\s*\\))?`, 'gi');
const dayIndex = word => EN_DAYS.findIndex(day => day.slice(0, 3).toLowerCase() === String(word || '').slice(0, 3).toLowerCase());
const monthIndex = word => EN_MONTHS.findIndex(month => month.slice(0, 3).toLowerCase() === String(word || '').slice(0, 3).toLowerCase()) + 1;
export function extractDates(text) {
  const source = fold(text), out = [], covered = [];
  const push = (match, data) => { out.push({ ...data, index: match.index, end: match.index + match[0].length, raw: String(text).slice(match.index, match.index + match[0].length).trim() }); covered.push([match.index, match.index + match[0].length]); };
  for (const m of source.matchAll(JA_DATE)) push(m, { year: m[3] ? Number(m[3]) : eraToWestern(m[1], m[2]), era: m[1] || '', eraYear: m[2] || '', month: Number(m[4]), day: Number(m[5]), week: (m[6] || m[7]) ? WEEK.indexOf(m[6] || m[7]) : -1, language: 'ja' });
  for (const m of source.matchAll(JA_SHORT)) if (!covered.some(([from, to]) => m.index < to && m.index + m[0].length > from)) push(m, { year: 0, month: Number(m[1]), day: Number(m[2]), week: (m[3] || m[4]) ? WEEK.indexOf(m[3] || m[4]) : -1, language: 'ja' });
  for (const m of source.matchAll(EN_DATE)) {
    const month = monthIndex(m[2] || m[6]), day = Number(m[3] || m[5]), year = Number(m[4] || m[7] || 0), week = dayIndex(m[1] || m[8]);
    // 「may 5」のような助動詞を月にしない。
    if (!year && week < 0 && !/^[A-Z]/.test(m[2] || m[6])) continue;
    push(m, { year, month, day, week: m[1] || m[8] ? week : -1, language: 'en' });
  }
  return out.sort((a, b) => a.index - b.index);
}
function correctWeekday(date, day) {
  if (date.language === 'ja') return date.raw.replace(/([(（]\s*)[日月火水木金土]|[日月火水木金土](?=曜日)/, (all, open) => (open ? open + WEEK[day] : WEEK[day]));
  const word = date.raw.match(/\b(Sun|Mon|Tues?|Wed(?:nes)?|Thu(?:rs?)?|Fri|Sat(?:ur)?)(?:day)?\b/i)?.[0] || '';
  return date.raw.replace(word, /day$/i.test(word) ? EN_DAYS[day] : EN_DAYS[day].slice(0, 3));
}
function checkDates(document, stats) {
  const findings = [], dated = [];
  for (const unit of document.units) for (const block of unit.blocks) {
    const holders = block.table ? block.table.rows.flatMap(row => row.map(cell => ({ text: cell.text, cell }))) : [{ text: block.text, cell: null }];
    for (const holder of holders) for (const date of extractDates(holder.text)) dated.push({ ...date, unit, block, cell: holder.cell, text: holder.text });
  }
  const years = [...new Set(dated.map(item => item.year).filter(Boolean))];
  dated.forEach((item, i) => {
    const { unit, block, cell } = item;
    let year = item.year, assumed = false;
    if (!year) {
      // 年を省いた日付は、同じ段落か同じページの直前の日付、または文書に1つだけある年を基準にする。
      const earlier = dated.slice(0, i).reverse().find(prior => prior.year && prior.unit === unit && i - dated.indexOf(prior) <= 12);
      year = earlier?.block === block ? earlier.year : years.length === 1 ? years[0] : 0;
      if (earlier?.block === block && earlier.cell === cell && earlier.month > item.month &&
          /^\s*(?:から|[〜～~]|-|to|through|until)\s*$/i.test(fold(item.text).slice(earlier.end, item.index))) year++;
      assumed = true;
    }
    stats.numbers++;
    const name = item.language === 'ja' ? `${year || ''}${year ? '年' : ''}${item.month}月${item.day}日` : `${EN_MONTHS[item.month - 1] || item.month} ${item.day}${year ? `, ${year}` : ''}`;
    if (item.month < 1 || item.month > 12 || !validDate(year || 2024, item.month, item.day)) {
      if (item.language === 'ja' && /[./\-]/.test(item.raw) && !/月/.test(item.raw) && item.month > 12) return;
      findings.push(makeFinding('date_weekday_mismatch', { unit, block, cell, summary: `存在しない日付です（${item.raw}）`, quote: item.raw, suggestion: '日付を確かめる', kind: 'action', reason: `${name} は暦にありません。` }));
      return;
    }
    if (item.era && ERA_START[item.era]) {
      const [sy, sm, sd] = ERA_START[item.era], value = Date.UTC(item.year, item.month - 1, item.day), limit = { 平成: Date.UTC(2019, 3, 30), H: Date.UTC(2019, 3, 30), 昭和: Date.UTC(1989, 0, 7), S: Date.UTC(1989, 0, 7) }[item.era];
      if (value < Date.UTC(sy, sm - 1, sd)) findings.push(makeFinding('date_weekday_mismatch', { unit, block, cell, severity: 'medium', summary: `元号の始まりより前の日付です（${item.raw}）`, quote: item.raw, suggestion: '元号と年を確かめる', kind: 'action', reason: `${item.era}は${sy}年${sm}月${sd}日からです。` }));
      else if (limit && value > limit && item.year <= new Date(limit).getUTCFullYear()) findings.push(makeFinding('date_weekday_mismatch', { unit, block, cell, severity: 'medium', summary: `改元後の日付が前の元号で書かれています（${item.raw}）`, quote: item.raw, suggestion: '元号と年を確かめる', kind: 'action', reason: 'この日付は次の元号になっています。' }));
    }
    if (item.week < 0 || !year) return;
    const actual = weekday(year, item.month, item.day);
    if (actual === item.week) return;
    if (assumed && [year + 1, year - 1].some(other => validDate(other, item.month, item.day) && weekday(other, item.month, item.day) === item.week) && years.length > 1) return;
    const label = item.language === 'ja' ? `${WEEK[actual]}曜日` : `${EN_DAYS[actual]}（${WEEK[actual]}曜日）`;
    findings.push(makeFinding('date_weekday_mismatch', { unit, block, cell, summary: `${name} は${label}です`, quote: item.raw, suggestion: correctWeekday(item, actual), reason: `${assumed ? `${year}年の日付として確かめると、` : ''}暦では ${year}年${item.month}月${item.day}日は${WEEK[actual]}曜日です。記載は${WEEK[item.week]}曜日です。` }));
  });
  // 期間の逆転
  dated.forEach((from, i) => {
    const to = dated[i + 1];
    if (!to || to.block !== from.block || to.cell !== from.cell || !/^\s*(?:から|[〜～~]|-|to|through|until)\s*$/i.test(fold(from.text).slice(from.end, to.index)) || !from.year) return;
    const year = to.year || from.year;
    if (!to.year && to.month < from.month) return;
    if (validDate(from.year, from.month, from.day) && validDate(year, to.month, to.day) && Date.UTC(year, to.month - 1, to.day) < Date.UTC(from.year, from.month - 1, from.day)) {
      findings.push(makeFinding('date_weekday_mismatch', { unit: from.unit, block: from.block, cell: from.cell, summary: '期間の終わりが始まりより前になっています', quote: from.text.slice(from.index, to.end).trim(), suggestion: '開始日と終了日を確かめる', kind: 'action', reason: `${from.raw} より ${to.raw} の方が前の日付です。` }));
    }
  });
  // 西暦と和暦の併記
  for (const unit of document.units) for (const block of unit.blocks) {
    const source = fold(block.text), pattern = /((?:19|20)\d{2})\s*年?(度)?\s*[(（]\s*(令和|平成|昭和)\s*(元|\d{1,2})\s*年?(?:度)?\s*[)）]|(令和|平成|昭和)\s*(元|\d{1,2})\s*年(度)?\s*[(（]\s*((?:19|20)\d{2})\s*年?(?:度)?\s*[)）]/g;
    for (const m of source.matchAll(pattern)) {
      const western = Number(m[1] || m[8]), era = m[3] || m[5], year = m[4] || m[6], expected = eraToWestern(era, year);
      stats.numbers++;
      if (expected === western) continue;
      const right = Object.keys(ERA_START).filter(name => name.length > 1).find(name => western > ERA_START[name][0] || (western === ERA_START[name][0])), eraYear = western - ERA_START[right][0] + 1;
      findings.push(makeFinding('date_weekday_mismatch', { unit, block, summary: `西暦と和暦の年が合いません（${m[0].trim()}）`, quote: block.text.slice(m.index, m.index + m[0].length).trim(), suggestion: '西暦と和暦の年を確かめる', kind: 'action', reason: `${era}${year}年は${expected}年です。${western}年は${right}${eraYear === 1 ? '元' : eraYear}年です。` }));
    }
    // 日付の列と曜日の列が分かれている表
    if (block.table) for (const row of block.table.rows) {
      const date = row.map(cell => ({ cell, found: extractDates(cell.text)[0] })).find(item => item.found && item.found.year && item.found.week < 0), day = row.find(cell => /^[日月火水木金土](?:曜日?)?$/.test(cell.text.trim()));
      if (!date || !day || !validDate(date.found.year, date.found.month, date.found.day)) continue;
      const actual = weekday(date.found.year, date.found.month, date.found.day);
      stats.numbers++;
      if (WEEK[actual] !== day.text.trim()[0]) findings.push(makeFinding('date_weekday_mismatch', { unit, block, cell: day, summary: `${date.cell.text} は${WEEK[actual]}曜日です`, quote: day.address ? day.text : `${date.cell.text} | ${day.text}`, suggestion: day.text.replace(/[日月火水木金土]/, WEEK[actual]), reason: `暦では${WEEK[actual]}曜日です。記載は${day.text}です。`, key: date.cell.text }));
    }
  }
  return findings;
}

// ---- 原文との数値の突き合わせ --------------------------------------------------------
function quantityPool(document, language) {
  const pool = [];
  for (const unit of document.units) for (const block of unit.blocks) {
    if (block.table) {
      const table = readTable(block, tableContext(unit, block));
      const caption = table && tableUnit(table);
      for (const row of block.table.rows) for (const cell of row) {
        const number = numberOf(cell);
        if (number) { const scale = caption?.scale || 1; pool.push({ value: number.percent ? number.value : number.value * scale, quantum: number.unit * (number.percent ? 1 : scale), family: number.percent ? 'percent' : caption?.family || '', explicit: false, raw: cell.text, bare: number.value, unit, block, cell, sentence: cell.text }); }
        else for (const quantity of extractQuantities(cell.text, language)) pool.push({ ...quantity, bare: quantity.value, unit, block, cell, sentence: cell.text });
      }
    } else for (const sentence of sentencesOf(block.text)) for (const quantity of extractQuantities(sentence.text, language)) pool.push({ ...quantity, bare: quantity.value, unit, block, cell: null, sentence: sentence.text.trim() });
  }
  return pool;
}
const familyFits = (a, b) => !a.family || !b.family || a.family === b.family || [a.family, b.family].includes('count') && !['percent', 'point', 'bps'].includes(a.family) && !['percent', 'point', 'bps'].includes(b.family);
function checkAgainstSource(target, references, stats, sumsByCell) {
  const findings = [], targetPool = quantityPool(target, 'en'), sourcePool = references.flatMap(document => quantityPool(document, 'ja').map(item => ({ ...item, document })));
  const fits = (a, b) => familyFits(a, b) && (compatible(a, b) || (!a.explicit && !b.explicit && Math.abs(a.bare) === Math.abs(b.bare)));
  const describe = item => ({ document: item.document, unit: item.unit, block: item.block, cell: item.cell, quote: item.sentence });
  const usedTargets = new Set(), usedSources = new Set();

  // 形の同じ表どうしは、セルを1つずつ突き合わせる。7割以上が一致する組だけを対応する表とみなす。
  const tablesOf = document => document.units.flatMap(unit => unit.blocks.filter(block => block.table).map(block => ({ document, unit, block, table: readTable(block, tableContext(unit, block)) }))).filter(item => item.table);
  const sourceTables = references.flatMap(tablesOf);
  for (const own of tablesOf(target)) {
    let best = null, ties = [];
    const flat = item => item.table.data.map(row => [...row.numbers.entries()].sort((a, b) => a[0] - b[0]).map(([col, number]) => ({ row, col, number, cell: row.byColumn.get(col) })));
    const mine = flat(own), unitA = tableUnit(own.table);
    for (const other of sourceTables) {
      const theirs = flat(other), unitB = tableUnit(other.table);
      if (mine.length !== theirs.length || mine.some((row, i) => row.length !== theirs[i].length)) continue;
      const pairs = mine.flatMap((row, i) => row.map((cell, j) => [cell, theirs[i][j]]));
      if (pairs.length < 3) continue;
      const sameScale = !unitA || !unitB || unitA.scale === unitB.scale;
      const equal = ([a, b], ratio) => near(Math.abs(a.number.value) * ratio, Math.abs(b.number.value), Math.max(a.number.unit * ratio, b.number.unit) * (ratio === 1 ? 0.01 : 0.51));
      const ratio = sameScale ? 1 : unitA.scale / unitB.scale;
      const scaledMatch = pairs.filter(pair => equal(pair, pair[0].number.percent ? 1 : ratio)).length, rawMatch = pairs.filter(pair => equal(pair, 1)).length;
      const matched = Math.max(scaledMatch, rawMatch);
      if (matched < pairs.length * 0.7) continue;
      const score = matched / pairs.length;
      if (score === best?.score) ties.push({ other, pairs, wrongCaption: !sameScale && rawMatch > scaledMatch, ratio: rawMatch > scaledMatch ? 1 : ratio, equal });
      if (!best || score > best.score) {
        ties = [];
        best = { other, pairs, score, unitB, wrongCaption: !sameScale && rawMatch > scaledMatch, ratio: rawMatch > scaledMatch ? 1 : ratio, equal };
      }
    }
    if (!best) continue;
    stats.numbers += best.pairs.length;
    for (const item of targetPool) if (item.block === own.block) usedTargets.add(item);
    for (const item of sourcePool) if (item.block === best.other.block) usedSources.add(item);
    if (best.wrongCaption && ties.some(tie => !tie.wrongCaption)) continue;
    if (best.wrongCaption) {
      findings.push(makeFinding('unit_conversion_mismatch', { unit: own.unit, block: own.block, summary: '表の単位が原文と違います', quote: own.block.table.title || own.table.headers.map(row => row.cells.map(cell => cell.text).join(' | ')).join(' ') || own.block.text.split('\n')[0], suggestion: '表の単位（thousand / million / billion など）を確かめる', kind: 'action',
        reason: '表の数値は原文と同じですが、単位の表示が違うため、金額の桁が変わっています。', reference: { ...best.other, quote: best.other.block.table.title || best.other.block.text.split('\n')[0] } }));
      continue;
    }
    for (const [index, [a, b]] of best.pairs.entries()) {
      const equalMagnitude = best.equal([a, b], a.number.percent ? 1 : best.ratio);
      if (equalMagnitude && Math.sign(a.number.value) * Math.sign(b.number.value) >= 0) continue;
      // 同率の表が複数あるときは、どの表とも合わないセルだけを指摘する。
      if (ties.some(tie => { const [x, y] = tie.pairs[index]; return tie.equal([x, y], x.number.percent ? 1 : tie.ratio) && Math.sign(x.number.value) * Math.sign(y.number.value) >= 0; })) continue;
      const key = a.cell.address ? '' : `${own.block.blockId}|${a.cell.row}:${a.cell.col}`;
      const mismatch = makeFinding('unit_conversion_mismatch', equalMagnitude ? {
        unit: own.unit, block: own.block, cell: a.cell, key, summary: `「${a.row.label}」の正負が原文と逆です`, quote: rowQuote(a.row, a.cell), suggestion: '符号を確かめる', kind: 'action', reason: `原文は ${b.cell.text}、対象は ${a.cell.text} です。`, reference: { ...best.other, cell: b.cell, quote: rowQuote(b.row, b.cell) }
      } : {
        unit: own.unit, block: own.block, cell: a.cell, key, summary: `「${a.row.label || a.cell.text}」の数値が原文の表と違います`, quote: rowQuote(a.row, a.cell), suggestion: best.ratio === 1 ? b.cell.text : '原文の数値と単位を確かめる', kind: best.ratio === 1 ? 'replacement' : 'action',
        reason: `原文の表では ${b.cell.text}（${b.row.label}）、対象では ${a.cell.text} です。`, reference: { ...best.other, cell: b.cell, quote: rowQuote(b.row, b.cell) } });
      // 符号を含め原文と検算結果が一致した場合だけまとめる。表示上の丸めは使わない。
      const same = sumsByCell.get(a.cell)?.find(({ expected }) => {
        const scaled = expected * (a.number.percent ? 1 : best.ratio);
        return Math.abs(scaled - b.number.value) <= Number.EPSILON * 8 * Math.max(Math.abs(scaled), Math.abs(b.number.value));
      });
      if (!same) findings.push(mismatch);
      else {
        for (const key of ['reference_file', 'reference_page', 'reference_location_label', 'reference_quote']) same.finding[key] = mismatch[key];
        same.finding.reason += mismatch.reason;
      }
    }
  }

  for (const item of targetPool) {
    if (usedTargets.has(item)) continue;
    const hits = sourcePool.filter(other => fits(item, other));
    if (hits.length) { usedTargets.add(item); hits.forEach(other => usedSources.add(other)); if (item.explicit) stats.numbers++; }
  }
  for (const item of targetPool) {
    if (usedTargets.has(item) || !item.explicit) continue;
    stats.numbers++;
    const open = sourcePool.filter(other => !usedSources.has(other) && other.explicit && familyFits(item, other) && ((item.family || other.family) !== 'percent' || item.family === other.family));
    const slip = open.find(other => item.family !== 'percent' && isScaleSlip(item.value, other.value)), typo = !slip && open.find(other => looksLikeTypo(item.value, other.value) || (item.family === 'percent' && other.family === 'percent' && looksLikeTypo(item.value * 10, other.value * 10)));
    const other = slip || typo;
    if (!other) continue;
    usedTargets.add(item); usedSources.add(other);
    const factor = slip ? Math.round(Math.log10(Math.abs(item.value / other.value))) : 0;
    findings.push(makeFinding('unit_conversion_mismatch', {
      unit: item.unit, block: item.block, cell: item.cell, stated: item.raw, summary: slip ? `「${item.raw}」は原文「${other.raw}」と桁が違います` : `「${item.raw}」は原文「${other.raw}」と数字が違います`, quote: item.sentence, suggestion: suggestConversion(item, other), kind: 'action',
      reason: slip ? `原文の ${other.raw} に対して、英文の ${item.raw} は ${factor > 0 ? `${comma(10 ** factor)}倍` : `${comma(10 ** -factor)}分の1`}の金額になっています。` : '数字の入れ替わりか打ち間違いの可能性があります。', reference: describe(other), scope: 'translation_consistency',
    }));
  }
  // 原文にある金額が英文のどこにも無い。大半が対応している文書どうしのときだけ見る。
  const important = sourcePool.filter(item => item.explicit && item.scaled && !item.cell && item.family && !['percent', 'point', 'bps', 'count'].includes(item.family));
  const missing = important.filter(item => !usedSources.has(item));
  if (important.length >= 3 && missing.length <= important.length * 0.4) {
    const seen = new Set();
    for (const item of missing) {
      const key = `${item.value}`;
      if (seen.has(key) || seen.size >= 10) continue;
      seen.add(key);
      findings.push(makeFinding('unit_conversion_mismatch', { unit: target.units[0], severity: 'medium', confidence: 0.7, summary: `原文の「${item.raw}」が英文に見当たりません`, quote: '', suggestion: '訳し漏れか、別の表記になっていないか確かめる', kind: 'action', reason: `原文の${locationOf(item.unit, item.block)}にある金額に対応する値を、英文の中から見つけられませんでした。`, reference: describe(item), scope: 'translation_consistency', key: item.raw }));
    }
  }
  return findings;
}
// 日英で同じものを指すと言い切れる見出し語。
const LABEL_PAIRS = [
  [/内線/, /\bext(?:ension)?\b/i], [/電話|TEL/i, /\b(?:tel|phone|telephone)\b/i], [/FAX|ファクス|ファックス/i, /\bfax\b/i], [/郵便|〒/, /\b(?:zip|postal)\b/i], [/型番|品番|機種/, /\b(?:model|part)\b/i], [/号室|部屋|会議室/, /\broom\b/i], [/受付番号|整理番号|管理番号|文書番号/, /\b(?:reference|ref|control|document|receipt)\b/i], [/契約番号/, /\bcontract\b/i], [/社員番号/, /\bemployee\b/i],
  [/承認/, /\bapprov/i], [/発行/, /\bissue/i], [/作成/, /\b(?:prepar|creat|draft)/i], [/改訂|改定/, /\brevis/i], [/開催/, /\b(?:event|held|holding)\b/i], [/締切|期限|〆切/, /\b(?:deadline|due)\b/i], [/開始/, /\b(?:start|commence|begin)/i], [/終了/, /\b(?:end|complet|finish)/i], [/提出/, /\b(?:submi|filing)/i], [/支払/, /\bpay/i], [/納品|納入|納期/, /\bdeliver/i], [/公開|公表/, /\b(?:publi|disclos|releas)/i], [/施行|発効/, /\beffective/i], [/締結|契約/, /\b(?:execut|agreement|contract|conclu)/i],
];
/** 文書を、行（段落の1文ずつ、または表の文字のセル）に分ける。 */
const linesOf = document => document.units.flatMap(unit => unit.blocks.flatMap(block => passagesOf(block).flatMap(({ text, cell }) => String(text).split('\n').filter(line => line.trim()).map(line => ({ unit, block, cell, text: line })))));
/** 桁区切りも単位も無い4桁以上の数（内線・番号など）。年・日付と、単位付きの量はほかの検算に任せる。 */
function plainNumbers(line, language) {
  const text = fold(line.text), years = yearStarts(text), covered = [...extractDates(line.text), ...extractQuantities(line.text, language).filter(item => item.explicit)];
  return [...text.matchAll(/(?<![\d.,A-Za-z_])\d{4,12}(?![\d%A-Za-z_]|[.,]\d)|(?<=\b[A-Za-z]{2,}\.)\d{4,12}(?![\d%A-Za-z_]|[.,]\d)/g)]
    .filter(m => !years.has(m.index) && !covered.some(item => item.index < m.index + m[0].length && item.end > m.index))
    .map(m => ({ ...line, digits: m[0], raw: m[0], index: m.index, language }));
}
const isSwap = (a, b) => { if (a.length !== b.length || a === b) return false; const at = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [i])); return at.length === 2 && a[at[0]] === b[at[1]] && a[at[1]] === b[at[0]]; };
const looksSwapped = (a, b) => isSwap(a, b) && [...a].findIndex((ch, i) => ch !== b[i]) + 1 === [...a].findLastIndex((ch, i) => ch !== b[i]);
const isOneDigit = (a, b) => a.length === b.length && [...a].filter((ch, i) => ch !== b[i]).length === 1;
/** 桁区切りの無い番号と、日付（月日）の食い違い。対応する相手が1つに決まるときだけ指摘する。 */
function checkLinesAgainstSource(target, references, stats) {
  const findings = [], own = linesOf(target), sources = references.map(document => ({ document, lines: linesOf(document).map(line => ({ ...line, document })) })), theirs = sources.flatMap(item => item.lines);
  // 番号の種類（内線・型番など、先頭の9組）は行全体、日付の種類は「見出し：値」の見出しどうしだけで、別物と判断する。
  const clash = (pairs, en, ja) => pairs.some(([, pattern]) => pattern.test(en)) && pairs.some(([pattern]) => pattern.test(ja)) && !pairs.some(([x, y]) => x.test(ja) && y.test(en));
  const heading = text => /^\s*([^:：]{1,30})[:：]/.exec(text)?.[1] || '';
  const conflictingLabels = (a, b) => clash(LABEL_PAIRS.slice(0, 9), a.text, b.text) || clash(LABEL_PAIRS.slice(9), heading(a.text), heading(b.text));
  const labelled = (a, b) => LABEL_PAIRS.some(([ja, en]) => ja.test(b.text) && en.test(a.text));
  // 行の数がそろっている文書どうしは、同じ順番の行を対応する行とみなす。
  const place = new Map();
  own.forEach((line, i) => place.set(line, i));
  for (const { lines } of sources) lines.forEach((line, i) => place.set(line, lines.length === own.length ? i : -1));
  const facing = (a, b) => place.get(a.line) === place.get(b.line);
  const report = (type, a, b, extra) => findings.push(makeFinding(type, { unit: a.unit, block: a.block, cell: a.cell, stated: a.raw, quote: a.text.trim(), kind: 'action', reference: { document: b.document, unit: b.unit, block: b.block, cell: b.cell, quote: b.text.trim() }, scope: 'translation_consistency', key: `${a.raw}|${b.raw}`, ...extra }));
  /** 互いに相手が1つしか無い組だけを返す。 */
  const pairs = (left, right, fits) => left.flatMap(a => { const found = right.filter(b => !conflictingLabels(a, b) && fits(a, b)); return found.length === 1 && left.filter(other => !conflictingLabels(other, found[0]) && fits(other, found[0])).length === 1 ? [[a, found[0]]] : []; });
  const uniqueBy = (list, key) => [...new Map(list.map(item => [key(item), item])).values()];

  // 相手の文書のどこかに同じ数があれば、食い違いではない。
  const digitsOf = document => new Set(document.units.flatMap(unit => [unit.plainText, ...unit.blocks.map(block => block.text)]).flatMap(text => (fold(text).replace(/(\d),(?=\d{3}(?!\d))/g, '$1').match(/\d+/g) || [])));
  const known = new Set(references.flatMap(document => [...digitsOf(document)])), mine = digitsOf(target);
  const numbers = (lines, language, other) => uniqueBy(lines.flatMap(line => plainNumbers(line, language).map(item => ({ ...item, line }))).filter(item => !other.has(item.digits)), item => item.digits);
  const a4 = numbers(own, 'en', known), b4 = numbers(theirs, 'ja', mine);
  stats.numbers += a4.length;
  for (const [a, b] of pairs(a4, b4, (x, y) => looksSwapped(x.digits, y.digits) || ((isSwap(x.digits, y.digits) || isOneDigit(x.digits, y.digits)) && (labelled(x, y) || facing(x, y))))) report('unit_conversion_mismatch', a, b, {
    summary: `「${a.raw}」は原文「${b.raw}」と数字が違います`, suggestion: `原文の値を確かめる（原文は ${b.raw}）`, reason: isSwap(a.digits, b.digits) ? `原文の ${b.raw} と、2つの桁が入れ替わっています。` : `原文の ${b.raw} と、1桁だけ違います。`,
  });

  const datesIn = lines => lines.flatMap(line => { const list = extractDates(line.text); return list.map(date => ({ ...line, line, date, raw: date.raw, only: list.length === 1 })); });
  const dayKey = item => `${item.date.month}/${item.date.day}`, valid = item => validDate(item.date.year || 2024, item.date.month, item.date.day);
  const everyDate = document => new Set(document.units.flatMap(unit => [unit.plainText, ...unit.blocks.map(block => block.text)]).flatMap(text => extractDates(text).map(date => `${date.month}/${date.day}`)));
  const theirDays = new Set(references.flatMap(document => [...everyDate(document)])), myDays = everyDate(target);
  const zone = /\b(?:[ECMP][SD]T|UTC|GMT|JST)\b|現地時間|日本時間|local time/;
  const loose = (lines, other) => uniqueBy(datesIn(lines).filter(item => valid(item) && !other.has(dayKey(item)) && !zone.test(item.text)), dayKey);
  const a5 = loose(own, theirDays), b5 = loose(theirs, myDays);
  stats.numbers += a5.length;
  const sameYear = (x, y) => !x.date.year || !y.date.year || x.date.year === y.date.year;
  // 1行に1つずつの日付が、見出し語か行の順番で対応している。または、同じ月で日だけ違う組が1つだけある。
  const done = new Set();
  for (const fits of [(x, y) => x.only && y.only && sameYear(x, y) && labelled(x, y) && (facing(x, y) || x.date.month === y.date.month), (x, y) => x.only && y.only && sameYear(x, y) && facing(x, y), (x, y) => sameYear(x, y) && x.date.month === y.date.month]) {
    for (const [a, b] of pairs(a5.filter(item => !done.has(item)), b5.filter(item => !done.has(item)), fits)) {
      done.add(a); done.add(b);
      report('date_mismatch', a, b, { summary: `日付「${a.raw}」が原文「${b.raw}」と違います`, suggestion: `原文の日付を確かめる（原文は ${b.date.month}月${b.date.day}日）`, reason: `原文は ${b.raw}、対象は ${a.raw}（${a.date.month}月${a.date.day}日）です。` });
    }
  }
  return findings;
}
function suggestConversion(item, source) {
  if (item.family === 'percent') return `原文の値を確かめる（原文は ${source.raw}）`;
  const value = Math.abs(source.value), [scale, word] = value >= 1e12 ? [1e12, 'trillion'] : value >= 1e9 ? [1e9, 'billion'] : value >= 1e6 ? [1e6, 'million'] : [1, ''];
  const number = String(Number((value / scale).toPrecision(10))).replace(/\B(?=(\d{3})+(?!\d)(?!.*\.\d))/g, ',');
  return `原文の値を確かめる（${source.raw} は ${source.family === 'JPY' ? '¥' : ''}${number}${word ? ` ${word}` : ''}）`;
}

// ---- 入口 ---------------------------------------------------------------------
/** 部首用の文字などが残った文書は、検算のあいだだけふつうの漢字へ直した写しを使う（PDF 以外と、直す前に読み込んだ文書のため）。 */
function normalizeDocument(document) {
  const same = text => normalizeCjkVariants(text) === String(text ?? '');
  // 以下の全検査（原文側も含む）には欄外を含まないビューだけを渡す。
  document = { ...document, units: document.units.map(unit => {
    if (unit.checkText == null && !unit.blocks.some(block => block.running)) return unit;
    const blocks = unit.blocks.filter(block => !block.running);
    return { ...unit, blocks, plainText: unit.checkText ?? blocks.map(block => block.text).join('\n') };
  }) };
  const clean = unit => same(unit.plainText) && same(unit.sheetName) && unit.blocks.every(block => same(block.text) && (!block.table || (same(block.table.title) && block.table.rows.every(row => row.every(cell => same(cell.text))))));
  if (document.units.every(clean)) return document;
  const fixTable = table => ({ ...table, title: normalizeCjkVariants(table.title), rows: table.rows.map(row => row.map(cell => ({ ...cell, text: normalizeCjkVariants(cell.text) }))) });
  return { ...document, units: document.units.map(unit => (clean(unit) ? unit : {
    ...unit, ...(unit.checkText == null ? {} : { checkText: normalizeCjkVariants(unit.checkText) }), plainText: normalizeCjkVariants(unit.plainText), sheetName: normalizeCjkVariants(unit.sheetName),
    blocks: unit.blocks.map(block => ({ ...block, text: normalizeCjkVariants(block.text), table: block.table ? fixTable(block.table) : block.table })),
  })) };
}
/**
 * @param {{ target, references?, units?, referenceUnits?, options? }} input units / referenceUnits は確認する範囲（番号の Set）。
 * @returns {{ findings, coverage }}
 */
export function runLocalChecks({ target, references = [], units = null, referenceUnits = {}, options = {} } = {}) {
  if (!target) return { findings: [], coverage: { totalUnits: 0, checkedUnitsLocal: 0, checkedUnitsAi: 0, tablesChecked: 0, numbersVerified: 0, isPartial: false, uncheckedItems: [] } };
  const written = normalizeDocument(withRunningOnce(target, units));
  target = normalizeDocument(target); references = references.map(normalizeDocument);
  const { checkWriting = true, checkNumbers = true, checkTranslation = true } = options;
  const limit = (document, allowed) => (allowed ? { ...document, units: document.units.filter(unit => allowed.has(unit.unitNumber)) } : document);
  // scoped は表・数値の検算用（反復する欄外なし）。prose は日付・表記用（反復する欄外を1回だけ含む）。
  const scoped = limit(target, units), prose = limit(written, units), sources = references.map(document => limit(document, referenceUnits[document.id] || null));
  const stats = { numbers: 0, tables: 0 }, findings = [], sumsByCell = new Map();
  if (checkNumbers) {
    const tables = [];
    for (const unit of scoped.units) for (const block of unit.blocks) {
      if (block.table) {
        const table = readTable(block, tableContext(unit, block));
        if (!table) continue;
        stats.tables++;
        tables.push({ unit, table });
        findings.push(...checkSums(unit, table, stats, sumsByCell), ...checkRates(unit, table, stats));
      }
    }
    for (const unit of scoped.units) for (const block of unit.blocks) for (const { text, cell } of passagesOf(block)) for (const sentence of sentencesOf(text)) {
      const rates = checkProseRates(unit, block, cell, sentence.text, scoped.language, stats);
      findings.push(...rates, ...(rates.length ? [] : checkProseTriple(unit, block, cell, sentence.text, scoped.language, stats)), ...checkProseBreakdown(unit, block, cell, sentence.text, stats));
    }
    for (const { unit, table } of tables) findings.push(...checkTotalAfterTable(unit, table, stats));
    findings.push(...checkCrossValues(scoped, tables, stats), ...checkDates(prose, stats));
  }
  if (checkTranslation && sources.length && ['en', 'mixed'].includes(target.language)) {
    const japanese = sources.filter(document => ['ja', 'mixed', 'unknown'].includes(document.language));
    if (japanese.length) findings.push(...checkAgainstSource(scoped, japanese, stats, sumsByCell), ...checkLinesAgainstSource(scoped, japanese, stats));
  }
  if (checkWriting) {
    const note = (type, unit, block, item, cell = null) => makeFinding(type, { unit, block, cell, severity: item.severity || 'low', confidence: item.confidence ?? 0.85, summary: item.summary, quote: item.quote, suggestion: item.suggestion || '', kind: item.kind, reason: item.reason });
    for (const unit of prose.units) {
      for (const block of unit.blocks) {
        for (const { text, cell } of passagesOf(block)) {
          for (const item of findUnbalancedBrackets(text, { context: target.format === 'pdf' ? unit.plainText : '' })) findings.push(note('notation', unit, block, item, cell));
          for (const item of findRepeatedWords(text)) findings.push(note('notation', unit, block, item, cell));
        }
        const agreement = scoped.language === 'ja' || block.table || block.type === 'code' ? null : detectNumberOfAgreementCandidate(block.text, unit.unitNumber);
        if (agreement) findings.push(note('grammar', unit, block, { summary: '主語「the number of ...」と動詞が合っていない可能性があります', quote: agreement.quote, suggestion: agreement.suggestion, severity: 'medium', confidence: 0.8, reason: '「the number of ...」は単数として扱うため、動詞は is / was になります。' }));
      }
    }
    for (const item of findSpellingVariants(prose.units)) findings.push(note('notation', item.unit, item.block, item));
    for (const item of findNumberingIssues(scoped.units, target.units)) findings.push(note('numbering', item.unit, item.block, item));
  }
  const unique = [...new Map(findings.map(finding => [finding.id, finding])).values()].sort((a, b) => a.page - b.page);
  const readable = scoped.units.filter(unit => !unit.isImageOnly);
  const uncheckedItems = [...(target.uncheckedReasons || []).filter(item => !item.unitNumber || !units || units.has(item.unitNumber))];
  for (const document of references) for (const item of document.uncheckedReasons || []) uncheckedItems.push({ ...item, unitNumber: undefined, label: `${document.fileName} ${item.label || ''}`.trim() });
  if (units && units.size < target.units.length) uncheckedItems.push({ label: '選んだ範囲の外', reason: `${target.units.length - scoped.units.length}${target.unitKind === 'page' ? 'ページ' : target.unitKind === 'sheet' ? 'シート' : target.unitKind === 'slide' ? 'スライド' : 'セクション'}は、範囲に含めていないため確認していません。` });
  return {
    findings: unique,
    coverage: {
      totalUnits: target.units.length, checkedUnitsLocal: readable.length, checkedUnitsAi: 0, tablesChecked: stats.tables, numbersVerified: stats.numbers,
      isPartial: readable.length < target.units.length || uncheckedItems.length > 0, uncheckedItems,
    },
  };
}
