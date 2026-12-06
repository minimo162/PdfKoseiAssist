// mini-dom.mjs
//
// 単体テスト用の最小 DOM。CopilotClient.ps1 のページ内JS（共通部品 kosei-dom を含む）を
// 実ブラウザなしで「実際に走らせる」ためのもの。jsdom 等の依存を持ち込まない。
//
// 対応範囲（テストのフィクスチャに必要な分だけ）:
//   - HTML 断片の解析（属性・空要素・テキスト・コメント。実体参照は &amp; &lt; &gt; &quot; &#39; のみ）
//   - querySelector(All) / matches / closest / contains
//     セレクタ: 型・*・#id・.class・[attr] [attr=v] [attr^=v] [attr*=v] [attr$=v]（i フラグ可）・
//               :not(...)・:first-child、子孫（空白）・子（>）結合子、カンマ区切り
//   - innerText / textContent / value / disabled / readOnly / isContentEditable / title / id / getAttributeNames / outerHTML
//   - getBoundingClientRect（style="display:none" / visibility:hidden の要素と祖先は 0×0）
//   - click()（data-onclick は無し。テスト側で el.onclick を差し込む）
// 未対応のセレクタは SyntaxError を投げる（実ブラウザと同じく、呼び出し側の try/catch で吸収される）。

const VOID = new Set(['input', 'br', 'img', 'meta', 'hr', 'link', 'source', 'wbr', 'area', 'base', 'col', 'embed', 'param', 'track']);

const decode = s => String(s)
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// ---------------------------------------------------------------------------
// セレクタ
// ---------------------------------------------------------------------------
function splitTopLevel(text, sep) {
  const out = []; let depth = 0, quote = '', cur = '';
  for (const ch of text) {
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map(s => s.trim()).filter(s => s.length);
}

function parseCompound(src) {
  const parts = { tag: '', ids: [], classes: [], attrs: [], nots: [], firstChild: false };
  let i = 0;
  const ident = () => { const m = /^(?:\\.|[\w -￿-])+/.exec(src.slice(i)); if (!m) throw new SyntaxError('bad selector: ' + src); i += m[0].length; return m[0].replace(/\\(.)/g, '$1'); };
  if (src[i] === '*') { parts.tag = '*'; i++; }
  else if (/[A-Za-z]/.test(src[i] || '')) parts.tag = ident().toLowerCase();
  while (i < src.length) {
    const ch = src[i];
    if (ch === '#') { i++; parts.ids.push(ident()); }
    else if (ch === '.') { i++; parts.classes.push(ident()); }
    else if (ch === '[') {
      const end = (() => { let q = '', j = i + 1; for (; j < src.length; j++) { const c = src[j]; if (q) { if (c === q) q = ''; continue; } if (c === '"' || c === "'") { q = c; continue; } if (c === ']') return j; } throw new SyntaxError('bad attr: ' + src); })();
      const body = src.slice(i + 1, end).trim(); i = end + 1;
      const m = /^([\w:-]+)\s*(?:([\^*$|~]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?\s*(i|s)?$/i.exec(body);
      if (!m) throw new SyntaxError('bad attr: ' + body);
      parts.attrs.push({ name: m[1].toLowerCase(), op: m[2] || '', value: m[3] ?? m[4] ?? m[5] ?? '', ci: (m[6] || '').toLowerCase() === 'i' });
    } else if (ch === ':') {
      if (src.startsWith(':not(', i)) {
        let depth = 0, j = i + 4;
        for (; j < src.length; j++) { if (src[j] === '(') depth++; else if (src[j] === ')') { depth--; if (depth === 0) break; } }
        const inner = src.slice(i + 5, j); i = j + 1;
        parts.nots.push(parseList(inner));
      } else if (src.startsWith(':first-child', i)) { parts.firstChild = true; i += ':first-child'.length; }
      else throw new SyntaxError('unsupported pseudo: ' + src.slice(i));
    } else throw new SyntaxError('bad selector: ' + src);
  }
  return parts;
}

function parseComplex(src) {
  // 結合子で分割: 右から左へ照合するため [{compound, combinator}] の列にする。
  const tokens = []; let cur = '', depth = 0, quote = '';
  const flush = () => { if (cur.trim()) tokens.push({ type: 'c', text: cur.trim() }); cur = ''; };
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (depth === 0 && (ch === '>' || ch === '+' || ch === '~')) { flush(); tokens.push({ type: 'op', op: ch }); continue; }
    if (depth === 0 && /\s/.test(ch)) { flush(); if (tokens.length && tokens[tokens.length - 1].type === 'c') tokens.push({ type: 'op', op: ' ' }); continue; }
    cur += ch;
  }
  flush();
  while (tokens.length && tokens[tokens.length - 1].type === 'op') tokens.pop();
  const seq = []; let op = '';
  for (const t of tokens) {
    if (t.type === 'op') { if (t.op === '+' || t.op === '~') throw new SyntaxError('unsupported combinator'); op = (op === '>' ? '>' : t.op); continue; }
    seq.push({ compound: parseCompound(t.text), combinator: seq.length ? (op || ' ') : '' }); op = '';
  }
  if (!seq.length) throw new SyntaxError('empty selector');
  return seq;
}

function parseList(src) { return splitTopLevel(src, ',').map(parseComplex); }

const cache = new Map();
function compile(sel) {
  if (!cache.has(sel)) { try { cache.set(sel, parseList(String(sel))); } catch (e) { cache.set(sel, e); } }
  const v = cache.get(sel);
  if (v instanceof Error) throw new SyntaxError(v.message);
  return v;
}

function matchCompound(el, c) {
  if (!el || el.nodeType !== 1) return false;
  if (c.tag && c.tag !== '*' && el.localName !== c.tag) return false;
  for (const id of c.ids) if (el.getAttribute('id') !== id) return false;
  if (c.classes.length) { const cls = new Set(String(el.getAttribute('class') || '').split(/\s+/).filter(Boolean)); for (const k of c.classes) if (!cls.has(k)) return false; }
  for (const a of c.attrs) {
    if (!el.hasAttribute(a.name)) return false;
    if (!a.op) continue;
    let v = String(el.getAttribute(a.name)), w = a.value;
    if (a.ci) { v = v.toLowerCase(); w = w.toLowerCase(); }
    if (a.op === '=' && v !== w) return false;
    if (a.op === '^=' && !(w && v.startsWith(w))) return false;
    if (a.op === '*=' && !(w && v.includes(w))) return false;
    if (a.op === '$=' && !(w && v.endsWith(w))) return false;
    if (a.op === '~=' && !v.split(/\s+/).includes(w)) return false;
    if (a.op === '|=' && !(v === w || v.startsWith(w + '-'))) return false;
  }
  if (c.firstChild && (!el.parentNode || el.parentNode.children[0] !== el)) return false;
  for (const list of c.nots) if (matchList(el, list)) return false;
  return true;
}

function matchComplex(el, seq, idx = seq.length - 1) {
  if (!matchCompound(el, seq[idx].compound)) return false;
  if (idx === 0) return true;
  const comb = seq[idx].combinator;
  if (comb === '>') return matchComplex(el.parentElement, seq, idx - 1);
  for (let p = el.parentElement; p; p = p.parentElement) if (matchComplex(p, seq, idx - 1)) return true;
  return false;
}

function matchList(el, list) { return list.some(seq => matchComplex(el, seq)); }

// ---------------------------------------------------------------------------
// ノード
// ---------------------------------------------------------------------------
class MiniNode {
  constructor(doc) { this.ownerDocument = doc; this.parentNode = null; this.childNodes = []; }
  get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
  get children() { return this.childNodes.filter(n => n.nodeType === 1); }
  appendChild(n) { if (n.parentNode) n.parentNode.removeChild(n); n.parentNode = this; this.childNodes.push(n); return n; }
  removeChild(n) { const i = this.childNodes.indexOf(n); if (i >= 0) this.childNodes.splice(i, 1); n.parentNode = null; return n; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.data : n.textContent).join(''); }
  set textContent(v) { this.childNodes = []; if (v !== '') this.appendChild(new MiniText(this.ownerDocument, String(v))); }
  contains(n) { for (let x = n; x; x = x.parentNode) if (x === this) return true; return false; }
  *descendants() { for (const c of this.childNodes) { if (c.nodeType === 1) { yield c; yield* c.descendants(); } } }
  querySelectorAll(sel) { const list = compile(sel); const out = []; for (const e of this.descendants()) if (matchList(e, list)) out.push(e); return out; }
  querySelector(sel) { const list = compile(sel); for (const e of this.descendants()) if (matchList(e, list)) return e; return null; }
  getElementById(id) { return this.querySelector('#' + String(id).replace(/([^\w-])/g, '\\$1')); }
}

class MiniText extends MiniNode {
  constructor(doc, data) { super(doc); this.nodeType = 3; this.data = data; }
  get textContent() { return this.data; }
}

class MiniElement extends MiniNode {
  constructor(doc, tag) { super(doc); this.nodeType = 1; this.localName = tag.toLowerCase(); this.tagName = tag.toUpperCase(); this.attrs = new Map(); this.shadowRoot = null; this.clicks = 0; this.onclick = null; this._value = null; }
  getAttribute(n) { n = String(n).toLowerCase(); return this.attrs.has(n) ? this.attrs.get(n) : null; }
  setAttribute(n, v) { this.attrs.set(String(n).toLowerCase(), String(v)); }
  removeAttribute(n) { this.attrs.delete(String(n).toLowerCase()); }
  hasAttribute(n) { return this.attrs.has(String(n).toLowerCase()); }
  getAttributeNames() { return Array.from(this.attrs.keys()); }
  get outerHTML() {
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const attrs = Array.from(this.attrs, ([k, v]) => ` ${k}="${esc(v)}"`).join('');
    if (VOID.has(this.localName)) return `<${this.localName}${attrs}>`;
    const inner = this.childNodes.map(n => n.nodeType === 3 ? esc(n.data) : n.outerHTML).join('');
    return `<${this.localName}${attrs}>${inner}</${this.localName}>`;
  }
  get id() { return this.getAttribute('id') || ''; }
  get className() { return this.getAttribute('class') || ''; }
  get title() { return this.getAttribute('title') || ''; }
  get disabled() { return /^(button|input|textarea|select|fieldset|option)$/.test(this.localName) && this.hasAttribute('disabled'); }
  get readOnly() { return /^(input|textarea)$/.test(this.localName) && this.hasAttribute('readonly'); }
  get value() { if (this._value !== null) return this._value; if (this.localName === 'textarea') return this.textContent; return this.getAttribute('value') || ''; }
  set value(v) { this._value = String(v); }
  get isContentEditable() {
    for (let e = this; e && e.nodeType === 1; e = e.parentElement) {
      if (!e.hasAttribute('contenteditable')) continue;
      const v = String(e.getAttribute('contenteditable')).toLowerCase();
      return v === '' || v === 'true' || v === 'plaintext-only';
    }
    return false;
  }
  get innerText() { return this.textContent.replace(/[ \t\r\n]+/g, ' ').trim(); }
  get contentDocument() { return null; }
  matches(sel) { return matchList(this, compile(sel)); }
  closest(sel) { const list = compile(sel); for (let e = this; e && e.nodeType === 1; e = e.parentElement) if (matchList(e, list)) return e; return null; }
  _style() { const out = {}; for (const part of String(this.getAttribute('style') || '').split(';')) { const m = /^\s*([\w-]+)\s*:\s*(.*?)\s*$/.exec(part); if (m) out[m[1].toLowerCase()] = m[2].toLowerCase(); } return out; }
  getBoundingClientRect() {
    for (let e = this; e && e.nodeType === 1; e = e.parentElement) { if (e._style().display === 'none' || e.hasAttribute('hidden')) return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }; }
    return { x: 10, y: 10, width: 100, height: 24, top: 10, left: 10, right: 110, bottom: 34 };
  }
  click() { this.clicks++; this.ownerDocument.clickLog.push(this); if (typeof this.onclick === 'function') this.onclick.call(this); }
  focus() { this.ownerDocument.activeElement = this; }
  dispatchEvent() { return true; }
}

class MiniDocument extends MiniNode {
  constructor({ url = 'https://example.invalid/', title = '' } = {}) {
    super(null);
    this.ownerDocument = this; this.nodeType = 9; this.title = title; this.visibilityState = 'visible'; this.clickLog = []; this.activeElement = null;
    const doc = this;
    this.defaultView = {
      innerWidth: 1280, innerHeight: 900,
      getComputedStyle(e) {
        let display = '', visibility = 'visible';
        for (let x = e; x && x.nodeType === 1; x = x.parentElement) { const st = x._style(); if (x === e && st.display) display = st.display; if (st.display === 'none' || x.hasAttribute('hidden')) display = 'none'; if (st.visibility === 'hidden') visibility = 'hidden'; }
        return { display: display || 'block', visibility };
      }
    };
    this.documentElement = new MiniElement(doc, 'html');
    this.appendChild(this.documentElement);
    this.body = new MiniElement(doc, 'body');
    this.documentElement.appendChild(this.body);
    this.setUrl(url);
  }
  setUrl(url) { this.location = new URL(url); }
  createElement(tag) { return new MiniElement(this, tag); }
}

// HTML 断片を body の中身として解析する。
export function parseHtmlInto(doc, parent, html) {
  const stack = [parent];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([A-Za-z][\w-]*)\s*>|<([A-Za-z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi;
  let m;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[1]) { const tag = m[1].toLowerCase(); for (let i = stack.length - 1; i > 0; i--) { if (stack[i].localName === tag) { stack.length = i; break; } } continue; }
    if (m[2]) {
      const el = doc.createElement(m[2]);
      const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g; let a;
      while ((a = attrRe.exec(m[3] || ''))) el.setAttribute(a[1], decode(a[2] ?? a[3] ?? a[4] ?? ''));
      top.appendChild(el);
      if (!m[4] && !VOID.has(el.localName)) stack.push(el);
      continue;
    }
    if (m[5] !== undefined) { const text = decode(m[5]); if (text.trim()) top.appendChild(new MiniText(doc, text)); }
  }
  return parent;
}

export function createDocument({ url, title = '', html = '' } = {}) {
  const doc = new MiniDocument({ url, title });
  parseHtmlInto(doc, doc.body, html);
  return doc;
}

// ページ内JS（式）を、この文書を document / location とする独立したコンテキストで評価する。
export function makeContext(doc, extra = {}) {
  return {
    document: doc,
    location: {
      get href() { return doc.location.href; }, get origin() { return doc.location.origin; }, get pathname() { return doc.location.pathname; },
      get search() { return doc.location.search; }, get hostname() { return doc.location.hostname; }
    },
    URLSearchParams, URL, KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init || {}); } },
    setTimeout, clearTimeout, console,
    ...extra
  };
}
