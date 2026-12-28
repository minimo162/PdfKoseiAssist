// 値は比較用の基準単位、raw と index/end は入力のまま。表示の桁と倍率は別に持つ。
// 年月や通貨同士、暦日と営業日など、固定の比がないものは換算しない。
export const JP_SCALE = { 兆: 1e12, 千億: 1e11, 百億: 1e10, 十億: 1e9, 億: 1e8, 千万: 1e7, 百万: 1e6, 十万: 1e5, 万: 1e4, 千: 1e3 };
const EN_SCALE = { trillion: 1e12, tn: 1e12, billion: 1e9, bn: 1e9, million: 1e6, mn: 1e6, thousand: 1e3 };
const units = new Map(), phrases = [];
function register(family, factor, words) {
  for (const word of words.split('|')) {
    units.set(word.toLowerCase().replace(/ /g, ''), { family, factor });
    if (word.includes(' ')) phrases.push(word);
  }
}
register('JPY', 1, '円|¥|JPY|yen|Japanese yen');
register('USD', 1, '米ドル|ドル|US$|$|USD|US dollars|US dollar|dollars|dollar');
register('EUR', 1, 'ユーロ|€|EUR|euros|euro');
register('GBP', 1, '英ポンド|£|GBP');
register('CNY', 1, '人民元|CNY|RMB|yuan');
register('percent', 1, '%|パーセント|percent|per cent|pct');
register('point', 1, 'ポイント|パーセントポイント|percentage point|percentage points|point|points|pt|pts|pp');
register('point', 0.01, 'ベーシスポイント|basis points|basis point|bp|bps');
register('mass', 1, 'g|グラム|gram|grams');
register('mass', 0.001, 'mg|ミリグラム|milligram|milligrams');
register('mass', 1e3, 'kg|キログラム|kilogram|kilograms|kgs');
register('mass', 1e6, 't|トン|tonne|tonnes|metric ton|metric tons|metric tonne|metric tonnes');
register('length', 1, 'm|メートル|meter|metre|meters|metres');
register('length', 1e3, 'km|キロメートル|kilometer|kilometre|kilometers|kilometres');
register('length', 0.01, 'cm|センチメートル|centimeter|centimetre|centimeters|centimetres');
register('length', 0.001, 'mm|ミリメートル|millimeter|millimetre|millimeters|millimetres');
register('area', 1, '㎡|m²|m2|m^2|平方メートル|square metres|square meters|square metre|square meter');
register('area', 1e4, 'ha|ヘクタール|hectares|hectare');
register('area', 1e6, '㎢|km²|km2|km^2|平方キロメートル|square kilometres|square kilometers');
register('volume', 1, 'L|ℓ|リットル|liters|litres|liter|litre');
register('volume', 0.001, 'mL|ミリリットル|milliliters|millilitres|milliliter|millilitre|cm³|cm3|cm^3|立方センチメートル');
register('volume', 1e3, 'kL|キロリットル|㎥|m³|m3|m^3|立方メートル|cubic metres|cubic meters');
register('energy', 1, 'Wh|ワット時');
register('energy', 1e3, 'kWh|キロワット時');
register('energy', 1e6, 'MWh|メガワット時');
register('energy', 1e9, 'GWh|ギガワット時');
register('power', 1, 'W|ワット|watts|watt');
register('power', 1e3, 'kW|キロワット|kilowatts|kilowatt');
register('power', 1e6, 'MW|メガワット|megawatts|megawatt');
register('duration', 1, '秒|秒間|s|sec|secs|second|seconds');
register('duration', 60, '分|分間|min|mins|minute|minutes');
register('duration', 3600, '時間|h|hr|hrs|hour|hours');
register('duration', 86400, '日間|day|days|日');
register('duration', 604800, '週間|週|weeks|week');
register('business-day', 1, '営業日|営業日間|business day|business days|working day|working days');
register('month', 1, 'か月|カ月|ケ月|箇月|ヶ月|か月間|months|month');
register('work-hour', 1, '人時|人時間|person-hours|person-hour');
register('work-day', 1, '人日|person-days|person-day');
register('work-month', 1, '人月|person-months|person-month');
register('people', 1, '人|名|人分|people|persons|person|participants|participant|attendees|attendee|employees|employee|staff members|users|user|members|member');
register('case', 1, '件|cases|case|requests|request|records|record|orders|order|incidents|incident|applications|application|inquiries|tickets');
register('company', 1, '社|companies|company|firms|firm');
register('machine', 1, '台|devices|device|vehicles|vehicle|machines|machine');
register('piece', 1, '個|pieces|piece|pcs|pc');
register('unit', 1, 'units|unit|items|item');
register('store', 1, '店舗|店|stores|store|shops|shop');
register('site', 1, '拠点|か所|カ所|箇所|ヶ所|sites|site|locations|location');
register('country', 1, 'カ国|か国|ヶ国|箇国|countries|country');
for (const words of ['株|shares|share', '回|times', '冊|books|book', '枚|sheets|sheet', '本', '部|copies|copy', 'ページ|pages|page', '袋|bags|bag', '組|sets|set', '箱|boxes|box', '席|seats|seat', '室|rooms|room', '校|schools|school', '世帯|households|household', '票|votes|vote', '点', '口', '通|messages|emails']) {
  register(words.split('|')[0], 1, words);
}

export const foldWidths = text => String(text ?? '').replace(/[！-～]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)).replace(/\u3000/g, ' ').replace(/[−‐‑–—]/g, '-').replace(/￥/g, '¥');
const key = s => String(s || '').replace(/\s+/g, '').toLowerCase();
const escape = s => s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
const order = list => list.sort((a, b) => b.length - a.length).map(escape).join('|');
const jpScale = order(Object.keys(JP_SCALE));
const enScale = '(?:trillion|billion|million|thousand)s?\\b|(?:tn|bn|mn)\\b';
const currency = 'US\\$|[¥$€£]|JPY|USD|EUR|GBP|CNY|RMB';
// Keep internal spaces in unit phrases optional. A Latin suffix must end at a word boundary.
const unitWords = [...phrases.sort((a, b) => b.length - a.length).map(s => s.replace(/ /g, '\\s+')), order([...units.keys()].filter(s => /[a-z]/.test(s)))].join('|');
const unitRx = '(?:(?:' + unitWords + ')(?![a-z0-9_])|' + order([...units.keys()].filter(s => !/[a-z]/.test(s))) + ')';
const digits = '(?:\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?|\\.\\d+)';
const numberRx = new RegExp('(?<![a-z0-9_.])(?<sign>[+△▲-]\\s*)?(?:(?<currency>' + currency + ')\\s*)?(?<sign2>[+△▲-]\\s*)?(?<number>' + digits + ')(?!\\d|[.,]\\d)', 'gi');
const tailRx = new RegExp('(?:\\s*(?<scale>' + jpScale + '|' + enScale + '))?(?:\\s*(?<suffix>' + unitRx + '))?', 'iy');
const partRx = new RegExp('\\s*(' + digits + ')\\s*(' + jpScale + ')', 'y');
const suffixRx = new RegExp('\\s*(' + unitRx + ')', 'iy');
const finalYen = new RegExp('\\s*(' + digits + ')\\s*円', 'y');
const asNumber = word => Number(word.replaceAll(',', ''));
const decimalsOf = word => word.split('.')[1]?.length || 0;
const at = (re, text, pos) => { re.lastIndex = pos; return re.exec(text); };
export const isCurrency = family => /^(?:JPY|USD|EUR|GBP|CNY)$/.test(family);
export const isPhysical = family => /^(?:mass|length|area|volume|energy|power|duration)$/.test(family);
export const isRateUnit = family => family === 'percent' || family === 'point';
export function sameFamily(a, b) {
  return a === b || (a === 'unit' && /^(?:piece|machine|点)$/.test(b)) || (b === 'unit' && /^(?:piece|machine|点)$/.test(a));
}

export function unitInfo(unit, prefix = '', scaleWord = '') {
  const name = key(scaleWord), multiplier = JP_SCALE[name] || EN_SCALE[name.replace(/s$/, '')] || 1;
  const a = units.get(key(prefix)), b = units.get(key(unit));
  if (a && b && a.family !== b.family) return null;
  const { family = '', factor = 1 } = b || a || {};
  const display = unit || (scaleWord && prefix ? family : prefix) || '';
  return { family, scale: factor * multiplier, multiplier, scaled: multiplier !== 1, symbol: (scaleWord || '') + (display && scaleWord && /^[a-z]/i.test(display) ? ' ' : '') + display };
}

export function describeUnit(label) {
  const text = foldWidths(label).trim().replace(/^(?:単位\s*:?|units?\s*:)\s*/i, '');
  const direct = units.get(key(text));
  if (direct) return { ...unitInfo(text), symbol: text };
  const m = at(tailRx, text, 0);
  if (m?.[0] && m[0] === text) return unitInfo(m.groups.suffix, '', m.groups.scale);
  const enclosed = [...text.matchAll(/[(\[]\s*([^()[\]]+)\s*[)\]]/g)];
  for (const part of enclosed.reverse()) {
    const unit = describeUnit(part[1]);
    if (unit) return unit;
  }
  return null;
}

// A cell's accounting parentheses are a sign. In prose, e.g. "cost (100 yen)",
// parentheses only delimit a phrase. Ignore identifiers, dates and number ranges.
export function measurements(input, { bare = false, cell = false } = {}) {
  const text = foldWidths(input), out = [];
  numberRx.lastIndex = 0;
  let m;
  while ((m = numberRx.exec(text))) {
    const { sign, currency: prefix, sign2, number } = m.groups;
    if (sign && sign2) continue;
    const tail = at(tailRx, text, numberRx.lastIndex);
    let end = numberRx.lastIndex, { scale: scaleWord, suffix } = tail.groups;
    if (prefix && /^m$/i.test(suffix) && !scaleWord) { suffix = ''; tail[0] = ''; }
    end += tail[0].length;
    let info = unitInfo(suffix, prefix, scaleWord);
    if (!info) continue;
    let value = asNumber(number) * info.scale, decimals = decimalsOf(number), quantum = info.scale * 10 ** -decimals;
    let compound = false;
    if (scaleWord && JP_SCALE[scaleWord] && !suffix) {
      let last = JP_SCALE[scaleWord], part;
      while ((part = at(partRx, text, end)) && last > JP_SCALE[part[2]]) {
        last = JP_SCALE[part[2]];
        value += asNumber(part[1]) * last;
        quantum = last * 10 ** -decimalsOf(part[1]);
        end += part[0].length;
        compound = true;
      }
      const rest = at(finalYen, text, end), word = rest ? null : at(suffixRx, text, end);
      if (rest) { value += asNumber(rest[1]); quantum = 1; suffix = '円'; end += rest[0].length; compound = true; }
      else if (word) { suffix = word[1]; end += word[0].length; }
      info = unitInfo(suffix, prefix, compound ? '' : scaleWord);
      if (!info) continue;
      if (compound) { info.scaled = true; value *= info.scale; quantum *= info.scale; }
    }
    if (prefix && !suffix && !scaleWord && /^[KMB]\b/i.test(text.slice(end))) {
      const word = text[end++], multiplier = { k: 1e3, m: 1e6, b: 1e9 }[word.toLowerCase()];
      value *= multiplier; quantum *= multiplier;
      info = { ...info, scale: multiplier, scaled: true, multiplier, symbol: word + ' ' + prefix };
    }
    if (!Number.isFinite(value)) continue;
    const start = m.index, before = text.slice(Math.max(0, start - 20), start), after = text.slice(end, end + 20);
    const explicit = Boolean(info.family || info.scaled);
    if (!cell && (
      (!explicit && (!bare || /(?:[第./:]|\d-)\s*$/.test(before) || /^(?:[a-z_\d]|[.,:/-]\d|年|年度|月|日|時|章|条|項|号|期|つ)/i.test(after))) ||
      /第\s*$/.test(before) && !isCurrency(info.family) ||
      (suffix === '日' && /(?:月|年|[/.])\s*$/.test(before)) ||
      (suffix === '分' && /時\s*$/.test(before)) ||
      (suffix === '人' && /^月|^日|^民元/.test(after)) ||
      (suffix === 'ポイント' && /^還元/.test(after) && !before.includes('%'))
    )) continue;
    const negative = /[-△▲]/.test(sign || sign2 || '') || cell && /^\s*\(\s*$/.test(before) && /^\s*\)\s*$/.test(after);
    const raw = input.slice(start, end);
    const item = { ...info, index: start, end, raw, value: negative ? -value : value, decimals, quantum, explicit, compound };
    const prev = out.at(-1);
    if (prev?.family === 'duration' && info.family === 'duration' && prev.scale > info.scale && !text.slice(prev.end, start).trim() && !sign && !sign2) {
      prev.value += (prev.value < 0 ? -1 : 1) * item.value;
      Object.assign(prev, { end, raw: input.slice(prev.index, end), scale: 1, symbol: '秒', compound: true, quantum });
    } else out.push(item);
    numberRx.lastIndex = end;
  }
  return out;
}

// Exact integer counts stay exact. At a change of scale, a rounded display
// can differ by at most half the coarser step, never by one full last digit.
export function equalMeasures(a, b, { rounding = true } = {}) {
  if (!sameFamily(a.family, b.family) || Math.sign(a.value) * Math.sign(b.value) < 0) return false;
  const epsilon = Math.max(1, Math.abs(a.value), Math.abs(b.value)) * Number.EPSILON * 16;
  let slack = 0;
  if (rounding && (a.scaled || b.scaled || a.decimals || b.decimals) && a.quantum !== b.quantum) {
    slack = Math.max(a.quantum, b.quantum) * 0.5;
  }
  return Math.abs(a.value - b.value) <= slack + epsilon;
}

export const approximate = text => /(?:大?約(?=\s*[¥$€£△▲+\-\d])|およそ|概算|目安|程度|前後|ざっと|だいたい|概ね|ほぼ|四捨五入|切り?捨て|切り?上げ|[≈≒]|\b(?:approximately|approx\.?|roughly|about|around|nearly|estimated|rounded|circa)\b)/i.test(foldWidths(text));
export const adjusted = text => /値[引割]|割引|割増|割戻|税込|税別|税抜|税引|送料|手数料|調整[後済額分]|控除|クーポン|一部|(?:を|は)除く|\b(?:discount(?:ed|s)?|tax(?:es)?|vat|rebate|freight|shipping|surcharge|adjusted|excluding|excluded|deducted|net of)\b/i.test(text);
export function formatValue(value, decimals = 6) {
  return Number(value.toFixed(Math.min(12, Math.max(0, decimals)))).toLocaleString('en-US', { maximumFractionDigits: 12, useGrouping: true });
}
export function inUnit(value, item) {
  const shown = value / (item.scale || 1);
  const symbol = item.symbol || '';
  const number = formatValue(shown, Math.max(6, item.decimals || 0));
  return /^(?:US)?[$¥€£]$/.test(symbol) ? symbol + number : number + (/^[a-z]/i.test(symbol) ? ' ' : '') + symbol;
}
