// PDF・Word・Excel・CSV・PowerPoint・テキストを、同じ形（NormalizedDocument）へ読み込む。
// DOM に依存しない。ブラウザーの ES Module と Node（単体テスト）の両方で動く。外部へは何も送らない。
import {
  reconstructTextContentDetailed,
  extractTablesFromTextContent,
} from './pdf-text-reconstruct.mjs';

export const SUPPORTED_EXTENSIONS = Object.freeze(['.pdf', '.docx', '.xlsx', '.xlsm', '.csv', '.tsv', '.pptx', '.txt', '.md']);
export const LANGUAGE_LABELS = Object.freeze({ ja: '日本語', en: '英語', mixed: '日英混在', unknown: '不明' });
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_CELLS = 400000;
const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node) && typeof window === 'undefined';

// ---- 共通 -----------------------------------------------------------------
export function extensionOf(fileName) {
  return (String(fileName || '').toLowerCase().match(/\.[a-z0-9]+$/) || [''])[0];
}
async function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input?.arrayBuffer === 'function') return new Uint8Array(await input.arrayBuffer());
  throw new Error('ファイルの中身を読み取れませんでした。');
}
export async function sha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}
const clean = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/[​﻿­]/g, '');
// Windows の印刷などで作った PDF は、「月」「日」「長」などが見た目の同じ部首用の文字（⽉ ⽇ ⻑）で入っていることがある。
// 丸数字や全角記号には意味があるので触らず、この範囲の漢字だけをふつうの漢字へ直す。
// CJK部首補助は、Unicode の互換分解（NFKC）が「母・龟」にしか無い。字体が1つに決まる漢字は、ここで対応を持つ。
const RADICAL_VARIANTS = new Map([...'⺜日⺝月⺠民⻄西⻆角⻑長⻘青⻝食⻣骨⻤鬼⻨麦⻩黄⻫斉⻭歯⻯竜⻲亀'.matchAll(/(.)(.)/gu)].map(m => [m[1], m[2]]));
export const normalizeCjkVariants = text => String(text ?? '').replace(/[\u2E80-\u2FDF\uF900-\uFAFF]/g, ch => RADICAL_VARIANTS.get(ch) || ch.normalize('NFKC'));
const oneLine = value => clean(value).replace(/\s+/g, ' ').trim();

export function detectLanguage(text) {
  const value = String(text || '');
  const kana = (value.match(/[ぁ-ゟァ-ヺヽ-ヿㇰ-ㇿ]/g) || []).length;
  const han = (value.match(/[㐀-䶿一-鿿]/g) || []).length;
  const latin = (value.match(/[A-Za-z]/g) || []).length;
  const ja = kana + han;
  if (!ja && latin < 8) return 'unknown';
  if (!ja) return 'en';
  // 日本語は1文字の情報量が多いので重みを付けて比べる。社名や製品名の混入では「混在」にしない。
  const share = ja * 2.5 / (ja * 2.5 + latin);
  if (share > 0.3 && share < 0.7 && latin >= 200 && ja >= 80) return 'mixed';
  return share >= 0.5 ? 'ja' : 'en';
}

/** 1つの数値だけを表す文字列を読む。前後の単位・符号・通貨は読み分け、それ以外の語があれば null。 */
export function parseNumericText(text) {
  const s = String(text ?? '').normalize('NFKC').replace(/[−–—‐‑]/g, '-').trim();
  const m = s.match(/^([△▲+\-])?\s*(\()?\s*([△▲+\-])?\s*(?:[¥$€£]|US\$|JPY|USD|EUR)?\s*([△▲+\-])?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+)\s*(\))?\s*(%|bps|pt|ポイント|兆円|億円|百万円|千円|万円|円|兆|億|百万|万|千|件|人|名|社|台|個|株|回|日|本|枚|箱|時間|か月|ヶ月|カ月|年|(?:thousand|million|billion|trillion)(?:\s+(?:yen|units|shares|dollars))?|yen|units|shares|people|K|M|B)?\s*(\))?$/i);
  if (!m) return null;
  if (m[2] ? !(m[6] || m[8]) : (m[6] || m[8])) return null;
  const negative = [m[1], m[3], m[4]].some(x => x && x !== '+') || Boolean(m[2]);
  const digits = m[5].replace(/,/g, '');
  const magnitude = Number(digits);
  if (!Number.isFinite(magnitude)) return null;
  return { value: negative ? -magnitude : magnitude, decimals: (digits.split('.')[1] || '').length, suffix: m[7] || '', percent: m[7] === '%', digits: digits.length };
}
export function columnName(index) {
  let n = index, out = '';
  while (n > 0) { const r = (n - 1) % 26; out = String.fromCharCode(65 + r) + out; n = (n - 1 - r) / 26; }
  return out;
}
function makeCell(row, col, text, extra = {}) {
  const value = extra.numericValue !== undefined ? extra.numericValue : (parseNumericText(text)?.value ?? null);
  return { row, col, rowSpan: 1, colSpan: 1, text: clean(text).trim(), address: '', formula: '', ...extra, numericValue: value };
}
export function tableToText(table) {
  return (table?.rows || []).map(row => row.map(cell => oneLine(cell.text)).join(' | ')).filter(line => line.replace(/[|\s]/g, '')).join('\n');
}

// ---- ZIP / XML --------------------------------------------------------------
async function inflateRaw(data) {
  if (typeof DecompressionStream === 'function') {
    try {
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch (error) { if (!isNode) throw error; }
  }
  if (!isNode) throw new Error('このブラウザーでは圧縮ファイルを展開できません。Edge を更新してください。');
  const zlib = await import('node:zlib');
  return new Uint8Array(zlib.inflateRawSync(data));
}
export async function openZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  for (const limit = Math.max(0, end - 65535); end >= limit && view.getUint32(end, true) !== 0x06054b50; end--);
  if (end < 0 || view.getUint32(end, true) !== 0x06054b50) throw new Error('ファイルが壊れているため開けません。');
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const entries = new Map();
  const decoder = new TextDecoder('utf-8');
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw new Error('ファイルが壊れているため開けません。');
    const nameLength = view.getUint16(at + 28, true);
    const name = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength)).replace(/\\/g, '/').replace(/^\//, '');
    entries.set(name.toLowerCase(), {
      name, flags: view.getUint16(at + 8, true), method: view.getUint16(at + 10, true),
      packed: view.getUint32(at + 20, true), size: view.getUint32(at + 24, true), offset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  const read = async name => {
    const entry = entries.get(String(name).toLowerCase().replace(/^\//, ''));
    if (!entry) return null;
    if (entry.flags & 1) throw new Error('パスワード付きのファイルは読み込めません。パスワードを外して保存し直してください。');
    if (entry.size > MAX_ENTRY_BYTES) throw new Error('ファイルの中身が大きすぎるため読み込めません。');
    const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
    const data = bytes.subarray(start, start + entry.packed);
    if (entry.method === 0) return data;
    if (entry.method !== 8) throw new Error('対応していない圧縮形式のファイルです。');
    return inflateRaw(data);
  };
  return {
    names: [...entries.values()].map(entry => entry.name),
    has: name => entries.has(String(name).toLowerCase()),
    read,
    async xml(name) {
      const data = await read(name);
      if (!data) return null;
      const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
      return parseXml(new TextDecoder(encoding).decode(data));
    },
  };
}

const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decodeXml = value => (value.includes('&') ? value.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, body) => {
  if (body[0] !== '#') return ENTITIES[body] ?? all;
  const code = /^#x/i.test(body) ? parseInt(body.slice(2), 16) : Number(body.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}) : value);

/** 必要な分だけの XML 読み取り。要素は { name（接頭辞なし）, attrs, children }、文字は string。DTD は扱わない。 */
export function parseXml(source) {
  const text = String(source || '');
  const root = { name: '#document', attrs: {}, children: [] };
  const stack = [root];
  let at = 0;
  while (at < text.length) {
    const open = text.indexOf('<', at);
    if (open < 0) break;
    const parent = stack[stack.length - 1];
    if (open > at) parent.children.push(decodeXml(text.slice(at, open)));
    if (text.startsWith('<!--', open)) { const end = text.indexOf('-->', open + 4); at = end < 0 ? text.length : end + 3; continue; }
    if (text.startsWith('<![CDATA[', open)) {
      const end = text.indexOf(']]>', open + 9);
      parent.children.push(text.slice(open + 9, end < 0 ? text.length : end)); at = end < 0 ? text.length : end + 3; continue;
    }
    if (text[open + 1] === '?' || text[open + 1] === '!') { const end = text.indexOf('>', open); at = end < 0 ? text.length : end + 1; continue; }
    let close = open + 1;
    for (let quote = ''; close < text.length; close++) {
      const ch = text[close];
      if (quote) { if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') break;
    }
    const tag = text.slice(open + 1, close);
    at = close + 1;
    if (tag[0] === '/') {
      const name = tag.slice(1).trim().replace(/^.*:/, '');
      for (let i = stack.length - 1; i > 0; i--) if (stack[i].name === name) { stack.length = i; break; }
      continue;
    }
    const selfClosing = tag.endsWith('/');
    const body = selfClosing ? tag.slice(0, -1) : tag;
    const space = body.search(/\s/);
    const node = { name: (space < 0 ? body : body.slice(0, space)).replace(/^.*:/, ''), attrs: {}, children: [] };
    if (space >= 0) {
      for (const m of body.slice(space).matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const key = m[1], value = decodeXml(m[2] ?? m[3] ?? '');
        node.attrs[key] = value;
        const local = key.replace(/^.*:/, '');
        if (!(local in node.attrs)) node.attrs[local] = value;
      }
    }
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  return root;
}
const elements = node => (node?.children || []).filter(item => typeof item === 'object');
const child = (node, name) => elements(node).find(item => item.name === name) || null;
const childrenOf = (node, name) => elements(node).filter(item => item.name === name);
const path = (node, ...names) => names.reduce((current, name) => current && child(current, name), node);
function* descendants(node, name) {
  for (const item of elements(node)) { if (item.name === name) yield item; yield* descendants(item, name); }
}
const textOf = node => (node?.children || []).map(item => (typeof item === 'string' ? item : textOf(item))).join('');
const isOn = node => Boolean(node) && !/^(?:0|false|off|none)$/i.test(node.attrs.val ?? '1');
const isTrue = value => /^(?:1|true|on)$/i.test(String(value ?? ''));

async function relationships(zip, part) {
  const slash = part.lastIndexOf('/');
  const directory = part.slice(0, slash + 1);
  const xml = await zip.xml(`${directory}_rels/${part.slice(slash + 1)}.rels`);
  const map = new Map();
  for (const rel of childrenOf(child(xml, 'Relationships'), 'Relationship')) {
    if (rel.attrs.TargetMode === 'External') continue;
    const target = rel.attrs.Target || '';
    const parts = (target.startsWith('/') ? target.slice(1) : directory + target).split('/');
    const resolved = [];
    for (const piece of parts) { if (piece === '..') resolved.pop(); else if (piece && piece !== '.') resolved.push(piece); }
    map.set(rel.attrs.Id, { type: (rel.attrs.Type || '').replace(/^.*\//, ''), target: resolved.join('/') });
  }
  return map;
}

// ---- 区切り（ページの無い形式を、読みやすい長さのまとまりにする） ----------------------
const HEADING_PATTERNS = [
  [/^第\s*[0-9０-９一二三四五六七八九十百]+\s*[編部章]/, 1], [/^第\s*[0-9０-９一二三四五六七八九十百]+\s*[節款]/, 2], [/^第\s*[0-9０-９一二三四五六七八九十百]+\s*条/, 3],
  [/^(?:Chapter|Part|Article|Section)\s+[0-9IVX]+\b/i, 2], [/^[■◆●▼【]/, 2],
];
export function headingLevelOf(line) {
  const text = oneLine(line);
  if (!text || text.length > 60 || /[。．.、,;；]$/.test(text)) return 0;
  for (const [pattern, level] of HEADING_PATTERNS) if (pattern.test(text)) return level;
  const numbered = text.match(/^(\d{1,2}(?:[.．]\d{1,2}){0,3})[.．、]?\s+(?=\D)\S/);
  return numbered && text.length <= 48 ? Math.min(4, numbered[1].split(/[.．]/).length) : 0;
}
export function blocksToText(blocks) {
  return blocks.map(block => (block.table ? tableToText(block.table) : block.text)).filter(Boolean).join('\n');
}
function splitIntoUnits(blocks, { label = 'セクション ', softMin = 700, hardMax = 3000 } = {}) {
  const groups = [];
  let current = [], size = 0;
  const flush = () => { if (current.length) groups.push(current); current = []; size = 0; };
  for (const block of blocks) {
    const length = (block.text || '').length;
    const heading = block.type === 'heading' && block.headingLevel <= 2;
    if (current.length && ((block.pageBreakBefore && size >= 300) || (heading && size >= (block.headingLevel === 1 ? 300 : softMin)) || size + length > hardMax)) {
      // 見出しだけを前のまとまりの末尾に残さない。
      const tail = [];
      while (current.length > 1 && current[current.length - 1].type === 'heading') tail.unshift(current.pop());
      flush(); current = tail; size = tail.reduce((n, item) => n + item.text.length, 0);
    }
    current.push(block); size += length;
  }
  flush();
  return groups.map((group, index) => ({ unitNumber: index + 1, unitLabel: `${label}${index + 1}`, blocks: group }));
}
function finishUnit(unit) {
  let paragraph = 0, table = 0;
  const blocks = unit.blocks.map(block => {
    const out = {
      blockId: block.table ? `u${unit.unitNumber}-t${++table}` : `u${unit.unitNumber}-b${++paragraph}`,
      type: block.type || 'paragraph', headingLevel: block.headingLevel || 0, text: clean(block.text ?? '').trim(), table: block.table || null, bbox: block.bbox || null,
    };
    if (block.running) { out.running = true; if (block.runningKey) out.runningKey = block.runningKey; }
    if (out.table) out.text = tableToText(out.table);
    return out;
  }).filter(block => block.text);
  return {
    unitNumber: unit.unitNumber, unitLabel: unit.unitLabel, sheetName: unit.sheetName || '',
    ...(unit.checkText == null ? {} : { checkText: unit.checkText, wrappedHyphens: unit.wrappedHyphens }),
    plainText: clean(unit.plainText ?? blocksToText(blocks)).trim(), blocks,
    isImageOnly: Boolean(unit.isImageOnly), hidden: Boolean(unit.hidden), extractionWarnings: unit.extractionWarnings || [],
  };
}
async function finishDocument({ bytes, fileName, format, unitKind, units, uncheckedReasons = [], pdfContext = null }) {
  const finished = units.map(finishUnit);
  const sha256 = await sha256Hex(bytes);
  const text = finished.map(unit => unit.checkText || unit.plainText).join('\n');
  const language = detectLanguage(text.length > 60000 ? text.slice(0, 60000) : text);
  for (const unit of finished) {
    if (unit.isImageOnly) uncheckedReasons.push({ unitNumber: unit.unitNumber, label: unit.unitLabel, reason: '画像だけのため、文字を読み取れませんでした。' });
    for (const warning of unit.extractionWarnings) uncheckedReasons.push({ unitNumber: unit.unitNumber, label: unit.unitLabel, reason: warning });
  }
  return {
    id: `doc-${sha256.slice(0, 12)}-${Math.random().toString(36).slice(2, 8)}`, fileName, format, rawBytes: bytes, sha256,
    language, languageLabel: LANGUAGE_LABELS[language], unitCount: finished.length, unitKind,
    totalChars: finished.reduce((sum, unit) => sum + unit.plainText.length, 0),
    tableCount: finished.reduce((sum, unit) => sum + unit.blocks.filter(block => block.table).length, 0),
    units: finished, uncheckedReasons, pdfContext,
  };
}

// ---- PDF --------------------------------------------------------------------
let pdfjsPromise = null;
export function loadPdfjs() {
  return pdfjsPromise ||= (async () => {
    for (const type of [Map, WeakMap]) {
      if (typeof type.prototype.getOrInsertComputed === 'function') continue;
      Object.defineProperty(type.prototype, 'getOrInsertComputed', { configurable: true, writable: true, value(key, make) { if (!this.has(key)) this.set(key, make(key)); return this.get(key); } });
    }
    if (isNode) {
      globalThis.DOMMatrix ??= class DOMMatrix {};
      if (!Uint8Array.prototype.toHex) Object.defineProperty(Uint8Array.prototype, 'toHex', { configurable: true, value() { return Array.from(this, b => b.toString(16).padStart(2, '0')).join(''); } });
    }
    const lib = await import('../pdfjs/build/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL(isNode ? '../pdfjs/build/pdf.worker.min.mjs' : '../pdfjs/build/pdf.worker.compat.mjs', import.meta.url).href;
    return lib;
  })();
}
const joinLines = lines => lines.reduce((text, line) => {
  if (!text) return line;
  // 日本語どうしの折り返しは詰める。英文は空白でつなぎ、行末のハイフンは残す。
  if (/[぀-ヿ㐀-鿿、。，．（）「」・％]$/.test(text) && /^[぀-ヿ㐀-鿿、。，．（）「」・0-9０-９]/.test(line)) return text + line;
  return /-$/.test(text) ? text + line : `${text} ${line}`;
}, '');
const unionBox = boxes => (boxes.length ? {
  x: Math.min(...boxes.map(b => b.minX)), y: Math.min(...boxes.map(b => b.minY)),
  width: Math.max(...boxes.map(b => b.maxX)) - Math.min(...boxes.map(b => b.minX)), height: Math.max(...boxes.map(b => b.maxY)) - Math.min(...boxes.map(b => b.minY)),
} : null);
function paragraphsFromLines(lines, bodyHeight, footnoteZone) {
  const out = [];
  const rightEdge = Math.max(0, ...lines.map(line => line.bbox?.maxX || 0));
  let current = null;
  const flush = () => {
    if (!current) return;
    const text = joinLines(current.map(line => line.text.trim()));
    const height = Math.max(...current.map(line => line.bbox?.height || 0));
    let level = headingLevelOf(text);
    if (!level && height >= bodyHeight * 1.18 && text.length <= 80 && !/[。.]$/.test(text)) level = height >= bodyHeight * 1.5 ? 1 : 2;
    const note = /^\s*(?:[*＊※†‡]|注\s*[\d０-９(（:：]|[(（]注|Notes?\b|\*\d)/i.test(text) && (height <= bodyHeight * 0.95 || footnoteZone);
    out.push({
      type: note ? 'footnote' : level ? 'heading' : /^\s*(?:[-–•●○・◦▪■◆]|[(（]?\d{1,2}[)）.])\s*\S/.test(text) ? 'list' : 'paragraph',
      headingLevel: note ? 0 : level, text, bbox: unionBox(current.map(line => line.bbox).filter(Boolean)),
    });
    current = null;
  };
  for (const line of lines) {
    const text = line.text.trim();
    if (!text) continue;
    if (current) {
      const prev = current[current.length - 1], a = prev.bbox, b = line.bbox;
      const gap = a && b ? a.minY - b.maxY : 0;
      const sizeChange = a && b && Math.abs(a.height - b.height) > Math.max(1.2, bodyHeight * 0.16);
      const short = a && b && a.maxX < rightEdge - bodyHeight * 4;
      const startsItem = /^(?:[-–•●○・◦▪■◆]|[(（]\d{1,2}[)）]|\d{1,2}[.)．]\s|第\s*\S{1,4}\s*[章節条]|[*＊※]|注\s*[\d０-９(（:：])/.test(text);
      if (gap > bodyHeight * 0.95 || gap < -bodyHeight * 3 || sizeChange || startsItem || headingLevelOf(prev.text)
        || (short && (/[。.!?！？:：]\s*$/.test(prev.text) || a.maxX < a.minX + bodyHeight * 18))) flush();
    }
    if (current) current.push(line); else current = [line];
  }
  flush();
  return out;
}
function runningKeysOf(text, number) {
  const s = String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  // 連番候補は数字を1か所だけ置き換え、分母や他の数値、ページ番号との差をキーに残す。
  const sequence = match => JSON.stringify([s.slice(0, match.index), Number(match[0]) - number, s.slice(match.index + match[0].length)]);
  if (isPageNumberOnly(s)) return [sequence(s.match(/\d+/))];
  const first = s.match(/\d+/);
  const last = s.match(/\b\d{1,4}(?=\s*(?:\/|of)\s*\d+$|$)/);
  const keys = [JSON.stringify([s])];
  if (first && /^(?:p(?:age)?\.?\s*)?\d{1,4}\b/.test(s)) keys.push(sequence(first));
  if (last && last.index !== 0 && !/\d\s*(?:\/|of)\s*$/.test(s.slice(0, last.index))) keys.push(sequence(last));
  return keys;
}
/** 「3」「1 / 3」「- 3 -」「Page 1 of 3」「3ページ」。文言を1つも含まないものだけ。 */
export const isPageNumberOnly = text => { const s = String(text || '').normalize('NFKC').trim(); return /\d/.test(s) && /^(?:[-–—|/.()\s\d]|pages?|p\.?(?=\s*\d)|of|ページ|頁|全)+$/i.test(s) && (s.match(/\d+/g) || []).every(n => n.length <= 4) && s.match(/\d+/g).length <= 2; };
/** 3ページ以上で反復する欄外の行だけを running にする。反復しない行は、元のブロックのまま（折り返しを切らない）。 */
export function markRunningLines(pages) {
  const marginal = block => /^marginal-(?:header|footer)$/.test(block.role), counts = new Map(), bump = key => counts.set(key, (counts.get(key) || 0) + 1);
  const candidates = new Map();
  for (const { layout, number } of pages) {
    const found = new Set();
    for (const block of layout.blocks.filter(marginal)) for (const line of block.lines) {
      const keys = runningKeysOf(line.text, number);
      candidates.set(line, keys);
      for (const key of keys) found.add(block.role + '|' + key);
    }
    found.forEach(bump);
  }
  for (const { layout, content } of pages) {
    let tabled = null, changed = false;
    const inTable = line => line.sourceItemIds.filter(id => content.items[id]?.str?.trim()).every(id => (tabled ||= new Set(extractTablesFromTextContent(content).flatMap(table => [...table.itemIndexes]))).has(id));
    layout.blocks = layout.blocks.flatMap(block => {
      if (!marginal(block)) return [block];
      const runningKeyOf = line => candidates.get(line).find(key => counts.get(block.role + '|' + key) >= 3);
      const isFolio = line => isPageNumberOnly(line.text) && !!runningKeyOf(line);
      const isRunning = line => {
        if (isFolio(line)) return true;
        if (!runningKeyOf(line)) return false;
        // 同じ高さに2つ以上並んで表に組まれている行は、続き表の見出しや明細。欄外の文言として外さない。
        const row = block.lines.filter(other => Math.abs(other.bbox.y - line.bbox.y) <= (line.bbox.height || 8) / 2);
        return row.some(isFolio) || !(row.length + line.sourceItemIds.length > 2 && row.every(inTable));
      };
      const flags = block.lines.map(isRunning);
      if (!flags.some(Boolean)) return [block];
      changed = true;
      const runs = [];
      block.lines.forEach((line, i) => { const last = runs.at(-1); if (last && !flags[i] && !last.running) last.lines.push(line); else runs.push({ running: flags[i], lines: [line] }); });
      return runs.map(({ running, lines }) => ({ ...block, role: running ? block.role.replace('marginal-', 'running-') : block.role, lines, text: lines.map(line => line.text).join('\n'), sourceItemIds: lines.flatMap(line => line.sourceItemIds), runningKey: running && !isPageNumberOnly(lines[0].text) ? runningKeyOf(lines[0]) : '' }));
    });
    layout.promptText = changed ? layout.blocks.filter(block => !block.role?.startsWith('running-')).map(block => block.text).filter(Boolean).join('\n\n').trim() : layout.text;
  }
}
/** 反復する欄外の文言を、確認する範囲の中で最初に出る1か所にだけ戻した写し。2回目以降とページ番号は running のまま。 */
export function withRunningOnce(document, numbers = null) {
  if (!document.units.some(unit => unit.blocks.some(block => block.runningKey))) return document;
  const seen = new Set();
  return { ...document, units: document.units.map(unit => {
    if (numbers && !numbers.has(unit.unitNumber)) return unit;
    const fresh = unit.blocks.filter(block => block.running && block.runningKey && !seen.has(block.runningKey) && seen.add(block.runningKey));
    if (!fresh.length) return unit;
    // 末尾に足すので、wrappedHyphens の位置は変わらない。
    return { ...unit, checkText: [unit.checkText ?? unit.plainText, ...fresh.map(block => block.text)].filter(Boolean).join('\n\n'), blocks: unit.blocks.map(block => (fresh.includes(block) ? { ...block, running: false } : block)) };
  }) };
}
// 行中の実例だけを辞書にする。どちらとも決められない場合は印刷されたハイフンを保つ。
export function preparePdfCheckText(layouts) {
  const wrap = /\b([A-Za-z]*[a-z])-[ \t]*\n\s*([a-z][A-Za-z]*)\b/g;
  const words = new Set();
  for (const layout of layouts) {
    layout.checkText = clean(layout.promptText ?? layout.text).trim();
    for (const word of layout.checkText.replace(wrap, ' ').match(/[A-Za-z]+(?:-[A-Za-z]+)*/g) || []) words.add(word.toLowerCase());
  }
  for (const layout of layouts) {
    let removed = 0;
    layout.wrappedHyphens = [];
    layout.checkText = layout.checkText.replace(wrap, (raw, left, right, offset) => {
      const joined = left + right, dashed = left + '-' + right;
      const form = words.has(joined.toLowerCase()) && !words.has(dashed.toLowerCase()) ? joined : dashed;
      const start = offset - removed;
      layout.wrappedHyphens.push({ start, end: start + form.length, joined, dashed });
      removed += raw.length - form.length;
      return form;
    });
  }
}

function pdfUnit({ number, layout, content, warning }) {
  const runningIds = new Set(layout.blocks.filter(block => block.role?.startsWith('running-')).flatMap(block => block.lines.flatMap(line => line.sourceItemIds)));
  const body = runningIds.size ? { ...content, items: content.items.map((item, i) => runningIds.has(i) ? { ...item, str: '' } : item) } : content;
  const tables = extractTablesFromTextContent(body).map(item => ({ ...item, table: { title: item.title, rows: item.rows.map(row => row.map(cell => makeCell(cell.row, cell.col, cell.text, { colSpan: cell.colSpan }))) } }));
  const inTable = new Map();
  tables.forEach((table, index) => table.itemIndexes.forEach(item => inTable.set(item, index)));
  const heights = layout.blocks.flatMap(block => block.lines).map(line => line.bbox?.height || 0).filter(Boolean).sort((a, b) => a - b);
  const bodyHeight = heights[Math.floor(heights.length / 2)] || 10;
  const emitted = new Set(), blocks = [];
  const emit = owner => { if (!emitted.has(owner)) { emitted.add(owner); blocks.push({ type: 'table', table: tables[owner].table, bbox: tables[owner].bbox }); } };
  for (const block of layout.blocks) {
    const marginal = /-(header|footer)$/.exec(block.role)?.[1];
    let pending = [];
    const flush = () => {
      for (const item of paragraphsFromLines(pending, bodyHeight, marginal === 'footer')) blocks.push({
        ...item, ...(marginal && item.type !== 'footnote' ? { type: marginal, headingLevel: 0 } : {}),
        running: block.role?.startsWith('running-'), runningKey: block.runningKey || '',
      });
      pending = [];
    };
    for (const line of block.lines) {
      // 行の部品がすべて表に入っていれば、表そのものを最初の位置に1回だけ置く。
      const owners = line.sourceItemIds.map(id => inTable.get(id)).filter(owner => owner !== undefined);
      if (owners.length && owners.length === line.sourceItemIds.length) { flush(); owners.forEach(emit); } else pending.push(line);
    }
    flush();
  }
  tables.forEach((_, index) => emit(index));
  const plain = layout.text || '';
  return {
    unitNumber: number, unitLabel: `${number}ページ`, blocks, plainText: plain, checkText: layout.checkText, wrappedHyphens: layout.wrappedHyphens,
    isImageOnly: !warning && !tables.length && plain.replace(/[\s\d\-–—./|]/g, '').length < 2,
    extractionWarnings: warning ? [warning] : (layout.warnings || []).some(item => /^degraded/.test(item)) ? ['文字が多すぎるため、このページの一部を読み取れませんでした。'] : [],
  };
}
async function loadPdf(bytes, fileName) {
  const lib = await loadPdfjs();
  const local = url => (isNode ? decodeURIComponent(url.pathname).replace(/^\/(?=[A-Za-z]:)/, '') : url.href);
  let pdf;
  try {
    pdf = await lib.getDocument({
      data: bytes.slice(), cMapUrl: local(new URL('../pdfjs/cmaps/', import.meta.url)), cMapPacked: true,
      wasmUrl: local(new URL('../pdfjs/wasm/', import.meta.url)), disableFontFace: false, useSystemFonts: true, verbosity: 0,
    }).promise;
  } catch (error) {
    if (/password/i.test(`${error?.name} ${error?.message}`)) throw new Error('パスワード付きのPDFは読み込めません。(No password given)', { cause: error });
    throw new Error(`PDFを開けませんでした。壊れている可能性があります。(${error?.message || error})`, { cause: error });
  }
  const pages = [];
  for (let number = 1; number <= pdf.numPages; number++) {
    try {
      const page = await pdf.getPage(number);
      const view = page.getViewport({ scale: 1 });
      const content = await page.getTextContent({ includeMarkedContent: false, disableCombineTextItems: false });
      // 段落・表・全文のどれもこの部品から組み立てるので、ここで1回だけ直す。
      for (const item of content.items) if (item.str) item.str = normalizeCjkVariants(item.str);
      pages.push({ number, content, warning: '', layout: reconstructTextContentDetailed(content, { page: { width: view.width, height: view.height } }) });
      page.cleanup?.();
    } catch {
      pages.push({ number, content: { items: [] }, warning: 'このページの文字を読み取れませんでした。', layout: { text: '', blocks: [], warnings: [] } });
    }
  }
  markRunningLines(pages);
  preparePdfCheckText(pages.map(page => page.layout));
  return finishDocument({ bytes, fileName, format: 'pdf', unitKind: 'page', units: pages.map(pdfUnit), pdfContext: pdf });
}

// ---- Word -------------------------------------------------------------------
const KANJI_DIGITS = '〇一二三四五六七八九';
function kanjiNumber(value) {
  if (value <= 0 || value >= 1000) return String(value);
  let out = '';
  for (const [unit, label] of [[100, '百'], [10, '十'], [1, '']]) {
    const digit = Math.floor(value / unit) % 10;
    if (digit) out += (digit > 1 || unit === 1 ? KANJI_DIGITS[digit] : '') + label;
  }
  return out;
}
function formatListNumber(value, format) {
  const pick = letters => letters[(value - 1) % letters.length] || String(value);
  switch (format) {
    case 'decimalFullWidth': case 'decimalFullWidth2': return String(value).replace(/\d/g, d => String.fromCharCode(d.charCodeAt(0) + 0xfee0));
    case 'decimalZero': return String(value).padStart(2, '0');
    case 'upperLetter': return pick('ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    case 'lowerLetter': return pick('abcdefghijklmnopqrstuvwxyz');
    case 'upperRoman': case 'lowerRoman': {
      let rest = value, out = '';
      for (const [n, s] of [[100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']]) while (rest >= n) { out += s; rest -= n; }
      return format === 'lowerRoman' ? out.toLowerCase() : out;
    }
    case 'aiueo': case 'aiueoFullWidth': return pick('アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン');
    case 'iroha': case 'irohaFullWidth': return pick('イロハニホヘトチリヌルヲワカヨタレソツネナラムウヰノオクヤマケフコエテアサキユメミシヱヒモセスン');
    case 'japaneseCounting': case 'chineseCounting': case 'japaneseDigitalTenThousand': case 'ideographDigital': return kanjiNumber(value);
    case 'decimalEnclosedCircle': case 'decimalEnclosedCircleChinese': return value <= 20 ? String.fromCodePoint(0x2460 + value - 1) : `(${value})`;
    case 'none': return '';
    default: return String(value);
  }
}
const TRANSPARENT = new Set(['sdt', 'sdtContent', 'ins', 'moveTo', 'customXml']);
const flattenTo = (node, name) => elements(node).flatMap(item => (item.name === name ? [item] : TRANSPARENT.has(item.name) ? flattenTo(item, name) : []));

async function loadDocx(bytes, fileName) {
  const zip = await openZip(bytes);
  const main = [...(await relationships(zip, '')).values()].find(rel => rel.type === 'officeDocument')?.target || 'word/document.xml';
  const body = path(await zip.xml(main), 'document', 'body');
  if (!body) throw new Error('Word文書の本文を読み取れませんでした。壊れている可能性があります。');
  const rels = await relationships(zip, main);
  const partsOf = type => [...rels.values()].filter(rel => rel.type === type).map(rel => rel.target);

  const styles = new Map();
  for (const style of childrenOf(child(await zip.xml(partsOf('styles')[0] || 'word/styles.xml'), 'styles'), 'style')) {
    const pPr = child(style, 'pPr'), numPr = child(pPr, 'numPr');
    styles.set(style.attrs.styleId, {
      name: child(style, 'name')?.attrs.val || '', base: child(style, 'basedOn')?.attrs.val || '', outline: child(pPr, 'outlineLvl')?.attrs.val,
      num: numPr ? { id: child(numPr, 'numId')?.attrs.val, level: child(numPr, 'ilvl')?.attrs.val } : null,
    });
  }
  const styleChain = id => { const chain = []; for (let current = styles.get(id); current && chain.length < 12; current = styles.get(current.base)) chain.push(current); return chain; };
  const headingOfStyle = id => {
    for (const style of styleChain(id)) {
      const named = style.name.match(/^(?:heading|見出し)\s*(\d)/i);
      if (named) return Number(named[1]);
      if (/^(?:title|表題)$/i.test(style.name)) return 1;
      if (style.outline !== undefined && Number(style.outline) < 9) return Number(style.outline) + 1;
    }
    return 0;
  };

  // 自動番号（第1条・(1) など）は本文の文字に無いので、番号の定義から組み立てる。
  const numbering = child(await zip.xml(partsOf('numbering')[0] || 'word/numbering.xml'), 'numbering');
  const abstracts = new Map(), nums = new Map(), counters = new Map();
  const readLevel = level => ({ start: Number(child(level, 'start')?.attrs.val ?? 1), format: child(level, 'numFmt')?.attrs.val || 'decimal', text: child(level, 'lvlText')?.attrs.val ?? '', restart: child(level, 'lvlRestart')?.attrs.val });
  for (const item of childrenOf(numbering, 'abstractNum')) abstracts.set(item.attrs.abstractNumId, new Map(childrenOf(item, 'lvl').map(level => [Number(level.attrs.ilvl), readLevel(level)])));
  for (const item of childrenOf(numbering, 'num')) {
    const abstractId = child(item, 'abstractNumId')?.attrs.val;
    const levels = new Map(abstracts.get(abstractId) || []);
    let own = false;
    for (const override of childrenOf(item, 'lvlOverride')) {
      const index = Number(override.attrs.ilvl), level = child(override, 'lvl'), start = child(override, 'startOverride');
      if (level) levels.set(index, readLevel(level));
      if (start) { levels.set(index, { ...(levels.get(index) || { format: 'decimal', text: `%${index + 1}.` }), start: Number(start.attrs.val) }); own = true; }
    }
    nums.set(item.attrs.numId, { levels, counter: own ? `n${item.attrs.numId}` : `a${abstractId}` });
  }
  const listLabel = (numId, levelIndex) => {
    const list = nums.get(numId), level = list?.levels.get(levelIndex);
    if (!level) return '';
    if (level.format === 'bullet') return '・';
    if (!counters.has(list.counter)) counters.set(list.counter, []);
    const state = counters.get(list.counter);
    state[levelIndex] = state[levelIndex] === undefined ? level.start : state[levelIndex] + 1;
    for (let i = levelIndex + 1; i < 9; i++) if (list.levels.get(i)?.restart !== '0') state[i] = undefined;
    return level.text.replace(/%(\d)/g, (_, n) => { const i = Number(n) - 1, other = list.levels.get(i) || level; return formatListNumber(state[i] ?? other.start, other.format); });
  };

  const notes = { footnote: new Map(), endnote: new Map() };
  let sawDeletion = false;
  // 削除済みの変更履歴（w:del / w:moveFrom）は現在の文面に無いので読まない。
  const runText = (node, ctx) => {
    let out = '';
    for (const item of elements(node)) {
      switch (item.name) {
        case 'del': case 'moveFrom': sawDeletion = true; break;
        case 'delText': case 'delInstrText': case 'instrText': case 'pPr': case 'rPr': case 'rt': case 'Fallback': break;
        case 't': out += textOf(item); break;
        case 'tab': case 'ptab': out += '\t'; break;
        case 'br': case 'cr': if (item.attrs.type === 'page') ctx.pageBreak = true; else out += '\n'; break;
        case 'noBreakHyphen': out += '-'; break;
        case 'sym': { const code = parseInt(item.attrs.char || '', 16); if (code && code < 0xf000) out += String.fromCodePoint(code); break; }
        case 'footnoteReference': ctx.notes?.push(['footnote', item.attrs.id]); break;
        case 'endnoteReference': ctx.notes?.push(['endnote', item.attrs.id]); break;
        case 'txbxContent': ctx.boxes.push(item); break;
        default: out += runText(item, ctx);
      }
    }
    return out;
  };
  const readParagraph = (node, ctx) => {
    const pPr = child(node, 'pPr'), styleId = child(pPr, 'pStyle')?.attrs.val;
    const local = { pageBreak: false, notes: ctx.notes, boxes: [] };
    let text = clean(runText(node, local)).replace(/[ \t]+\n/g, '\n').trim();
    const numPr = child(pPr, 'numPr'), styleNum = styleChain(styleId).find(style => style.num)?.num;
    const numId = child(numPr, 'numId')?.attrs.val ?? styleNum?.id;
    const label = text && numId && numId !== '0' ? listLabel(numId, Number(child(numPr, 'ilvl')?.attrs.val ?? styleNum?.level ?? 0)) : '';
    if (label) text = label === '・' ? `・${text}` : `${label} ${text}`;
    const outline = child(pPr, 'outlineLvl')?.attrs.val;
    const heading = outline !== undefined && Number(outline) < 9 ? Number(outline) + 1 : headingOfStyle(styleId) || (text.includes('\n') || label === '・' ? 0 : headingLevelOf(text));
    return { text, heading: text.length > 120 ? 0 : heading, list: Boolean(label), pageBreak: local.pageBreak, breakBefore: isOn(child(pPr, 'pageBreakBefore')), sectionBreak: Boolean(child(pPr, 'sectPr')), boxes: local.boxes };
  };
  const readTable = (node, ctx) => {
    const rows = [], open = new Map();
    for (const tr of flattenTo(node, 'tr')) {
      const trPr = child(tr, 'trPr');
      if (child(trPr, 'del')) { sawDeletion = true; continue; }
      let col = 1 + Number(child(trPr, 'gridBefore')?.attrs.val || 0);
      const cells = [];
      for (const tc of flattenTo(tr, 'tc')) {
        const tcPr = child(tc, 'tcPr'), span = Math.max(1, Number(child(tcPr, 'gridSpan')?.attrs.val || 1)), merge = child(tcPr, 'vMerge');
        const text = readBlocks(tc, { notes: ctx.notes }).map(block => block.text).filter(Boolean).join('\n');
        if (merge && merge.attrs.val !== 'restart' && open.has(col)) open.get(col).rowSpan++;
        else {
          const cell = makeCell(rows.length + 1, col, text, { colSpan: span });
          if (merge) open.set(col, cell); else open.delete(col);
          cells.push(cell);
        }
        col += span;
      }
      rows.push(cells);
    }
    return rows.some(row => row.some(cell => cell.text)) ? { title: '', rows } : null;
  };
  function readBlocks(container, ctx) {
    const blocks = [];
    const placeNotes = () => { while (ctx.top && ctx.notes.length) { const [kind, id] = ctx.notes.shift(), note = notes[kind].get(id); if (note) blocks.push({ type: 'footnote', text: note }); } };
    for (const item of elements(container)) {
      if (item.name === 'p') {
        const p = readParagraph(item, ctx);
        if (p.text) { blocks.push({ type: p.heading ? 'heading' : p.list ? 'list' : 'paragraph', headingLevel: p.heading, text: p.text, pageBreakBefore: p.breakBefore || Boolean(ctx.breakNext) }); ctx.breakNext = false; }
        if (p.pageBreak || p.sectionBreak) ctx.breakNext = true;
        for (const box of p.boxes) blocks.push(...readBlocks(box, { notes: ctx.notes }).map(block => (block.table ? block : { ...block, type: 'textbox', headingLevel: 0 })));
        placeNotes();
      } else if (item.name === 'tbl') {
        const table = readTable(item, ctx);
        if (table) {
          const prev = blocks[blocks.length - 1];
          if (prev && !prev.table && prev.text.length <= 60 && /表|図|単位|一覧|内訳|Table|Unit|\bin\b/i.test(prev.text)) table.title = prev.text;
          blocks.push({ type: 'table', table, text: tableToText(table), pageBreakBefore: Boolean(ctx.breakNext) }); ctx.breakNext = false;
        }
        placeNotes();
      } else if (!['del', 'moveFrom', 'sectPr', 'tcPr', 'pPr'].includes(item.name)) blocks.push(...readBlocks(item, ctx));
    }
    return blocks;
  }
  for (const kind of ['footnote', 'endnote']) {
    let index = 0;
    for (const note of childrenOf(child(await zip.xml(partsOf(`${kind}s`)[0] || `word/${kind}s.xml`), `${kind}s`), kind)) {
      if (/separator|continuation/i.test(note.attrs.type || '')) continue;
      const text = readBlocks(note, { notes: null }).map(block => block.text).filter(Boolean).join('\n');
      if (text) notes[kind].set(note.attrs.id, `${kind === 'footnote' ? '脚注' : '文末脚注'}${++index} ${text}`);
    }
  }
  const units = splitIntoUnits(readBlocks(body, { notes: [], top: true, breakNext: false }));
  if (!units.length) units.push({ unitNumber: 1, unitLabel: 'セクション 1', blocks: [], isImageOnly: zip.names.some(name => /^word\/media\//i.test(name)) });
  const margins = async type => {
    const seen = new Set();
    for (const part of new Set(partsOf(type))) for (const block of readBlocks(child(await zip.xml(part), type === 'header' ? 'hdr' : 'ftr'), { notes: null })) if (oneLine(block.text)) seen.add(block.text);
    return [...seen].map(text => ({ type, text }));
  };
  units[0].blocks = [...await margins('header'), ...units[0].blocks];
  units[units.length - 1].blocks.push(...await margins('footer'));
  const uncheckedReasons = [];
  if (zip.names.some(name => /^word\/(?:charts\/|diagrams\/data)/i.test(name))) uncheckedReasons.push({ label: '図・グラフ', reason: '図やグラフの中の文字は確認していません。' });
  if (sawDeletion) uncheckedReasons.push({ label: '変更履歴', reason: '変更履歴で削除された文は、確認の対象に入れていません。' });
  return finishDocument({ bytes, fileName, format: 'docx', unitKind: 'section', units, uncheckedReasons });
}

// ---- Excel ------------------------------------------------------------------
const BUILTIN_FORMATS = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 5: '¥#,##0;¥-#,##0', 6: '¥#,##0;¥-#,##0', 7: '¥#,##0.00;¥-#,##0.00', 8: '¥#,##0.00;¥-#,##0.00', 9: '0%', 10: '0.00%', 11: '0.00E+00', 14: 'yyyy/m/d', 15: 'd-mmm-yy', 16: 'd-mmm', 17: 'mmm-yy', 18: 'h:mm AM/PM', 19: 'h:mm:ss AM/PM', 20: 'h:mm', 21: 'h:mm:ss', 22: 'yyyy/m/d h:mm', 27: 'yyyy/m/d', 28: 'ggge"年"m"月"d"日"', 29: 'ggge"年"m"月"d"日"', 30: 'm/d/yy', 31: 'yyyy"年"m"月"d"日"', 32: 'h"時"mm"分"', 33: 'h"時"mm"分"ss"秒"', 34: 'yyyy"年"m"月"', 35: 'm"月"d"日"', 36: 'yyyy/m/d', 37: '#,##0;-#,##0', 38: '#,##0;-#,##0', 39: '#,##0.00;-#,##0.00', 40: '#,##0.00;-#,##0.00', 45: 'mm:ss', 46: '[h]:mm:ss', 47: 'mm:ss', 49: '@', 50: 'yyyy/m/d', 51: 'ggge"年"m"月"d"日"', 52: 'yyyy"年"m"月"', 53: 'm"月"d"日"', 54: 'ggge"年"m"月"d"日"', 55: 'yyyy"年"m"月"', 56: 'm"月"d"日"', 57: 'yyyy/m/d', 58: 'ggge"年"m"月"d"日"' };
// 書式の最初の区分から、文字列・色や条件の指定・字詰めを除いた骨組み。
const bareFormat = code => String(code || '').replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '').split(';')[0];
export function isDateFormat(code) {
  const bare = bareFormat(code);
  return !/^\s*general\s*$/i.test(bare) && /[ymdhsge]|a{3,4}/i.test(bare) && !/[#0?]/.test(bare.replace(/\.0+/g, ''));
}
const ERAS = [['令和', 'R', Date.UTC(2019, 4, 1)], ['平成', 'H', Date.UTC(1989, 0, 8)], ['昭和', 'S', Date.UTC(1926, 11, 25)], ['大正', 'T', Date.UTC(1912, 6, 30)], ['明治', 'M', Date.UTC(1868, 0, 25)]];
export function serialToDate(serial, date1904 = false) {
  // 1900年をうるう年とみなす Excel の数え方に合わせる。1〜59 は1日ずれる。
  const days = date1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  return new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86400) * 1000);
}
function formatDate(date, code) {
  const format = String(code).split(';')[0].replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, '').replace(/_./g, '').replace(/\*./g, '');
  const y = date.getUTCFullYear(), mo = date.getUTCMonth() + 1, d = date.getUTCDate(), h = date.getUTCHours();
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const era = ERAS.find(item => date.getTime() >= item[2]) || ERAS[0], eraYear = y - new Date(era[2]).getUTCFullYear() + 1;
  const half = /AM\/PM|A\/P/i.test(format);
  const number = (value, width) => (width > 1 ? String(value).padStart(2, '0') : String(value));
  let previous = '';
  return format.replace(/"([^"]*)"|\\(.)|\[h+\]|AM\/PM|A\/P|y+|m+|d+|h+|s+|g+|e+|a{3,4}/gi, (token, quoted, escaped, offset) => {
    if (quoted !== undefined) return quoted;
    if (escaped !== undefined) return escaped;
    const lower = token.toLowerCase(), length = lower.length, kind = lower.replace('[', '')[0];
    if (/^a[m/]/.test(lower)) return h < 12 ? 'AM' : 'PM';
    const minute = kind === 'm' && (previous === 'h' || /^m+[^a-z]*s/i.test(format.slice(offset)));
    previous = kind;
    if (kind === 'y') return length > 2 ? String(y) : number(y % 100, 2);
    if (kind === 'g') return length >= 3 ? era[0] : length === 2 ? era[0][0] : era[1];
    if (kind === 'e') return number(eraYear, length);
    if (kind === 'a') return '日月火水木金土'[date.getUTCDay()] + (length > 3 ? '曜日' : '');
    if (kind === 'd') return length > 3 ? days[date.getUTCDay()] : length === 3 ? days[date.getUTCDay()].slice(0, 3) : number(d, length);
    if (kind === 'h') return lower[0] === '[' ? String(Math.floor((date.getTime() - Date.UTC(1899, 11, 30)) / 3600000)) : number(half ? h % 12 || 12 : h, length);
    if (kind === 's') return number(date.getUTCSeconds(), length);
    if (minute) return number(date.getUTCMinutes(), length);
    return length > 3 ? months[mo - 1] : length === 3 ? months[mo - 1].slice(0, 3) : number(mo, length);
  }).trim();
}
export function formatNumber(value, code) {
  const format = String(code || 'General');
  if (/^general$/i.test(format) || format === '@') return String(Number(value.toPrecision(12)));
  const sections = format.match(/(?:"[^"]*"|\\.|[^;])+/g) || [format];
  const section = (value < 0 ? sections[1] : value === 0 ? sections[2] : sections[0]) ?? sections[0];
  const parts = section.replace(/\[\$([^\]-]*)[^\]]*\]/g, '"$1"').replace(/\[[^\]]*\]/g, '').replace(/_./g, '').replace(/\*./g, '');
  const bare = parts.replace(/"[^"]*"|\\./g, '');
  const unquote = text => text.replace(/"([^"]*)"|\\(.)/g, (_, a, b) => a ?? b);
  if (/general/i.test(bare)) return unquote(parts.replace(/general/i, String(Number(Math.abs(value).toPrecision(12)))));
  const pattern = bare.match(/[#0?][#0?,]*(?:\.[#0?]*)?|\.[0#?]+/)?.[0];
  if (!pattern) return unquote(parts) || String(value);
  const [integer, fraction = ''] = pattern.split('.');
  const scale = integer.match(/,+$/)?.[0].length || 0, least = (fraction.match(/0/g) || []).length;
  const number = Math.abs(value) * (/%/.test(bare) ? 100 : 1) / 1000 ** scale;
  let digits = (Math.round((number + Number.EPSILON * number) * 10 ** fraction.length) / 10 ** fraction.length).toFixed(fraction.length);
  if (fraction.length > least) digits = digits.replace(new RegExp(`0{1,${fraction.length - least}}$`), '').replace(/\.$/, '');
  let [whole, rest] = digits.split('.');
  whole = whole.padStart((integer.match(/0/g) || []).length, '0');
  if (whole === '0' && !/0/.test(integer)) whole = '';
  if (/[#0?],[#0?]/.test(integer)) whole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let placed = false;
  const body = parts.split(/("[^"]*"|\\.)/).map(piece => {
    if (/^"|^\\/.test(piece)) return unquote(piece);
    if (placed || !piece.includes(pattern)) return piece;
    placed = true;
    return piece.replace(pattern, () => (rest ? `${whole}.${rest}` : whole));
  }).join('');
  return `${value < 0 && sections.length < 2 ? '-' : ''}${body}`.trim();
}
const cellPosition = ref => { const m = String(ref || '').match(/^\$?([A-Z]{1,3})\$?(\d+)$/); return m ? { col: [...m[1]].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0), row: Number(m[2]) } : null; };
/** 行と列に置いたセルを、空行と見出し行で表に分ける。 */
function gridToTables(rowMap) {
  const rows = [...rowMap.keys()].sort((a, b) => a - b)
    .map(number => ({ number, cells: [...rowMap.get(number).values()].filter(cell => cell.text || cell.formula).sort((a, b) => a.col - b.col) })).filter(row => row.cells.length);
  const numeric = row => row.cells.some(cell => cell.numericValue !== null);
  const groups = [];
  let current = [];
  rows.forEach((row, i) => {
    const prev = rows[i - 1], next = rows[i + 1], gap = prev ? row.number - prev.number - 1 : 0;
    // 合計行の前だけ1行空ける表が多い。1行の空きは、次が見出しらしい行（数値なし）のときだけ区切りとみなす。
    const titled = prev && prev.cells.length > 1 && row.cells.length === 1 && !numeric(row) && next?.cells.length > 1 && !numeric(next);
    if (current.length && (gap >= 2 || (gap === 1 && !numeric(row)) || titled)) { groups.push(current); current = []; }
    current.push(row);
  });
  if (current.length) groups.push(current);
  return groups.map(group => ({
    title: group.length > 1 && group[0].cells.length === 1 && !numeric(group[0]) ? oneLine(group[0].cells[0].text) : '',
    rows: group.map(row => row.cells),
  }));
}
async function loadXlsx(bytes, fileName, format) {
  const zip = await openZip(bytes);
  const main = [...(await relationships(zip, '')).values()].find(rel => rel.type === 'officeDocument')?.target || 'xl/workbook.xml';
  const workbook = child(await zip.xml(main), 'workbook');
  if (!workbook) throw new Error('Excelブックを読み取れませんでした。壊れている可能性があります。');
  const rels = await relationships(zip, main);
  const partOf = type => [...rels.values()].find(rel => rel.type === type)?.target;
  const date1904 = isTrue(child(workbook, 'workbookPr')?.attrs.date1904);
  // ふりがな（rPh）は表示文字ではないので除く。
  const richText = node => elements(node).map(item => (item.name === 't' ? textOf(item) : item.name === 'r' ? childrenOf(item, 't').map(textOf).join('') : '')).join('');
  const shared = childrenOf(child(await zip.xml(partOf('sharedStrings') || 'xl/sharedStrings.xml'), 'sst'), 'si').map(richText);
  const styleSheet = child(await zip.xml(partOf('styles') || 'xl/styles.xml'), 'styleSheet');
  const customFormats = new Map(childrenOf(child(styleSheet, 'numFmts'), 'numFmt').map(item => [Number(item.attrs.numFmtId), item.attrs.formatCode]));
  const cellFormats = childrenOf(child(styleSheet, 'cellXfs'), 'xf').map(xf => {
    const id = Number(xf.attrs.numFmtId || 0), code = customFormats.get(id) ?? BUILTIN_FORMATS[id] ?? 'General';
    return { code, date: isDateFormat(code) };
  });

  const units = [];
  let cellCount = 0;
  for (const sheet of childrenOf(child(workbook, 'sheets'), 'sheet')) {
    const name = sheet.attrs.name || `Sheet${units.length + 1}`, hidden = /hidden/i.test(sheet.attrs.state || '');
    const part = rels.get(sheet.attrs['r:id'] || sheet.attrs.id)?.target;
    const unit = { unitNumber: units.length + 1, unitLabel: `シート「${name}」${hidden ? '（非表示）' : ''}`, sheetName: name, hidden, blocks: [], extractionWarnings: [] };
    units.push(unit);
    const xml = part ? child(await zip.xml(part), 'worksheet') : null;
    if (!xml) { unit.extractionWarnings.push('グラフ専用などのシートのため、中身を確認していません。'); continue; }
    const rows = new Map(), sharedFormulas = new Map();
    let lastRow = 0;
    for (const rowNode of childrenOf(child(xml, 'sheetData'), 'row')) {
      const rowNumber = Number(rowNode.attrs.r) || lastRow + 1;
      lastRow = rowNumber;
      if (cellCount >= MAX_CELLS) { unit.extractionWarnings.push('セルの数が多すぎるため、このシートの途中までしか確認していません。'); break; }
      const cells = new Map();
      let lastCol = 0;
      for (const c of childrenOf(rowNode, 'c')) {
        const col = cellPosition(c.attrs.r)?.col || lastCol + 1;
        lastCol = col;
        const raw = child(c, 'v'), f = child(c, 'f'), type = c.attrs.t || 'n', style = cellFormats[Number(c.attrs.s || 0)] || { code: 'General', date: false };
        let formula = f ? textOf(f) : '';
        if (f?.attrs.t === 'shared') { if (formula) sharedFormulas.set(f.attrs.si, formula); else formula = sharedFormulas.get(f.attrs.si) || ''; }
        let text = '', numericValue = null, isDate = false;
        if (type === 'inlineStr') text = richText(child(c, 'is'));
        else if (raw) {
          const value = textOf(raw), number = Number(value);
          if (type === 's') text = shared[number] ?? '';
          else if (type === 'b') text = value === '1' ? 'TRUE' : 'FALSE';
          else if (type === 'd' && !Number.isNaN(Date.parse(value))) { isDate = true; text = formatDate(new Date(value), 'yyyy/m/d'); }
          else if (type !== 'n' || !value.trim() || !Number.isFinite(number)) text = value;
          // 日付の通し番号を金額として扱わない。
          else if (style.date && number >= 0 && number < 2958466) { isDate = true; text = formatDate(serialToDate(number, date1904), style.code); }
          else { numericValue = number; text = formatNumber(number, style.code); }
        }
        text = clean(text).trim();
        if (!text && !formula) continue;
        cells.set(col, makeCell(rowNumber, col, text, { numericValue, address: `${columnName(col)}${rowNumber}`, formula: formula ? `=${formula}` : '', ...(isDate ? { isDate } : {}) }));
        cellCount++;
      }
      if (cells.size) rows.set(rowNumber, cells);
    }
    for (const merge of childrenOf(child(xml, 'mergeCells'), 'mergeCell')) {
      const [from, to] = String(merge.attrs.ref || '').split(':').map(cellPosition);
      const cell = from && rows.get(from.row)?.get(from.col);
      if (cell && to) { cell.rowSpan = to.row - from.row + 1; cell.colSpan = to.col - from.col + 1; }
    }
    const headerFooter = child(xml, 'headerFooter');
    for (const [tag, type] of [['oddHeader', 'header'], ['oddFooter', 'footer']]) {
      const text = textOf(child(headerFooter, tag)).replace(/&(?:"[^"]*"|K[0-9A-F]{6}|\d+|[LCRPNDTGAFZBIUSXYEOH])/gi, ' ').trim();
      if (text) unit.blocks.push({ type, text });
    }
    for (const table of gridToTables(rows)) unit.blocks.push({ type: 'table', table });
    for (const rel of (await relationships(zip, part)).values()) {
      if (rel.type !== 'drawing') continue;
      for (const shape of descendants(await zip.xml(rel.target), 'sp')) {
        const text = [...descendants(shape, 'p')].map(p => [...descendants(p, 't')].map(textOf).join('')).filter(Boolean).join('\n');
        if (text) unit.blocks.push({ type: 'textbox', text });
      }
      if ([...(await relationships(zip, rel.target)).values()].some(item => item.type === 'chart')) unit.extractionWarnings.push('グラフの中の文字と数値は確認していません。');
    }
  }
  if (!units.length) throw new Error('Excelブックにシートがありません。');
  return finishDocument({ bytes, fileName, format, unitKind: 'sheet', units });
}

// ---- CSV / TSV / テキスト -----------------------------------------------------
export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('shift_jis').decode(bytes); }
}
export function parseDelimited(text, delimiter = ',') {
  const source = String(text).replace(/^﻿/, ''), rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch !== '"') field += ch; else if (source[i + 1] === '"') { field += '"'; i++; } else quoted = false;
    } else if (ch === '"' && !field) quoted = true;
    else if (ch === delimiter) { row.push(field); field = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && source[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}
async function loadDelimited(bytes, fileName, format) {
  const map = new Map();
  let count = 0;
  parseDelimited(decodeText(bytes), format === 'tsv' ? '\t' : ',').forEach((values, r) => {
    const cells = new Map();
    values.forEach((value, c) => { if (value.trim() && count++ < MAX_CELLS) cells.set(c + 1, makeCell(r + 1, c + 1, value, { address: `${columnName(c + 1)}${r + 1}` })); });
    if (cells.size) map.set(r + 1, cells);
  });
  const name = fileName.replace(/\.[^.]+$/, '') || 'CSV';
  return finishDocument({ bytes, fileName, format, unitKind: 'sheet', units: [{
    unitNumber: 1, unitLabel: `シート「${name}」`, sheetName: name, blocks: gridToTables(map).map(table => ({ type: 'table', table })),
    extractionWarnings: count > MAX_CELLS ? ['セルの数が多すぎるため、途中までしか確認していません。'] : [],
  }] });
}
const rowsToTable = rows => ({ title: '', rows: rows.map((values, r) => values.map((value, c) => makeCell(r + 1, c + 1, value))) });
export function textToBlocks(source, { markdown = false } = {}) {
  const lines = clean(source).split('\n'), blocks = [];
  const LIST = /^\s*(?:[-*+•・●○]|[(（]?\d{1,2}[)）.．])\s*\S/, FENCE = /^\s*(?:```|~~~)/, PIPE_ROW = /^\s*\|.*\|\s*$/;
  let paragraph = [];
  const flush = () => { const text = paragraph.join('\n').trim(); if (text) blocks.push({ type: LIST.test(text) ? 'list' : 'paragraph', text }); paragraph = []; };
  const pipeCells = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, '|').replace(/\*\*|`/g, '').trim());
  const wide = line => String(line || '').trim().split(/\s{2,}|　+/).filter(Boolean);
  const tabs = line => String(line || '').split('\t').length;
  const pushTable = rows => { flush(); blocks.push({ type: 'table', table: rowsToTable(rows) }); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i], next = lines[i + 1] || '';
    if (markdown && FENCE.test(line)) {
      flush();
      const code = [];
      while (++i < lines.length && !FENCE.test(lines[i])) code.push(lines[i]);
      if (code.join('').trim()) blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }
    const separator = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?\s*$/;
    if (line.includes('|') && separator.test(next)) {
      const rows = [pipeCells(line)];
      i++;
      while ((lines[i + 1] || '').includes('|')) rows.push(pipeCells(lines[++i]));
      pushTable(rows); continue;
    }
    if (PIPE_ROW.test(line) && PIPE_ROW.test(next)) {
      const rows = [pipeCells(line)];
      while (PIPE_ROW.test(lines[i + 1] || '')) rows.push(pipeCells(lines[++i]));
      pushTable(rows.filter(row => !row.every(cell => /^[-=:]*$/.test(cell)))); continue;
    }
    if (tabs(line) >= 2 && tabs(next) >= 2) {
      const rows = [line.split('\t')];
      while (tabs(lines[i + 1]) >= 2) rows.push(lines[++i].split('\t'));
      pushTable(rows); continue;
    }
    // メールやPDFから貼った、空白で桁をそろえた表。同じ列数で3行以上、2行以上に数値があるものだけ。
    if (wide(line).length >= 2) {
      let end = i;
      while (wide(lines[end + 1]).length === wide(line).length) end++;
      const rows = lines.slice(i, end + 1).map(wide);
      if (rows.length >= 3 && rows.filter(row => row.slice(1).some(cell => parseNumericText(cell))).length >= 2) { pushTable(rows); i = end; continue; }
    }
    if (!line.trim()) { flush(); continue; }
    const hash = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (hash) { flush(); blocks.push({ type: 'heading', headingLevel: hash[1].length, text: hash[2] }); continue; }
    if (markdown && !paragraph.length && /^(?:=+|-{3,})\s*$/.test(next)) { blocks.push({ type: 'heading', headingLevel: next[0] === '=' ? 1 : 2, text: line.trim() }); i++; continue; }
    const level = paragraph.length ? 0 : headingLevelOf(line);
    if (level && (level <= 3 || !next.trim())) { blocks.push({ type: 'heading', headingLevel: level, text: line.trim() }); continue; }
    if (paragraph.length && LIST.test(line)) flush();
    paragraph.push(line);
  }
  flush();
  blocks.forEach((block, index) => {
    if (!block.table) return;
    block.text = tableToText(block.table);
    const prev = blocks[index - 1];
    if (prev && !prev.table && prev.text.length <= 60 && !/。$/.test(prev.text)) block.table.title = prev.text;
  });
  return blocks;
}
async function loadText(bytes, fileName, format) {
  const units = splitIntoUnits(textToBlocks(decodeText(bytes), { markdown: format === 'md' }));
  if (!units.length) units.push({ unitNumber: 1, unitLabel: 'セクション 1', blocks: [] });
  return finishDocument({ bytes, fileName, format, unitKind: 'section', units });
}

// ---- PowerPoint -------------------------------------------------------------
async function loadPptx(bytes, fileName) {
  const zip = await openZip(bytes);
  const main = [...(await relationships(zip, '')).values()].find(rel => rel.type === 'officeDocument')?.target || 'ppt/presentation.xml';
  const presentation = child(await zip.xml(main), 'presentation');
  if (!presentation) throw new Error('PowerPointのスライドを読み取れませんでした。壊れている可能性があります。');
  const rels = await relationships(zip, main);
  // スライド番号の欄（slidenum）は文面ではないので除く。
  const paragraphs = body => childrenOf(body, 'p').map(p => elements(p).map(item => (item.name === 'r' || (item.name === 'fld' && !/slidenum/i.test(item.attrs.type || '')) ? textOf(child(item, 't')) : item.name === 'br' ? '\n' : '')).join(''))
    .map(text => clean(text).trim()).filter(Boolean);
  const placeholder = sp => { const ph = path(sp, 'nvSpPr', 'nvPr', 'ph'); return ph ? ph.attrs.type || 'body' : ''; };
  const readTable = tbl => {
    const rows = childrenOf(tbl, 'tr').map((tr, r) => childrenOf(tr, 'tc').map((tc, c) => (isTrue(tc.attrs.hMerge) || isTrue(tc.attrs.vMerge) ? null
      : makeCell(r + 1, c + 1, paragraphs(child(tc, 'txBody')).join('\n'), { rowSpan: Number(tc.attrs.rowSpan || 1), colSpan: Number(tc.attrs.gridSpan || 1) }))).filter(Boolean));
    return rows.some(row => row.some(cell => cell.text)) ? { title: '', rows } : null;
  };
  const units = [];
  for (const id of childrenOf(child(presentation, 'sldIdLst'), 'sldId')) {
    const part = rels.get(id.attrs['r:id'])?.target, number = units.length + 1;
    const unit = { unitNumber: number, unitLabel: `スライド ${number}`, blocks: [], extractionWarnings: [] };
    units.push(unit);
    const slide = part ? child(await zip.xml(part), 'sld') : null;
    if (!slide) { unit.extractionWarnings.push('このスライドを読み取れませんでした。'); continue; }
    unit.hidden = slide.attrs.show === '0';
    const slideRels = await relationships(zip, part), titles = [], blocks = [];
    let pictures = 0, graphics = 0;
    const walk = async tree => {
      for (const item of elements(tree)) {
        if (item.name === 'grpSp') await walk(item);
        else if (item.name === 'AlternateContent') await walk(child(item, 'Choice') || child(item, 'Fallback'));
        else if (item.name === 'pic') pictures++;
        else if (item.name === 'sp') {
          const type = placeholder(item);
          if (/^(?:sldNum|sldImg)$/.test(type)) continue;
          const lines = paragraphs(child(item, 'txBody'));
          if (/^(?:title|ctrTitle)$/.test(type)) { if (lines.length) titles.push({ type: 'heading', headingLevel: 1, text: lines.join('\n') }); }
          else for (const text of lines) blocks.push({ type: type === 'ftr' || type === 'dt' ? 'footer' : lines.length > 1 && type === 'body' ? 'list' : 'paragraph', text });
        } else if (item.name === 'graphicFrame') {
          const data = path(item, 'graphic', 'graphicData'), tbl = child(data, 'tbl');
          if (tbl) { const table = readTable(tbl); if (table) blocks.push({ type: 'table', table, text: tableToText(table) }); continue; }
          const relation = slideRels.get(child(data, 'relIds')?.attrs['r:dm']);
          const texts = relation ? [...descendants(await zip.xml(relation.target), 't')].flatMap(node => paragraphs(node)) : [];
          if (texts.length) blocks.push(...texts.map(text => ({ type: 'textbox', text }))); else graphics++;
        }
      }
    };
    await walk(path(slide, 'cSld', 'spTree'));
    const notes = [], notePart = [...slideRels.values()].find(rel => rel.type === 'notesSlide')?.target;
    if (notePart) {
      for (const sp of descendants(await zip.xml(notePart), 'sp')) {
        if (/^(?:sldNum|sldImg|hdr|dt|ftr)$/.test(placeholder(sp))) continue;
        for (const text of paragraphs(child(sp, 'txBody'))) notes.push({ type: 'notes', text });
      }
    }
    unit.blocks = [...titles, ...blocks, ...notes];
    unit.isImageOnly = !titles.length && !blocks.length && pictures + graphics > 0;
    if (graphics && !unit.isImageOnly) unit.extractionWarnings.push('グラフや図の中の文字は確認していません。');
  }
  if (!units.length) throw new Error('PowerPointにスライドがありません。');
  return finishDocument({ bytes, fileName, format: 'pptx', unitKind: 'slide', units });
}

// ---- 入口 -------------------------------------------------------------------
/** ファイル（File / Blob / ArrayBuffer / Uint8Array）を NormalizedDocument にする。 */
export async function loadDocument(input, fileName) {
  const name = String(fileName || input?.name || '').replace(/^.*[\\/]/, '') || '名称未設定.txt';
  const extension = extensionOf(name);
  if (!SUPPORTED_EXTENSIONS.includes(extension)) throw new Error(`「${name}」は読み込めない形式です。PDF・Word（.docx）・Excel（.xlsx / .xlsm）・CSV / TSV・PowerPoint（.pptx）・テキスト（.txt / .md）を選んでください。`);
  const bytes = await toBytes(input);
  if (!bytes.length) throw new Error(`「${name}」は中身が空です。`);
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`「${name}」は大きすぎます（200MBまで）。`);
  if (['.docx', '.xlsx', '.xlsm', '.pptx'].includes(extension)) {
    if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error(`「${name}」はパスワード付きか古い形式のため読み込めません。パスワードを外し、新しい形式で保存し直してください。`);
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error(`「${name}」は壊れているか、拡張子と中身が合っていません。`);
  }
  switch (extension) {
    case '.pdf': return loadPdf(bytes, name);
    case '.docx': return loadDocx(bytes, name);
    case '.xlsx': case '.xlsm': return loadXlsx(bytes, name, extension.slice(1));
    case '.pptx': return loadPptx(bytes, name);
    case '.csv': case '.tsv': return loadDelimited(bytes, name, extension.slice(1));
    default: return loadText(bytes, name, extension.slice(1));
  }
}
/** 貼り付けた文章を NormalizedDocument にする。 */
export async function loadPastedText(text, title = '貼り付けテキスト.txt') {
  const value = clean(text);
  if (!value.trim()) throw new Error('文章が空です。');
  return loadText(new TextEncoder().encode(value), title, 'txt');
}
