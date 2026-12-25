// 文書校正アシスト — 紙面ビューアと指摘リスト、レポートの書き出し。
//
// createReviewKit と reportMain は、アプリの画面で使うほか、関数の中身を文字列にして
// 出力レポートにも埋め込む。そのため外側の変数を参照しない（引数と自分の中だけで完結させる）。

export function createReviewKit() {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICONS = {
    caret: 'M3 12.5 8 4l5 8.5',
    check: 'm3 8.5 3.2 3.2L13 4.8',
    prev: 'M10 3 5 8l5 5',
    next: 'm6 3 5 5-5 5',
    minus: 'M3.5 8h9',
    plus: 'M8 3.5v9M3.5 8h9',
    fit: 'M2.5 5V3h11v2M2.5 11v2h11v-2M5 8h6M5 8l1.6-1.6M5 8l1.6 1.6M11 8 9.4 6.4M11 8 9.4 9.6',
    copy: 'M5.5 5.5V3h7.5v7.5h-2.5M3 5.5h7.5V13H3z',
    close: 'm4 4 8 8M12 4l-8 8',
    search: 'M7 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8Zm3 7 3.2 3.2',
    side: 'M2.5 3h11v10h-11zM8 3v10',
    down: 'm4 6 4 4 4-4',
  };

  // ---- DOM の小道具 -------------------------------------------------------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key === 'data') { for (const [k, v] of Object.entries(value)) if (v !== undefined && v !== null) el.dataset[k] = v; }
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else if (key === 'style') el.style.cssText = value;
      else el.setAttribute(key, value === true ? '' : value);
    }
    append(el, kids);
    return el;
  }
  function append(el, kids) {
    for (const kid of kids.flat(3)) if (kid !== undefined && kid !== null && kid !== false) el.append(kid);
    return el;
  }
  function icon(name) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', ICONS[name] || '');
    svg.append(path);
    return svg;
  }
  const num = value => Number(value || 0).toLocaleString('ja-JP');
  const isDone = f => f.review_status === 'resolved' || f.review_status === 'ignored';
  const isHigh = f => f.severity === 'high';
  const sevClass = f => (isDone(f) ? 'is-done' : isHigh(f) ? 'is-high' : 'is-check');

  // 依頼文の中の呼び名が文に残っていても、利用者の言葉で見せる。
  function plain(value) {
    const text = String(value === undefined || value === null ? '' : value);
    if (!/[\u3040-\u30ff\u3400-\u9fff]/.test(text)) return text;
    return text
      .replace(/(?<![A-Za-z0-9_])REF(?:ERENCE)?(?:\d+)?(?:_CANDIDATE)?(?![A-Za-z0-9_])/g, '日本語の原文')
      .replace(/(?<![A-Za-z0-9_])TARGET(?:_CONTEXT)?(?![A-Za-z0-9_])/g, 'チェック対象');
  }
  function unitWord(doc) {
    const kind = String((doc && doc.unitKind) || '').toLowerCase();
    const format = String((doc && doc.format) || '').toLowerCase();
    if (/slide/.test(kind) || format === 'pptx') return 'スライド';
    if (/sheet/.test(kind) || ['xlsx', 'xlsm', 'csv', 'tsv'].includes(format)) return 'シート';
    if (/section/.test(kind)) return 'セクション';
    return 'ページ';
  }
  function placeOf(f) {
    if (f.location_label) return String(f.location_label);
    if (f.cell_address) return String(f.cell_address);
    return f.page ? 'P.' + f.page : '文書全体';
  }
  function refPlaceOf(f) {
    if (f.reference_location_label) return String(f.reference_location_label);
    return f.reference_page ? 'P.' + f.reference_page : '';
  }
  const GROUPS = [['numeric', '数値・日付'], ['source', '原文整合'], ['text', '文章・表現'], ['term', '用語・構成']];
  function groupOf(f) {
    const key = [f.group, f.category, f.category_label].map(v => String(v || '').toLowerCase()).join(' ');
    const own = String(f.group || '').toLowerCase();
    const pick = text => {
      if (/reference|alignment|translation|source|omission|consistency_ref|原文|訳/.test(text)) return 'source';
      if (/numer|number|date|table|total|unit|amount|数値|日付|計算|合計|曜日|単位/.test(text)) return 'numeric';
      if (/term|struct|notation|用語|構成|表記|番号/.test(text)) return 'term';
      if (/text|language|grammar|expression|logic|style|文|表現|論理/.test(text)) return 'text';
      return '';
    };
    return pick(own) || pick(key) || 'text';
  }

  // ---- 引用文の照合 -------------------------------------------------------
  function foldChar(c) {
    if (/\s|[\u00ad\u200b-\u200f\u2060\ufeff]/.test(c)) return '';
    if (/[‐‑‒–—―−]/.test(c)) return '-';
    if (/[‘’‚′`]/.test(c)) return "'";
    if (/[“”„″]/.test(c)) return '"';
    return c;
  }
  // NFKC で戻らない部首補助の字形（doc-loaders の RADICAL_VARIANTS と同じ対応。このまま文字列にして埋め込むのでここに持つ）。
  const RADICAL_VARIANTS = Object.fromEntries([...'⺜日⺝月⺠民⻄西⻆角⻑長⻘青⻝食⻣骨⻤鬼⻨麦⻩黄⻫斉⻭歯⻯竜⻲亀'.matchAll(/(.)(.)/gu)].map(m => [m[1], m[2]]));
  function fold(text, loose) {
    let out = '';
    const map = [];
    for (let i = 0; i < text.length;) {
      const ch = String.fromCodePoint(text.codePointAt(i));
      for (const raw of (RADICAL_VARIANTS[ch] || ch.normalize('NFKC')).toLowerCase()) {
        const c = foldChar(raw);
        if (!c || (loose && /[\p{P}\p{S}]/u.test(c))) continue;
        for (let k = 0; k < c.length; k++) map.push(i);
        out += c;
      }
      i += ch.length;
    }
    return { out, map };
  }
  function needles(quote) {
    const full = String(quote || '').trim();
    if (!full) return [];
    const parts = full.split(/…+|\.{3,}|⋯|\r?\n|\s[|｜]\s|\t/).map(s => s.trim()).filter(s => s.length >= 4 && s !== full);
    parts.sort((a, b) => b.length - a.length);
    const longest = parts[0] || full;
    const head = longest.length > 36 ? [longest.slice(0, 28)] : [];
    return [...new Set([full, ...parts.slice(0, 4), ...head])];
  }
  // holders: { text } の配列。もっとも確かな一致から順に、最初に見つかった場所を返す。
  function findQuote(holders, quote) {
    for (const needle of needles(quote)) {
      for (const loose of [false, true]) {
        const q = fold(needle, loose).out;
        if (q.length < (loose ? 4 : 1)) continue;
        const slot = loose ? 'looseIndex' : 'strictIndex';
        for (const holder of holders) {
          const index = holder[slot] || (holder[slot] = fold(String(holder.text || ''), loose));
          const at = index.out.indexOf(q);
          if (at < 0) continue;
          const last = index.map[at + q.length - 1];
          const width = holder.text.codePointAt(last) > 0xffff ? 2 : 1;
          return { holder, start: index.map[at], end: last + width };
        }
      }
    }
    return null;
  }

  // ---- PDF の文字位置 -----------------------------------------------------
  const pdfTextCache = new WeakMap();
  async function pdfPageText(pdf, pageNo) {
    let pages = pdfTextCache.get(pdf);
    if (!pages) pdfTextCache.set(pdf, pages = new Map());
    if (!pages.has(pageNo)) {
      pages.set(pageNo, (async () => {
        const page = await pdf.getPage(pageNo);
        const content = await page.getTextContent();
        let text = '';
        const owner = [];
        content.items.forEach((item, n) => {
          const str = item.str || '';
          for (let k = 0; k < str.length; k++) owner.push([n, k]);
          text += str;
          if (item.hasEOL) { text += '\n'; owner.push(null); }
        });
        return { text, owner, items: content.items, styles: content.styles || {} };
      })());
    }
    return pages.get(pageNo);
  }
  function glyphWeight(ch) {
    if (/[\u2e80-\u9fff\uf900-\ufaff！-｠　-\u30ff]/.test(ch)) return 1;
    if (/[A-ZＭWM%@]/.test(ch)) return 0.68;
    if (/[0-9]/.test(ch)) return 0.55;
    if (/[\s.,:;'|ilIjt!()]/.test(ch)) return 0.28;
    return 0.5;
  }
  function itemSpan(str, from, to) {
    let total = 0, a = 0, b = 0;
    for (let i = 0; i < str.length; i++) {
      const w = glyphWeight(str[i]);
      if (i < from) a += w;
      if (i < to) b += w;
      total += w;
    }
    return total ? [a / total, b / total] : [0, 1];
  }
  // 引用文の位置を PDF 座標の矩形 [x1,y1,x2,y2] の並びで返す。見つからなければ空。
  async function locateInPdf(pdf, pageNo, quote) {
    if (!pdf || !quote || pageNo < 1 || pageNo > pdf.numPages) return [];
    const page = await pdfPageText(pdf, pageNo);
    const hit = findQuote([page], quote);
    if (!hit) return [];
    const runs = [];
    for (let i = hit.start; i < hit.end; i++) {
      const own = page.owner[i];
      if (!own) continue;
      const last = runs[runs.length - 1];
      if (last && last.item === own[0]) last.to = own[1] + 1;
      else runs.push({ item: own[0], from: own[1], to: own[1] + 1 });
    }
    const boxes = [];
    for (const run of runs) {
      const item = page.items[run.item];
      if (!item.str.slice(run.from, run.to).trim()) continue;
      const [a, b, c, d, e, f] = item.transform;
      const across = Math.hypot(a, b) || 1, up = Math.hypot(c, d) || across;
      const vertical = !!(page.styles[item.fontName] && page.styles[item.fontName].vertical);
      const [s0, s1] = itemSpan(item.str, run.from, run.to);
      let corners;
      if (vertical) {
        const len = item.height || up * item.str.length, vx = c / up, vy = d / up, ux = a / across, uy = b / across;
        corners = [[-0.5, s0], [0.5, s1]].map(([side, along]) => [e + ux * side * up - vx * along * len, f + uy * side * up - vy * along * len]);
      } else {
        const len = item.width, ux = a / across, uy = b / across, vx = c / up, vy = d / up;
        corners = [[s0, -0.22], [s1, 0.92]].map(([along, high]) => [e + ux * along * len + vx * high * up, f + uy * along * len + vy * high * up]);
      }
      const box = [
        Math.min(corners[0][0], corners[1][0]), Math.min(corners[0][1], corners[1][1]),
        Math.max(corners[0][0], corners[1][0]), Math.max(corners[0][1], corners[1][1]),
      ];
      const prev = boxes[boxes.length - 1];
      const height = box[3] - box[1];
      if (prev && Math.abs(prev[1] - box[1]) < height * 0.5 && Math.abs(prev[3] - box[3]) < height * 0.5 && box[0] - prev[2] < height * 2 && box[0] >= prev[0] - 1) {
        prev[2] = Math.max(prev[2], box[2]); prev[1] = Math.min(prev[1], box[1]); prev[3] = Math.max(prev[3], box[3]);
      } else boxes.push(box);
    }
    return boxes;
  }

  // ---- 変更箇所の比較 -----------------------------------------------------
  function diffTokens(before, after) {
    const cut = s => String(s).match(/[A-Za-z0-9]+(?:[.,'’][A-Za-z0-9]+)*|\s+|[\s\S]/gu) || [];
    const a = cut(before), b = cut(after);
    if (!a.length || !b.length || a.length * b.length > 250000) return null;
    const w = b.length + 1, table = new Uint16Array((a.length + 1) * w);
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
      table[i * w + j] = a[i] === b[j] ? table[(i + 1) * w + j + 1] + 1 : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    }
    const left = [], right = [];
    let i = 0, j = 0, same = 0;
    const push = (list, text, changed) => {
      const last = list[list.length - 1];
      if (last && last.changed === changed) last.text += text; else list.push({ text, changed });
    };
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { push(left, a[i], false); push(right, b[j], false); same += a[i].trim().length; i++; j++; }
      else if (j >= b.length || (i < a.length && table[(i + 1) * w + j] >= table[i * w + j + 1])) push(left, a[i++], true);
      else push(right, b[j++], true);
    }
    const size = String(before).replace(/\s/g, '').length + String(after).replace(/\s/g, '').length;
    return size && (2 * same) / size >= 0.4 ? { left, right } : null;
  }
  const paint = (parts, tag) => parts.map(p => (p.changed && p.text.trim() ? h(tag, { text: p.text }) : p.text));

  // ---- セル番地 -----------------------------------------------------------
  function columnName(n) {
    let s = '';
    while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = (n - 1 - r) / 26; }
    return s;
  }
  function parseCell(value) {
    const m = String(value || '').match(/^(?:'?(.+?)'?!)?\$?([A-Z]{1,3})\$?(\d+)/i);
    if (!m) return null;
    let col = 0;
    for (const ch of m[2].toUpperCase()) col = col * 26 + ch.charCodeAt(0) - 64;
    return { sheet: m[1] || '', col, row: Number(m[3]), name: m[2].toUpperCase() + m[3] };
  }

  // ---- 紙面ビューア -------------------------------------------------------
  // options: { getPdf(doc) → pdf.js の文書, onPick(id), label }
  function createViewer(options) {
    const caption = h('div', { class: 'viewer-caption' });
    const scroll = h('div', { class: 'viewer-scroll', tabindex: '0', role: 'region', 'aria-label': options.label });
    const note = h('div', { class: 'viewer-note', role: 'status', hidden: true });
    const place = h('span', { class: 'pill-place' });
    const nav = h('span', { class: 'pill-group' },
      h('button', { type: 'button', class: 'pill-btn', 'aria-label': '前へ', onclick: () => step(-1) }, icon('prev')), place,
      h('button', { type: 'button', class: 'pill-btn', 'aria-label': '次へ', onclick: () => step(1) }, icon('next')));
    const zoomText = h('span', { class: 'pill-zoom', text: '幅' });
    // 紙面の上には何も重ねない。知らせと操作は、紙面の下の専用の帯に置く。
    const bar = h('div', { class: 'viewer-bar', data: { ready: '0' } }, nav, h('span', { class: 'pill-group' },
      h('button', { type: 'button', class: 'pill-btn', 'aria-label': '縮小', onclick: () => setZoom(-1) }, icon('minus')), zoomText,
      h('button', { type: 'button', class: 'pill-btn', 'aria-label': '拡大', onclick: () => setZoom(1) }, icon('plus')),
      h('button', { type: 'button', class: 'pill-btn', 'aria-label': '幅に合わせる', title: '幅に合わせる', onclick: () => setZoom(0) }, icon('fit'))));
    const element = h('section', { class: 'viewer', 'aria-label': options.label }, caption, h('div', { class: 'viewer-body' }, scroll), note, bar);

    let view = null, current = null, marks = [], activeId = '', zoom = 0, token = 0, lastWidth = 0, queued = null, chosen = 0;
    const STEPS = [0.5, 0.67, 0.8, 0.9, 1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];

    function say(text) { note.textContent = text || ''; note.hidden = !text; }
    function scrollTo(top, near) {
      const calm = matchMedia('(prefers-reduced-motion: reduce)').matches;
      const far = Math.abs(scroll.scrollTop - top) > scroll.clientHeight * 3;
      scroll.scrollTo({ top: Math.max(0, top), left: near === undefined ? scroll.scrollLeft : Math.max(0, near), behavior: calm || far ? 'auto' : 'smooth' });
    }
    function topOf(el) { return el.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop; }
    function leftOf(el) { return el.getBoundingClientRect().left - scroll.getBoundingClientRect().left + scroll.scrollLeft; }
    function reveal(el) {
      const top = topOf(el), left = leftOf(el), wide = el.getBoundingClientRect().width;
      const inView = left >= scroll.scrollLeft && left + Math.min(wide, 80) <= scroll.scrollLeft + scroll.clientWidth;
      scrollTo(top - scroll.clientHeight * 0.36, inView ? undefined : left - 80);
    }
    function setZoom(direction) {
      if (!view) return;
      if (!direction) zoom = 0;
      else {
        const now = view.scale();
        zoom = direction > 0 ? (STEPS.find(s => s > now + 0.01) || 3) : ([...STEPS].reverse().find(s => s < now - 0.01) || 0.5);
      }
      view.relayout();
      zoomText.textContent = zoom ? Math.round(view.scale() * 100) + '%' : '幅';
    }
    // 短い文書では、送った先が紙面の上端まで来ない。手で動かすまでは、選んだ番号をそのまま示す。
    function step(delta) {
      if (!view || view.count < 2) return;
      chosen = Math.min(view.count, Math.max(1, (chosen || view.at()) + delta));
      view.go(chosen);
      updatePlace();
    }
    for (const name of ['wheel', 'pointerdown', 'touchmove', 'keydown']) scroll.addEventListener(name, () => { chosen = 0; }, { passive: true });
    function updatePlace() {
      if (!view) return;
      nav.hidden = view.count < 2;
      place.textContent = (chosen || view.at()) + ' / ' + view.count;
    }
    function markAttrs(m) { return (m.id === activeId ? 'is-active ' : '') + m.tone; }

    // PDF: 見えているページだけを描く。
    async function pdfView(doc, mine) {
      const pdf = await options.getPdf(doc);
      if (mine !== token) return null;
      const pages = [];
      const first = await pdf.getPage(1);
      for (let from = 0; from < pdf.numPages; from += 24) {
        const batch = [];
        for (let i = from; i < Math.min(from + 24, pdf.numPages); i++) batch.push(i === 0 || pdf.numPages > 600 ? first : pdf.getPage(i + 1));
        for (const page of await Promise.all(batch)) {
          const size = page.getViewport({ scale: 1 });
          pages.push({ w: size.width, h: size.height, drawn: 0, task: null, boxes: new Map() });
        }
      }
      if (mine !== token) return null;
      const imageOnly = new Set((doc.units || []).filter(u => u.isImageOnly).map(u => Number(u.unitNumber)));
      const stack = h('div', { class: 'pdf-stack' });
      pages.forEach((rec, i) => {
        rec.sheet = h('div', { class: 'pdf-canvas' });
        rec.marks = h('div', { class: 'pdf-marks' });
        rec.el = h('div', { class: 'pdf-page', data: { unit: i + 1 }, 'aria-label': (i + 1) + 'ページ' }, rec.sheet, rec.marks,
          imageOnly.has(i + 1) ? h('p', { class: 'page-flag', text: '画像のページです。文字を読み取れないため、このページは検査していません。' }) : null);
        stack.append(rec.el);
      });
      scroll.replaceChildren(stack);
      const widest = Math.max(...pages.map(p => p.w));
      const fitScale = () => Math.min(2.2, Math.max(0.3, (scroll.clientWidth - 40) / widest));
      const scale = () => zoom || fitScale();
      function size() {
        const s = scale();
        for (const rec of pages) { rec.el.style.width = Math.round(rec.w * s) + 'px'; rec.el.style.height = Math.round(rec.h * s) + 'px'; }
      }
      const visible = new Set();
      const watch = new IntersectionObserver(entries => {
        for (const entry of entries) {
          const i = Number(entry.target.dataset.unit) - 1;
          if (entry.isIntersecting) { visible.add(i); draw(i); } else { visible.delete(i); }
        }
        if (visible.size) for (const rec of pages) {
          const i = pages.indexOf(rec);
          if (rec.drawn && !visible.has(i) && Math.min(...[...visible].map(v => Math.abs(v - i))) > 8) { rec.sheet.replaceChildren(); rec.drawn = 0; }
        }
      }, { root: scroll, rootMargin: '500px 0px' });
      async function draw(i) {
        const rec = pages[i], s = scale();
        drawMarks(i);
        if (rec.drawn === s || rec.wants === s) return;
        rec.wants = s;
        if (rec.task) { try { rec.task.cancel(); } catch {} }
        try {
          const page = await pdf.getPage(i + 1);
          if (mine !== token || rec.wants !== s) return;
          let ratio = Math.min(window.devicePixelRatio || 1, 2);
          ratio = Math.min(ratio, Math.sqrt(16e6 / (rec.w * rec.h * s * s)));
          const viewport = page.getViewport({ scale: s * ratio });
          const canvas = h('canvas', { width: Math.ceil(viewport.width), height: Math.ceil(viewport.height) });
          rec.task = page.render({ canvas, canvasContext: canvas.getContext('2d', { alpha: false }), viewport });
          await rec.task.promise;
          if (rec.wants !== s) return;
          rec.sheet.replaceChildren(canvas);
          rec.drawn = s;
        } catch (error) {
          if (!/cancel/i.test(String((error && (error.name + error.message)) || ''))) console.error(error);
        } finally { if (rec.wants === s) { rec.wants = 0; rec.task = null; } }
      }
      async function boxesFor(i, mark) {
        const rec = pages[i];
        if (!rec.boxes.has(mark.quote)) {
          rec.boxes.set(mark.quote, (async () => {
            const page = await pdf.getPage(i + 1), viewport = page.getViewport({ scale: 1 });
            return (await locateInPdf(pdf, i + 1, mark.quote)).map(b => {
              const [x1, y1] = viewport.convertToViewportPoint(b[0], b[1]), [x2, y2] = viewport.convertToViewportPoint(b[2], b[3]);
              return [Math.min(x1, x2) / viewport.width, Math.min(y1, y2) / viewport.height, Math.max(x1, x2) / viewport.width, Math.max(y1, y2) / viewport.height];
            });
          })().catch(() => []));
        }
        return rec.boxes.get(mark.quote);
      }
      async function drawMarks(i) {
        const rec = pages[i], run = rec.markRun = (rec.markRun || 0) + 1;
        const own = marks.filter(m => m.unit === i + 1 && m.quote);
        const found = await Promise.all(own.map(m => boxesFor(i, m)));
        if (run !== rec.markRun) return;
        const nodes = [];
        own.forEach((m, n) => {
          if (!found[n].length) return;
          const pct = v => (v * 100).toFixed(3) + '%';
          for (const [x1, y1, x2, y2] of found[n]) nodes.push(h('button', { type: 'button', tabindex: '-1', class: 'pdf-mark ' + markAttrs(m), data: { mark: m.id }, 'aria-label': m.title, title: m.title,
            style: `left:${pct(x1)};top:${pct(y1)};width:${pct(x2 - x1)};height:${pct(y2 - y1)}`, onclick: () => options.onPick(m.id) }));
          const top = Math.min(...found[n].map(b => b[1])), bottom = Math.max(...found[n].map(b => b[3]));
          nodes.push(h('i', { class: 'pdf-rule ' + markAttrs(m), style: `top:${pct(top)};height:${pct(bottom - top)}` }));
        });
        rec.marks.replaceChildren(...nodes);
      }
      size();
      pages.forEach(rec => watch.observe(rec.el));
      return {
        count: pages.length, scale,
        at() {
          const mid = scroll.scrollTop + scroll.clientHeight * 0.4;
          let best = 1;
          pages.forEach((rec, i) => { if (rec.el.offsetTop <= mid) best = i + 1; });
          return best;
        },
        go(n) { scrollTo(topOf(pages[n - 1].el) - 12); },
        relayout() {
          const at = this.at(), rec = pages[at - 1], within = (scroll.scrollTop - rec.el.offsetTop) / rec.el.clientHeight;
          size();
          scroll.scrollTop = rec.el.offsetTop + within * rec.el.clientHeight;
          for (const i of visible) draw(i);
        },
        decorate() { pages.forEach((rec, i) => { if (visible.has(i)) drawMarks(i); }); },
        async focus(m) {
          const i = Math.min(pages.length, Math.max(1, m.unit || 1)) - 1;
          const boxes = m.quote ? await boxesFor(i, m) : [];
          if (mine !== token || activeId !== m.id) return;
          const rec = pages[i];
          if (boxes.length) {
            const left = rec.el.offsetLeft + boxes[0][0] * rec.el.clientWidth;
            const seen = left > scroll.scrollLeft && left < scroll.scrollLeft + scroll.clientWidth - 60;
            scrollTo(topOf(rec.el) + boxes[0][1] * rec.el.clientHeight - scroll.clientHeight * 0.36, seen ? undefined : left - 60);
            say('');
          } else {
            scrollTo(topOf(rec.el) - 12);
            say(m.quote ? `文字の位置を特定できなかったため、${i + 1}ページ全体を表示しています` : '');
          }
        },
        destroy() { watch.disconnect(); pages.forEach(rec => { if (rec.task) try { rec.task.cancel(); } catch {} }); },
      };
    }

    // 表の1つを描く。結合セルと欠けたセルに耐える。
    function tableEl(unit, block, targets, before) {
      const rows = (block.table && block.table.rows) || [];
      const isNumber = cell => Number.isFinite(cell.numericValue) && cell.numericValue !== null;
      const body = h('tbody');
      rows.forEach((row, r) => {
        const cells = (row || []).filter(Boolean);
        const head = r === 0 && cells.length > 1 && !cells.some(isNumber);
        const line = { unit: unit.unitNumber, block: block.blockId, text: cells.map(c => c.text || '').join(' '), rowOnly: true };
        const tr = h('tr');
        line.el = tr;
        for (const cell of cells) {
          const td = h(head ? 'th' : 'td', { class: isNumber(cell) ? 'is-number' : '', colspan: cell.colSpan > 1 ? cell.colSpan : null, rowspan: cell.rowSpan > 1 ? cell.rowSpan : null, text: cell.text || '' });
          tr.append(td);
          targets.push({ el: td, unit: unit.unitNumber, block: block.blockId, addr: (parseCell(cell.address) || {}).name, text: cell.text || '' });
        }
        targets.push(line);
        body.append(tr);
      });
      return h('figure', { class: 'doc-table' }, block.table.title && block.table.title !== before ? h('figcaption', { text: block.table.title }) : null, h('div', { class: 'doc-table-scroll' }, h('table', null, body)));
    }
    function blockEl(unit, block, targets, before) {
      if (block.table && (block.table.rows || []).length) return tableEl(unit, block, targets, before);
      const text = String(block.text || '');
      if (!text.trim()) return null;
      const type = String(block.type || '').toLowerCase();
      let tag = 'p', cls = 'doc-p';
      if (/^(?:heading|title)/.test(type)) { const level = Math.min(4, Math.max(1, Number(block.headingLevel) || 2)); tag = 'h' + Math.min(6, level + 2); cls = 'doc-h doc-h' + level; }
      else if (/list|bullet/.test(type)) { tag = 'div'; cls = 'doc-li' + (/^\s*(?:[-–—*+・●○■◆•‣▪]|[（(]?[0-9０-９a-zA-Zア-ンｱ-ﾝ①-⑳]{1,3}[.)）．、])/.test(text) ? ' has-sign' : ''); }
      else if (/^(?:header|footer|footnote|endnote)/.test(type)) cls = 'doc-note';
      else if (/code|pre/.test(type)) { tag = 'pre'; cls = 'doc-pre'; }
      const el = h(tag, { class: cls, text });
      targets.push({ el, unit: unit.unitNumber, block: block.blockId, text });
      return el;
    }
    function unitBlocks(unit) {
      if ((unit.blocks || []).length) return unit.blocks;
      return String(unit.plainText || '').split(/\n{2,}/).filter(s => s.trim()).map((text, i) => ({ blockId: 'plain-' + i, type: 'paragraph', text }));
    }
    function resolve(m, targets) {
      if (m.cell) {
        const cell = parseCell(m.cell);
        const hit = cell && targets.find(t => t.addr === cell.name && (!m.unit || t.unit === m.unit));
        if (hit) return { target: hit };
      }
      const same = targets.filter(t => t.unit === m.unit);
      const lists = [m.block ? targets.filter(t => t.block === m.block) : [], same, targets.length < 6000 ? targets : []];
      if (m.quote) for (const list of lists) {
        const found = findQuote(list.filter(t => !t.rowOnly), m.quote) || findQuote(list.filter(t => t.rowOnly), m.quote);
        if (found) return found.holder.rowOnly ? { target: found.holder } : { target: found.holder, start: found.start, end: found.end };
      }
      return lists[0].length ? { target: lists[0][0] } : null;
    }

    // Word・テキスト・スライド: 文書の構造をそのまま紙面に組む。
    function flowView(doc) {
      const targets = [], units = doc.units || [], slides = unitWord(doc) === 'スライド';
      const holder = h('div', { class: slides ? 'slide-stack' : 'paper-sheet' });
      const heads = units.map((unit, i) => {
        const main = [], notes = [];
        let before = '';
        for (const block of unitBlocks(unit)) {
          const el = blockEl(unit, block, targets, before);
          before = block.table ? '' : String(block.text || '');
          if (el) (slides && /note/.test(String(block.type || '').toLowerCase()) ? notes : main).push(el);
        }
        const flag = unit.isImageOnly || !main.length
          ? h('p', { class: 'page-flag', text: unit.isImageOnly ? '画像だけのため、文字を読み取れませんでした。' : '文字はありません。' }) : null;
        const label = unit.unitLabel || (slides ? 'スライド ' : 'P.') + (unit.unitNumber || i + 1);
        const el = slides
          ? h('section', { class: 'slide' }, h('span', { class: 'slide-no', text: label }), h('div', { class: 'slide-face' }, main, flag), notes.length ? h('div', { class: 'slide-notes' }, h('span', { class: 'slide-notes-label', text: '発表者ノート' }), notes) : null)
          : h('section', { class: 'paper-unit' }, units.length > 1 ? h('span', { class: 'paper-unit-label', text: label }) : null, main, flag);
        holder.append(el);
        return el;
      });
      scroll.replaceChildren(holder);
      let touched = [], places = new Map();
      const api = {
        count: Math.max(1, units.length),
        scale: () => zoom || 1,
        at() {
          const line = scroll.getBoundingClientRect().top + scroll.clientHeight * 0.4;
          let best = 1;
          heads.forEach((el, i) => { if (el.getBoundingClientRect().top <= line) best = i + 1; });
          return best;
        },
        go(n) { if (heads[n - 1]) scrollTo(topOf(heads[n - 1]) - 16); },
        relayout() { holder.style.setProperty('--zoom', String(zoom || 1)); },
        decorate() {
          for (const t of touched) { if (!t.rowOnly) t.el.textContent = t.text; t.el.classList.remove('has-mark', 'is-high', 'is-check', 'is-done', 'is-active', 'is-whole'); }
          touched = [];
          const byTarget = new Map();
          for (const m of marks) {
            if (!places.has(m.key)) places.set(m.key, resolve(m, targets));
            const hit = places.get(m.key);
            if (!hit) continue;
            if (!byTarget.has(hit.target)) byTarget.set(hit.target, []);
            byTarget.get(hit.target).push({ m, start: hit.start, end: hit.end });
          }
          for (const [target, list] of byTarget) {
            touched.push(target);
            const lead = list.find(x => x.m.id === activeId) || list.find(x => x.m.tone === 'is-high') || list.find(x => x.m.tone !== 'is-done') || list[0];
            target.el.classList.add('has-mark', ...markAttrs(lead.m).trim().split(' '));
            if (target.rowOnly) continue;
            const ranged = list.filter(x => x.start !== undefined).sort((a, b) => (b.m.id === activeId) - (a.m.id === activeId) || a.start - b.start);
            if (!ranged.length) { target.el.classList.add('is-whole'); continue; }
            const kept = [];
            for (const x of ranged) if (!kept.some(k => x.start < k.end && k.start < x.end)) kept.push(x);
            kept.sort((a, b) => a.start - b.start);
            const nodes = [];
            let pos = 0;
            for (const x of kept) {
              nodes.push(target.text.slice(pos, x.start), h('mark', { class: 'doc-mark ' + markAttrs(x.m), data: { mark: x.m.id }, title: x.m.title, text: target.text.slice(x.start, x.end), onclick: () => options.onPick(x.m.id) }));
              pos = x.end;
            }
            nodes.push(target.text.slice(pos));
            target.el.replaceChildren(...nodes);
          }
        },
        focus(m) {
          const hit = places.get(m.key);
          if (hit) { say(''); reveal(hit.target.el.querySelector('.is-active') || hit.target.el); }
          else { if (m.unit) api.go(Math.min(heads.length, m.unit)); say(m.quote ? '該当する文字の位置を特定できませんでした' : ''); }
        },
        destroy() {},
      };
      api.relayout();
      return api;
    }

    // Excel・CSV: シートごとの表。行が多いときは続きを足していく。
    function sheetView(doc) {
      const units = doc.units || [], CHUNK = 300;
      const sheets = units.map((unit, i) => {
        const rows = new Map(), texts = [], spots = [];
        let maxRow = 0, maxCol = 0, base = 0;
        for (const block of unit.blocks || []) {
          if (!block.table) { if (String(block.text || '').trim()) texts.push(block); continue; }
          (block.table.rows || []).forEach((row, r) => (row || []).forEach((cell, c) => {
            if (!cell) return;
            const at = parseCell(cell.address) || { row: base + r + 1, col: c + 1, name: columnName(c + 1) + (base + r + 1) };
            if (!rows.has(at.row)) rows.set(at.row, new Map());
            rows.get(at.row).set(at.col, { cell, name: at.name });
            maxRow = Math.max(maxRow, at.row + (cell.rowSpan || 1) - 1); maxCol = Math.max(maxCol, at.col + (cell.colSpan || 1) - 1);
            spots.push({ unit: unit.unitNumber, block: block.blockId, addr: at.name, row: at.row, text: String(cell.text || '') });
          }));
          base = maxRow + 1;
        }
        return { unit, rows, texts, spots, maxRow, maxCol, limit: Math.min(maxRow, CHUNK), name: unit.sheetName || unit.unitLabel || 'シート ' + (i + 1) };
      });
      const allSpots = sheets.flatMap(s => s.spots);
      const badge = sheets.map(() => h('span', { class: 'tab-count' }));
      const tabs = sheets.map((s, i) => h('button', { type: 'button', class: 'sheet-tab', role: 'tab', onclick: () => { selected = ''; show(i); } }, s.name, badge[i]));
      const cellName = h('strong', { class: 'cell-name' }), cellText = h('span', { class: 'cell-text' }), cellFormula = h('code', { class: 'cell-formula' });
      const info = h('div', { class: 'cell-bar', 'aria-live': 'polite' }, cellName, cellText, cellFormula);
      const grid = h('div', { class: 'grid-wrap' });
      scroll.replaceChildren(h('div', { class: 'grid-head' }, h('div', { class: 'sheet-tabs', role: 'tablist', 'aria-label': 'シート' }, tabs), info), grid);
      let at = 0, cells = new Map(), selected = '';
      const places = new Map();

      function describe(name, cell) {
        cellName.textContent = name || '';
        cellText.textContent = cell ? String(cell.text || '（空のセル）') : 'セルを選ぶと、値と数式を表示します';
        const formula = cell && String(cell.formula || '');
        cellFormula.textContent = cell ? (formula ? (formula.startsWith('=') ? formula : '=' + formula) : '数式なし（直接入力）') : '';
      }
      function rowEl(sheet, r, covered) {
        const tr = h('tr', null, h('th', { class: 'grid-row', scope: 'row', text: String(r) }));
        const row = sheet.rows.get(r);
        for (let c = 1; c <= sheet.maxCol; c++) {
          if (covered.has(r + ':' + c)) continue;
          const hit = row && row.get(c);
          if (!hit) { tr.append(h('td')); continue; }
          const { cell, name } = hit;
          const rs = Math.max(1, cell.rowSpan || 1), cs = Math.max(1, cell.colSpan || 1);
          for (let y = 0; y < rs; y++) for (let x = 0; x < cs; x++) if (x || y) covered.add((r + y) + ':' + (c + x));
          const td = h('td', { class: Number.isFinite(cell.numericValue) && cell.numericValue !== null ? 'is-number' : '', rowspan: rs > 1 ? rs : null, colspan: cs > 1 ? cs : null, data: { cell: name }, text: cell.text || '', title: String(cell.text || '').length > 24 ? cell.text : null });
          cells.set(name, { td, cell });
          tr.append(td);
        }
        return tr;
      }
      function show(i) {
        at = Math.min(sheets.length - 1, Math.max(0, i));
        const sheet = sheets[at];
        if (!sheet) { grid.replaceChildren(h('p', { class: 'page-flag', text: '表示できるシートがありません。' })); return; }
        tabs.forEach((tab, n) => tab.setAttribute('aria-selected', String(n === at)));
        cells = new Map();
        const covered = new Set(), body = h('tbody');
        for (let r = 1; r <= sheet.limit; r++) body.append(rowEl(sheet, r, covered));
        const head = h('tr', null, h('th', { class: 'grid-corner' }));
        for (let c = 1; c <= sheet.maxCol; c++) head.append(h('th', { class: 'grid-col', scope: 'col', text: columnName(c) }));
        const more = sheet.limit < sheet.maxRow ? h('button', { type: 'button', class: 'btn btn-plain grid-more', text: `続きの行を表示（${num(sheet.limit)} / ${num(sheet.maxRow)} 行）`, onclick: () => { sheet.limit = Math.min(sheet.maxRow, sheet.limit + CHUNK); show(at); } }) : null;
        grid.replaceChildren(...[
          sheet.maxRow ? h('table', { class: 'grid' }, h('thead', null, head), body) : h('p', { class: 'page-flag', text: 'このシートに表はありません。' }), more,
          sheet.texts.length ? h('div', { class: 'grid-texts' }, sheet.texts.map(b => h('p', { text: b.text }))) : null].filter(Boolean));
        describe(selected, selected && (cells.get(selected) || {}).cell);
        paintCells();
        updatePlace();
      }
      function spotOf(m) {
        if (!places.has(m.key)) {
          const cell = parseCell(m.cell);
          const home = cell && cell.sheet ? sheets.findIndex(s => s.name === cell.sheet) : -1;
          const unit = home >= 0 ? sheets[home].unit.unitNumber : m.unit;
          places.set(m.key, resolve({ ...m, unit }, allSpots));
        }
        const hit = places.get(m.key);
        return hit && hit.target;
      }
      function paintCells() {
        const count = new Map();
        for (const { td } of cells.values()) td.classList.remove('has-mark', 'is-high', 'is-check', 'is-done', 'is-active');
        for (const m of [...marks].sort((a, b) => (a.id === activeId) - (b.id === activeId))) {
          const spot = spotOf(m);
          if (!spot) continue;
          if (m.tone !== 'is-done') count.set(spot.unit, (count.get(spot.unit) || 0) + 1);
          const hit = sheets[at] && spot.unit === sheets[at].unit.unitNumber && cells.get(spot.addr);
          if (!hit) continue;
          hit.td.classList.remove('is-high', 'is-check', 'is-done');
          hit.td.classList.add('has-mark', ...markAttrs(m).trim().split(' '));
          hit.td.dataset.mark = m.id;
        }
        sheets.forEach((s, i) => { const n = count.get(s.unit.unitNumber) || 0; badge[i].textContent = n ? String(n) : ''; });
        if (selected && cells.has(selected)) cells.get(selected).td.classList.add('is-active');
      }
      grid.addEventListener('click', event => {
        const td = event.target.closest('td[data-cell]');
        if (!td) return;
        selected = td.dataset.cell;
        describe(selected, cells.get(selected).cell);
        paintCells();
        if (td.classList.contains('has-mark')) options.onPick(td.dataset.mark);
      });
      const api = {
        count: 1, scale: () => zoom || 1, at: () => at + 1, go: n => show(n - 1),
        relayout() { grid.style.setProperty('--zoom', String(zoom || 1)); },
        decorate: paintCells,
        focus(m) {
          const spot = spotOf(m);
          if (!spot) { say('該当するセルを特定できませんでした'); if (m.unit) show(sheets.findIndex(s => s.unit.unitNumber === m.unit)); return; }
          say('');
          const i = sheets.findIndex(s => s.unit.unitNumber === spot.unit);
          selected = spot.addr;
          if (spot.row > sheets[i].limit) sheets[i].limit = Math.min(sheets[i].maxRow, spot.row + 50);
          if (i !== at || !cells.has(spot.addr)) show(i); else { describe(selected, cells.get(selected).cell); paintCells(); }
          if (cells.has(spot.addr)) reveal(cells.get(spot.addr).td);
        },
        destroy() {},
      };
      api.relayout();
      show(0);
      return api;
    }

    let scrollFrame = 0;
    scroll.addEventListener('scroll', () => { if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; updatePlace(); }); }, { passive: true });
    const resize = new ResizeObserver(() => {
      const width = scroll.clientWidth;
      if (!width || Math.abs(width - lastWidth) < 2) return;
      lastWidth = width;
      if (view) { view.relayout(); updatePlace(); }
    });
    resize.observe(scroll);

    async function setDocument(doc) {
      if (current === doc) return;
      const mine = ++token;
      if (view) view.destroy();
      view = null; current = doc; zoom = 0; zoomText.textContent = '幅';
      say(''); bar.dataset.ready = '0'; chosen = 0; scroll.scrollTop = 0; scroll.scrollLeft = 0;
      if (!doc) { scroll.replaceChildren(); return; }
      const format = String(doc.format || '').toLowerCase();
      scroll.replaceChildren(h('p', { class: 'viewer-wait', text: '紙面を開いています…' }));
      try {
        if (format === 'pdf') {
          try { view = await pdfView(doc, mine); }
          catch (error) {
            console.error(error);
            if (mine !== token) return;
            if (!(doc.units || []).some(u => (u.blocks || []).length || u.plainText)) throw error;
            view = flowView(doc);
            say('PDF の紙面を表示できないため、読み取った文字を表示しています');
          }
        } else view = unitWord(doc) === 'シート' ? sheetView(doc) : flowView(doc);
      } catch (error) {
        console.error(error);
        if (mine === token) scroll.replaceChildren(h('p', { class: 'viewer-wait', text: 'この文書の紙面を表示できませんでした。指摘の一覧はそのまま使えます。' }));
        return;
      }
      if (mine !== token || !view) return;
      bar.dataset.ready = '1';
      view.decorate(); updatePlace();
      if (queued) { const id = queued; queued = null; focus(id); }
    }
    function setMarks(next) { marks = next; if (view) view.decorate(); }
    function focus(id) {
      activeId = id || ''; chosen = 0;
      if (!view) { queued = id; return; }
      view.decorate();
      const m = marks.find(x => x.id === id);
      if (m) view.focus(m); else say('');
    }
    return {
      element, caption, setDocument, setMarks, focus,
      get document() { return current; },
      destroy() { token++; if (view) view.destroy(); resize.disconnect(); element.remove(); },
    };
  }

  // ---- 進み具合と検査範囲の帯 ---------------------------------------------
  function coverageText(cov, doc) {
    if (!cov) return '';
    const total = Number(cov.totalUnits || (doc && doc.unitCount) || 0), word = unitWord(doc);
    const parts = [];
    if (word === 'セクション' && total <= 1 && Number(cov.checkedUnitsAi) > 0 && !cov.isPartial) parts.push('全文を検査済');
    else if (Number(cov.checkedUnitsAi) > 0) parts.push(`${num(cov.checkedUnitsAi)} / ${num(total)} ${word}検査済`);
    else if (word === 'セクション' && total <= 1 && Number(cov.checkedUnitsLocal) > 0) parts.push('数値・表記は全文を検査済');
    else if (Number(cov.checkedUnitsLocal) > 0) parts.push(`数値・表記は ${num(cov.checkedUnitsLocal)} / ${num(total)} ${word}検査済`);
    if (Number(cov.tablesChecked) > 0) parts.push(`表 ${num(cov.tablesChecked)} 件検算済`);
    return parts.join(' ・ ');
  }
  const uncheckedText = item => {
    const label = item.label || (item.unitNumber ? 'P.' + item.unitNumber : '一部の範囲');
    return item.reason && !String(label).includes(item.reason) ? `${label}（${item.reason}）` : String(label);
  };
  function createRibbon(options) {
    const steps = h('ol', { class: 'steps' });
    const text = h('p', { class: 'ribbon-text' });
    const detail = h('p', { class: 'ribbon-detail' });
    const time = h('span', { class: 'ribbon-time' });
    const more = h('button', { type: 'button', class: 'btn btn-plain', 'aria-expanded': 'false', text: '未検査の範囲を見る' });
    const stop = h('button', { type: 'button', class: 'btn btn-line', text: '中断', onclick: () => options.onCancel && options.onCancel() });
    const list = h('div', { class: 'popover ribbon-popover', hidden: true });
    let action = null;
    const act = h('button', { type: 'button', class: 'btn btn-line', hidden: true, onclick: () => action && action.run() });
    const element = h('div', { class: 'ribbon' }, steps, h('div', { class: 'ribbon-main' }, text, detail), time, more, act, stop, list);
    popover(more, list);
    return {
      element,
      update(state) {
        const cov = state.coverage, items = (cov && cov.uncheckedItems) || [];
        const partial = !state.running && (items.length > 0 || (cov && cov.isPartial));
        element.dataset.tone = state.error ? 'error' : state.running ? 'running' : partial ? 'partial' : 'complete';
        const list2 = state.steps || [];
        steps.hidden = !list2.length;
        const key = JSON.stringify(list2);
        if (steps.dataset.key !== key) {
          steps.dataset.key = key;
          steps.replaceChildren(...list2.map(s => h('li', { class: 'step is-' + s.state, title: s.label }, h('span', { class: 'step-mark' }, s.state === 'done' ? icon('check') : null), h('span', { class: 'step-label', text: s.short }))));
        }
        if (state.error) { text.textContent = state.error; detail.textContent = coverageText(cov, state.doc); }
        else if (state.running) { text.textContent = state.text || 'チェックしています'; detail.textContent = state.detail || ''; }
        else if (partial) {
          text.textContent = items.length ? `未検査の範囲があります：${uncheckedText(items[0])}${items.length > 1 ? ` ほか ${num(items.length - 1)} か所` : ''}` : state.text || '一部の範囲は検査していません';
          detail.textContent = coverageText(cov, state.doc);
        } else { text.textContent = state.text || 'すべての範囲を検査しました'; detail.textContent = coverageText(cov, state.doc); }
        text.title = text.textContent;
        time.textContent = state.elapsed || '';
        time.hidden = !state.elapsed;
        stop.hidden = !state.running; stop.disabled = !!state.stopping; stop.textContent = state.stopping ? '中断しています' : '中断';
        action = state.action || null;
        act.hidden = !action; act.textContent = action ? action.label : '';
        more.hidden = !(partial && items.length);
        if (more.hidden && !list.hidden) more.click();
        list.replaceChildren(h('strong', { text: '検査していない範囲' }), h('ul', null, items.map(item => h('li', null, h('b', { text: item.label || 'P.' + item.unitNumber }), ' ', item.reason || ''))));
      },
    };
  }

  // ---- 開閉する小窓（外側クリック・Esc で閉じ、元のボタンへ戻る） ----------
  function popover(button, panel, onOpen) {
    const close = back => {
      if (panel.hidden) return;
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', keys, true);
      if (back) button.focus();
    };
    const outside = event => { if (!panel.contains(event.target) && !button.contains(event.target)) close(false); };
    const keys = event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      const items = [...panel.querySelectorAll('button:not(:disabled)')].filter(b => b.getClientRects().length);
      if (!items.length || !(panel.contains(document.activeElement) || document.activeElement === button)) return;
      event.preventDefault();
      const i = items.indexOf(document.activeElement);
      items[(i + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length].focus();
    };
    button.addEventListener('click', () => {
      if (!panel.hidden) { close(false); return; }
      if (onOpen) onOpen();
      panel.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      document.addEventListener('pointerdown', outside, true);
      document.addEventListener('keydown', keys, true);
    });
    panel.addEventListener('click', event => { if (event.target.closest('button[data-close]')) close(true); });
    return { close };
  }

  // ---- 校正デスク（左に紙面、右に指摘） -----------------------------------
  // options: { getPdf, onStatus(id, status), openStatus, copy(text), savedNote }
  function createDesk(options) {
    const openStatus = options.openStatus || 'open';
    let target = null, references = [], findings = [], coverage = null, running = false, selectedId = '', refDoc = null;
    let statusFilter = 'all', groupFilter = '', term = '', order = 'severity', mode = 'target';
    const cards = new Map(), expanded = new Set();

    const pick = id => select(id, { from: 'paper' });
    const paperA = createViewer({ label: 'チェック対象の紙面', getPdf: options.getPdf, onPick: pick });
    const paperB = createViewer({ label: '日本語原文の紙面', getPdf: options.getPdf, onPick: pick });
    const refSelect = h('select', { class: 'field field-small', 'aria-label': '表示する原文', onchange: () => { refDoc = references[Number(refSelect.value)] || references[0]; showReference(); } });
    const modeButtons = [['target', 'チェック対象'], ['reference', '日本語原文'], ['compare', '並べて比較']].map(([key, label]) => h('button', { type: 'button', data: { mode: key }, 'aria-pressed': 'false', text: label, onclick: () => setMode(key) }));
    const switcher = h('div', { class: 'desk-switch', hidden: true }, h('div', { class: 'segment', role: 'group', 'aria-label': '紙面の表示' }, modeButtons), refSelect);
    const papers = h('div', { class: 'desk-papers' }, paperA.element, paperB.element);

    const count = h('b', { class: 'verdict-count' }), verdictText = h('span', { class: 'verdict-text' }), verdictUnit = h('span', { class: 'verdict-unit' });
    const tally = h('div', { class: 'tally' }), gauge = h('div', { class: 'gauge', 'aria-hidden': 'true' }, h('i', { class: 'is-high' }), h('i', { class: 'is-check' }), h('i', { class: 'is-done' }));
    const verdict = h('header', { class: 'verdict', 'aria-live': 'polite' }, h('p', { class: 'verdict-line' }, verdictText, count, verdictUnit), tally, gauge);
    const STATUS = [['all', 'すべて'], ['open', '未対応のみ'], ['high', '要修正のみ'], ['done', '対応済み・対象外']];
    const statusChips = STATUS.map(([key, label]) => h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', data: { key }, onclick: () => { statusFilter = key; renderList(); } }, h('span', { text: label }), h('b')));
    const groupChips = GROUPS.map(([key, label]) => h('button', { type: 'button', class: 'chip chip-quiet', 'aria-pressed': 'false', data: { key }, onclick: () => { groupFilter = groupFilter === key ? '' : key; renderList(); } }, h('span', { text: label }), h('b')));
    const search = h('input', { type: 'search', class: 'field field-small', placeholder: '指摘を検索', 'aria-label': '指摘を検索', oninput: () => { term = search.value.trim().toLowerCase(); renderList(); } });
    const sort = h('select', { class: 'field field-small', 'aria-label': '並び順', onchange: () => { order = sort.value; renderList(); } }, h('option', { value: 'severity', text: '重要度順' }), h('option', { value: 'place', text: '場所順' }));
    const filters = h('div', { class: 'filters' }, h('div', { class: 'chips', role: 'group', 'aria-label': '状態で絞り込む' }, statusChips), h('div', { class: 'chips', role: 'group', 'aria-label': '観点で絞り込む' }, groupChips), h('div', { class: 'filter-tools' }, search, sort));
    const list = h('div', { class: 'finding-list', tabindex: '-1' });
    const empty = h('div', { class: 'list-empty', hidden: true });
    const listPane = h('section', { class: 'desk-list', 'aria-label': '指摘の一覧' }, verdict, filters, h('div', { class: 'finding-scroll' }, empty, list));
    const scroller = listPane.lastChild;
    const narrowButtons = [['list', '指摘'], ['paper', '紙面']].map(([key, label]) => h('button', { type: 'button', data: { pane: key }, 'aria-pressed': String(key === 'list'), text: label, onclick: () => setPane(key) }));
    const element = h('div', { class: 'desk', data: { mode: 'target', pane: 'list' } }, h('div', { class: 'desk-narrow segment', role: 'group', 'aria-label': '表示する面' }, narrowButtons), h('section', { class: 'desk-paper' }, switcher, papers), listPane);

    function setPane(key) { element.dataset.pane = key; narrowButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pane === key))); if (key === 'paper' && selectedId) focusPapers(); }
    function setMode(key) {
      if (!references.length) key = 'target';
      mode = key;
      element.dataset.mode = key;
      modeButtons.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.mode === key)));
      refSelect.hidden = references.length < 2 || key === 'target';
      if (key !== 'target') showReference();
      if (selectedId) focusPapers();
    }
    const refOf = f => references.find(d => d.fileName === f.reference_file) || (f.reference_quote || f.reference_page ? references[0] : null) || null;
    function marksFor(side) {
      const own = side === 'target' ? findings : findings.filter(f => refOf(f) === refDoc && (f.reference_quote || f.reference_location_label));
      return own.map(f => {
        const quote = side === 'target' ? f.quote : f.reference_quote, label = side === 'target' ? f.location_label : f.reference_location_label;
        const cell = side === 'target' && f.cell_address ? f.cell_address : (/![A-Z$]+\d+/i.test(String(label || '')) ? label : '');
        const unit = Number(side === 'target' ? f.page : f.reference_page) || 0, block = side === 'target' ? f.block_id || '' : '';
        return { id: String(f.id), quote: String(quote || ''), cell, unit, block, tone: sevClass(f), title: plain(f.issue_summary), key: [f.id, unit, block, cell, quote].join('\u0001') };
      });
    }
    function showReference() {
      if (!refDoc) return;
      refSelect.value = String(Math.max(0, references.indexOf(refDoc)));
      paperB.caption.textContent = '日本語原文　' + refDoc.fileName;
      paperB.setMarks(marksFor('reference'));
      paperB.setDocument(refDoc);
    }
    function focusPapers() {
      const f = findings.find(x => String(x.id) === selectedId);
      if (mode !== 'reference') paperA.focus(selectedId);
      if (mode !== 'target' && f) {
        const doc = refOf(f);
        if (doc && doc !== refDoc) { refDoc = doc; showReference(); }
        paperB.focus(doc ? selectedId : '');
      }
    }
    function select(id, from) {
      const old = cards.get(selectedId);
      selectedId = String(id || '');
      if (old) old.el.classList.remove('is-selected');
      const card = cards.get(selectedId);
      if (!card && selectedId && findings.some(f => String(f.id) === selectedId)) { statusFilter = 'all'; groupFilter = ''; term = search.value = ''; renderList(); }
      const now = cards.get(selectedId);
      if (now) {
        now.el.classList.add('is-selected');
        if (from && from.from) {
          const box = now.el.getBoundingClientRect(), room = scroller.getBoundingClientRect();
          if (box.top < room.top || box.bottom > room.bottom) scroller.scrollTop += box.top - room.top - 12;
          if (from.from === 'paper') setPane(element.dataset.pane);
        }
      }
      focusPapers();
    }
    function changeStatus(f, status) {
      const next = f.review_status === status ? openStatus : status;
      const wasSelected = String(f.id) === selectedId;
      const visible = shown();
      const at = visible.indexOf(f);
      f.review_status = next;
      expanded.delete(String(f.id));
      renderList(); syncMarks();
      options.onStatus(String(f.id), next);
      if (wasSelected && isDone(f)) {
        const follow = [...visible.slice(at + 1), ...visible.slice(0, at)].find(x => !isDone(x));
        if (follow) select(follow.id, { from: 'list' });
      }
    }
    async function copyInto(button, text) {
      const label = button.lastChild, before = label.textContent;
      if (button.dataset.busy) return;
      button.dataset.busy = '1';
      try { await options.copy(text); label.textContent = 'コピーしました'; button.classList.add('is-ok'); }
      catch { label.textContent = 'コピーできませんでした'; }
      setTimeout(() => { label.textContent = before; button.classList.remove('is-ok'); delete button.dataset.busy; }, 1500);
    }
    function buildCard(f) {
      const id = String(f.id), done = isDone(f), folded = done && !expanded.has(id);
      const quote = plain(f.quote), suggestion = plain(f.suggestion), action = f.suggestion_kind === 'action';
      const change = quote && suggestion && !action && quote !== suggestion ? diffTokens(quote, suggestion) : null;
      const status = f.review_status === 'resolved' ? '対応済み' : f.review_status === 'ignored' ? '対象外' : isHigh(f) ? '要修正' : '確認推奨';
      const local = !/ai|copilot|model/i.test(String(f.source || ''));
      const head = h('div', { class: 'finding-head' }, h('span', { class: 'place', text: placeOf(f) }), h('span', { class: 'category', text: f.category_label || f.category || '確認' }),
        h('span', { class: 'origin', title: local ? 'このパソコンの中の計算で見つけました' : '文脈を読んで見つけました', text: local ? '検算' : 'AI' }), h('span', { class: 'weight', text: status }));
      const title = h('h3', { class: 'finding-title', text: plain(f.issue_summary) || '内容を確認してください' });
      const el = h('article', { class: `finding ${sevClass(f)}${folded ? ' is-folded' : ''}${id === selectedId ? ' is-selected' : ''}`, tabindex: '0', data: { id }, 'aria-label': `${placeOf(f)} ${plain(f.issue_summary)} ${status}` }, head, title);
      if (folded) el.append(h('button', { type: 'button', class: 'btn btn-plain finding-undo', text: '戻す', 'aria-label': '未対応に戻す', onclick: event => { event.stopPropagation(); changeStatus(f, f.review_status); } }));
      else {
        const refPlace = [f.reference_file, refPlaceOf(f)].filter(Boolean).join(' ');
        append(el, [h('dl', { class: 'pair' },
          quote ? h('div', { class: 'pair-row' }, h('dt', { text: '対象箇所' }), h('dd', { class: 'quote' }, change ? paint(change.left, 'del') : quote)) : null,
          suggestion ? h('div', { class: 'pair-row' }, h('dt', { text: action ? '確認すること' : '修正案' }), h('dd', { class: 'suggestion' }, change ? paint(change.right, 'ins') : suggestion)) : null,
          f.reference_quote ? h('div', { class: 'pair-row pair-ref' }, h('dt', { text: '原文' }), h('dd', null, h('span', { class: 'quote', text: f.reference_quote }), refPlace ? h('span', { class: 'from', text: '（' + refPlace + '）' }) : null,
            references.length ? h('button', { type: 'button', class: 'link', text: '並べて見る', onclick: event => { event.stopPropagation(); selectedId = id; setPane('paper'); setMode('compare'); select(id); } }) : null)) : null),
          f.reason && plain(f.reason) !== plain(f.issue_summary) ? h('p', { class: 'reason', text: plain(f.reason) }) : null,
          h('div', { class: 'finding-actions' },
            f.suggestion ? h('button', { type: 'button', class: 'btn btn-line', onclick: event => { event.stopPropagation(); copyInto(event.currentTarget, String(f.suggestion)); } }, icon('copy'), h('span', { text: action ? '確認内容をコピー' : '修正案をコピー' })) : null,
            h('button', { type: 'button', class: 'btn btn-plain only-narrow', text: '紙面で見る', onclick: event => { event.stopPropagation(); select(id); setPane('paper'); } }),
            h('span', { class: 'spacer' }),
            h('button', { type: 'button', class: 'btn btn-done', 'aria-pressed': String(f.review_status === 'resolved'), onclick: event => { event.stopPropagation(); changeStatus(f, 'resolved'); } }, icon('check'), h('span', { text: '対応済み' })),
            h('button', { type: 'button', class: 'btn btn-plain', 'aria-pressed': String(f.review_status === 'ignored'), text: '対象外', onclick: event => { event.stopPropagation(); changeStatus(f, 'ignored'); } }))]);
      }
      el.addEventListener('click', event => {
        if (String(window.getSelection() || '') && !event.target.closest('button')) return;
        if (done) { if (expanded.has(id) && !event.target.closest('.pair,.reason')) expanded.delete(id); else expanded.add(id); selectedId = id; renderList(); }
        select(id);
      });
      return el;
    }
    const orderKey = f => [Number(f.page) || 9999, String(f.cell_address || '')];
    function shown() {
      const own = findings.filter(f => {
        if (statusFilter === 'open' && isDone(f)) return false;
        if (statusFilter === 'high' && (isDone(f) || !isHigh(f))) return false;
        if (statusFilter === 'done' && !isDone(f)) return false;
        if (groupFilter && groupOf(f) !== groupFilter) return false;
        if (term && ![f.issue_summary, f.quote, f.suggestion, f.reason, f.reference_quote, f.category_label, placeOf(f)].join('\n').toLowerCase().includes(term)) return false;
        return true;
      });
      const rank = new Map(findings.map((f, i) => [f, i]));
      return own.sort((a, b) => {
        if (order === 'severity' && isHigh(a) !== isHigh(b)) return isHigh(a) ? -1 : 1;
        const [pa, ca] = orderKey(a), [pb, cb] = orderKey(b);
        return pa - pb || ca.localeCompare(cb, 'en', { numeric: true }) || rank.get(a) - rank.get(b);
      });
    }
    function renderList() {
      const open = findings.filter(f => !isDone(f)), high = open.filter(isHigh).length, done = findings.length - open.length;
      const partial = coverage && (coverage.isPartial || (coverage.uncheckedItems || []).length > 0);
      // 結論
      verdict.dataset.state = open.length ? 'open' : findings.length ? 'cleared' : running ? 'running' : partial ? 'partial' : 'clean';
      count.textContent = open.length ? num(open.length) : '';
      verdictUnit.textContent = open.length ? '件' : '';
      verdictText.textContent = open.length ? '要確認' : findings.length ? (running ? 'ここまでの指摘はすべて確認済みです' : 'すべての指摘を確認しました')
        : running ? 'ここまでの検算で指摘はありません' : partial && !Number(coverage.checkedUnitsLocal) && !Number(coverage.checkedUnitsAi) ? 'まだチェックできていません' : partial ? '検査した範囲では、指摘は見つかりませんでした' : '指摘事項は見つかりませんでした';
      const facts = coverage ? `全 ${num(coverage.totalUnits || (target && target.unitCount))} ${unitWord(target)}${coverage.tablesChecked ? ` ・ 表 ${num(coverage.tablesChecked)} 件検算済` : ''}` : '';
      tally.replaceChildren(...(open.length
        ? [h('span', { class: 'tally-item is-high' }, '要修正 ', h('b', { text: num(high) })), h('span', { class: 'tally-item is-check' }, '確認推奨 ', h('b', { text: num(open.length - high) })), done ? h('span', { class: 'tally-item is-done' }, '済み ', h('b', { text: num(done) })) : null]
        : [h('span', { class: 'tally-note', text: findings.length ? `${num(findings.length)} 件中 ${num(done)} 件` : running ? '続きを調べています' : partial ? '検査していない範囲が残っています' : facts })]).filter(Boolean));
      const share = n => (findings.length ? (n / findings.length) * 100 : 0) + '%';
      [high, open.length - high, done].forEach((n, i) => { gauge.children[i].style.width = share(n); });
      const totals = { all: findings.length, open: open.length, high, done };
      statusChips.forEach(chip => { const n = totals[chip.dataset.key]; chip.lastChild.textContent = num(n); chip.setAttribute('aria-pressed', String(statusFilter === chip.dataset.key)); });
      groupChips.forEach(chip => { const n = findings.filter(f => groupOf(f) === chip.dataset.key).length; chip.lastChild.textContent = n ? num(n) : ''; chip.disabled = !n && groupFilter !== chip.dataset.key; chip.hidden = chip.dataset.key === 'source' && chip.disabled && !references.length; chip.setAttribute('aria-pressed', String(groupFilter === chip.dataset.key)); });

      // 一覧。変わっていない項目は作り直さず、読んでいる位置を動かさない。
      const rows = shown(), keep = new Set(rows.map(f => String(f.id)));
      const anchor = [...list.children].find(el => keep.has(el.dataset.id) && el.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top);
      const anchorId = anchor && anchor.dataset.id, anchorTop = anchor && anchor.getBoundingClientRect().top;
      const focusId = list.contains(document.activeElement) ? document.activeElement.closest('.finding')?.dataset.id : '';
      const els = rows.map(f => {
        const id = String(f.id), sign = JSON.stringify([f, expanded.has(id), references.length]);
        let card = cards.get(id);
        if (!card || card.sign !== sign) cards.set(id, card = { sign, el: buildCard(f) });
        card.el.classList.toggle('is-selected', id === selectedId);
        return card.el;
      });
      for (const id of [...cards.keys()]) if (!keep.has(id)) cards.delete(id);
      els.forEach((el, i) => { if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null); });
      while (list.children.length > els.length) list.lastChild.remove();
      if (anchorId && cards.has(anchorId) && (scroller.scrollTop > 0 || selectedId || listPane.matches(':hover'))) scroller.scrollTop += cards.get(anchorId).el.getBoundingClientRect().top - anchorTop;
      if (focusId && cards.has(focusId) && !list.contains(document.activeElement)) cards.get(focusId).el.focus({ preventScroll: true });

      empty.hidden = rows.length > 0;
      if (!rows.length) {
        if (findings.length) empty.replaceChildren(h('p', { text: '条件に合う指摘はありません。' }), h('button', { type: 'button', class: 'btn btn-line', text: '絞り込みを解除', onclick: () => { statusFilter = 'all'; groupFilter = ''; term = search.value = ''; renderList(); } }));
        else if (running) empty.replaceChildren(h('p', { text: '見つかった指摘は、調べ終えた分からここに並びます。' }));
        else if (partial) empty.replaceChildren(h('p', { text: '検査していない範囲があるため、文書全体に問題がないとは言えません。上の案内から範囲を確かめてください。' }));
        else empty.replaceChildren(h('p', { text: '提出前に、固有名詞と最終の数字だけはご自身の目でも確かめてください。' }));
      }
    }
    function syncMarks() { paperA.setMarks(marksFor('target')); if (mode !== 'target') paperB.setMarks(marksFor('reference')); }
    function move(delta) {
      const rows = shown();
      if (!rows.length) return;
      const i = rows.findIndex(f => String(f.id) === selectedId);
      const next = rows[i < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, i + delta))];
      select(next.id, { from: 'keys' });
      const card = cards.get(String(next.id));
      if (card) card.el.focus({ preventScroll: true });
    }
    function onKey(event) {
      if (event.altKey || event.ctrlKey || event.metaKey || !element.getClientRects().length) return;
      if (event.target.closest && event.target.closest('input,textarea,select,dialog,.popover')) return;
      const key = event.key, inList = list.contains(event.target);
      if (key === 'j' || key === 'J' || key === 'ArrowRight' || (inList && key === 'ArrowDown')) { event.preventDefault(); move(1); }
      else if (key === 'k' || key === 'K' || key === 'ArrowLeft' || (inList && key === 'ArrowUp')) { event.preventDefault(); move(-1); }
      else if ((key === 'x' || key === 'X') && selectedId) { const f = findings.find(x => String(x.id) === selectedId); if (f) changeStatus(f, isDone(f) ? f.review_status : 'resolved'); }
      else if ((key === 'r' || key === 'R') && references.length) setMode(mode === 'target' ? 'reference' : 'target');
      else if (key === 'Enter' && event.target.classList && event.target.classList.contains('finding')) event.target.click();
    }
    document.addEventListener('keydown', onKey);

    return {
      element, select, setMode,
      setDocuments(next) {
        const nextTarget = next.target || null, nextRefs = next.references || [];
        const changed = nextTarget !== target;
        target = nextTarget; references = nextRefs;
        if (!references.includes(refDoc)) refDoc = references[0] || null;
        switcher.hidden = !references.length;
        refSelect.replaceChildren(...references.map((d, i) => h('option', { value: String(i), text: d.fileName })));
        paperA.caption.textContent = target ? 'チェック対象　' + target.fileName : '';
        if (changed) { selectedId = ''; statusFilter = 'all'; groupFilter = ''; term = search.value = ''; expanded.clear(); }
        paperA.setDocument(target);
        setMode(references.length ? mode : 'target');
        renderList();
      },
      setFindings(next) {
        findings = (next || []).map(f => ({ ...f }));
        if (selectedId && !findings.some(f => String(f.id) === selectedId)) selectedId = '';
        renderList(); syncMarks();
      },
      setProgress(next) { coverage = next.coverage || null; running = !!next.running; renderList(); },
      destroy() { document.removeEventListener('keydown', onKey); paperA.destroy(); paperB.destroy(); element.remove(); },
    };
  }

  return { h, icon, num, plain, isDone, isHigh, placeOf, refPlaceOf, groupOf, unitWord, coverageText, uncheckedText, findQuote, locateInPdf, diffTokens, parseCell, columnName, popover, createViewer, createRibbon, createDesk };
}

// ======================================================================
// 出力レポートの画面側（この関数もレポートの HTML に埋め込む）
// ======================================================================
export function reportMain(createKit) {
  const kit = createKit();
  const { h } = kit;
  const read = id => JSON.parse(document.getElementById(id).textContent);
  const DATA = read('report-data'), DOCS = read('report-documents');
  const key = 'kosei-report:' + DATA.exported_at;
  const given = new URLSearchParams(location.search).get('t') || '', token = /^[0-9a-f]{32}$/.test(given) ? given : '';
  const served = location.protocol === 'http:' && !!token;
  const statuses = {};
  for (const f of DATA.findings) if (kit.isDone(f)) statuses[f.id] = f.review_status;
  let writable = served, superseded = false, timer = 0, misses = 0;

  function bytesOf(chunks) {
    const parts = (chunks || []).map(chunk => Uint8Array.from(atob(chunk), c => c.charCodeAt(0)));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }
  const pdfs = new Map();
  let library = null;
  function loadLibrary() {
    if (!library) library = (async () => {
      const parts = window.__PDF_KOSEI_PDFJS__;
      if (!parts) throw new Error('PDF の表示部品がありません');
      const url = b64 => URL.createObjectURL(new Blob([bytesOf(b64)], { type: 'text/javascript' }));
      for (const proto of [Map.prototype, WeakMap.prototype]) if (!proto.getOrInsertComputed) Object.defineProperty(proto, 'getOrInsertComputed', { configurable: true, writable: true, value(k, make) { if (!this.has(k)) this.set(k, make(k)); return this.get(k); } });
      const lib = await import(url(parts.lib));
      lib.GlobalWorkerOptions.workerSrc = url(parts.worker);
      return lib;
    })();
    return library;
  }
  class BundledData {
    async fetch({ kind, filename }) {
      const packed = kind === 'cMapUrl' && window.__PDF_KOSEI_PDFJS__.cmaps[filename];
      if (!packed) throw new Error('同梱していない表示データです: ' + filename);
      return bytesOf([packed]);
    }
  }
  function getPdf(doc) {
    if (!pdfs.has(doc.id)) pdfs.set(doc.id, (async () => {
      const lib = await loadLibrary();
      const data = bytesOf(window[doc.pdfGlobal]);
      if (!data.length) throw new Error('PDF の中身がありません');
      return lib.getDocument({ data, BinaryDataFactory: BundledData, cMapUrl: 'bundled/', cMapPacked: true, useWorkerFetch: false, useSystemFonts: true }).promise;
    })());
    return pdfs.get(doc.id);
  }

  const note = h('span', { class: 'report-note', role: 'status' });
  const desk = kit.createDesk({
    getPdf,
    copy: text => navigator.clipboard.writeText(text),
    onStatus(id, status) {
      if (status === 'resolved' || status === 'ignored') statuses[id] = status; else delete statuses[id];
      save();
    },
  });
  const ribbon = kit.createRibbon({});
  const actions = h('div', { class: 'topbar-actions' }, note);
  if (DOCS.target && DOCS.target.pdfGlobal) actions.append(h('button', { type: 'button', class: 'btn btn-plain', text: '元の PDF を開く', onclick: () => window.open(URL.createObjectURL(new Blob([bytesOf(window[DOCS.target.pdfGlobal])], { type: 'application/pdf' })), '_blank') }));
  actions.append(h('button', { type: 'button', class: 'btn btn-line', text: '印刷', onclick: () => window.print() }));
  const day = new Date(DATA.exported_at).toLocaleString('ja-JP', { dateStyle: 'medium', timeStyle: 'short' });
  document.getElementById('report-app').append(
    h('header', { class: 'topbar' }, h('div', { class: 'brand' }, document.getElementById('brand-mark').content.cloneNode(true), h('h1', { class: 'brand-name', text: '指摘レポート' })),
      h('div', { class: 'topbar-doc' }, h('strong', { text: DATA.file_name, title: DATA.file_name }), h('span', { text: day + ' 時点' + (DATA.reference_file_names.length ? ' ・ 原文 ' + DATA.reference_file_names.join('、') : '') })), actions),
    ribbon.element, desk.element);

  const merged = () => DATA.findings.map(f => ({ ...f, review_status: statuses[f.id] || 'open' }));
  ribbon.update({ running: false, coverage: DATA.coverage, doc: DOCS.target });
  desk.setProgress({ coverage: DATA.coverage, running: false });
  desk.setDocuments(DOCS);
  desk.setFindings(merged());

  // 確認の印。結果フォルダから開いたときは 確認状況.json、そうでないときはこのブラウザに残す。
  function say(text) { note.textContent = text; note.title = text; }
  function local() { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } }
  function adopt(state) {
    if (!state) return false;
    for (const id of Object.keys(statuses)) delete statuses[id];
    if (state.statuses) Object.assign(statuses, state.statuses);
    else for (const id of state.done || []) statuses[id] = 'resolved';
    return true;
  }
  const snapshot = () => ({ exported_at: DATA.exported_at, done: Object.keys(statuses).filter(id => statuses[id] === 'resolved'), statuses, updated_at: new Date().toISOString() });
  function push(keepalive) {
    timer = 0;
    return fetch('/__report-state', { method: 'PUT', keepalive: keepalive === true, headers: { 'Content-Type': 'application/json', 'X-Report-Token': token }, body: JSON.stringify(snapshot()) })
      .then(res => { if (!res.ok) throw new Error('HTTP ' + res.status); say(''); })
      .catch(() => say('印をファイルに保存できませんでした。このブラウザには残っています'));
  }
  function save() {
    try { localStorage.setItem(key, JSON.stringify(snapshot())); } catch {}
    if (!writable) return;
    clearTimeout(timer);
    timer = setTimeout(push, 300);
  }
  (async () => {
    let state = null;
    if (served) {
      try {
        const res = await fetch('/__report-state', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const body = await res.json();
        writable = res.headers.get('X-Report-State-Writable') !== '0';
        state = body && body.exported_at === DATA.exported_at ? body : null;
        if (!writable) { say('このフォルダには書き込めないため、印はこのブラウザにだけ残ります'); state = local() || state; }
      } catch { writable = false; }
    }
    if (adopt(state || local())) desk.setFindings(merged());
  })();

  if (served) {
    const farewell = text => { if (!document.querySelector('.report-farewell')) document.body.append(h('div', { class: 'report-farewell', role: 'status', text })); };
    const beat = () => {
      if (superseded) return;
      const lost = () => { if (++misses === 2) farewell('このタブの表示は終わりました。続きは、結果フォルダの「指摘レポートを開く.cmd」から開き直してください。'); };
      fetch('/__report-heartbeat?t=' + token, { method: 'POST', body: '{}', keepalive: true }).then(res => { if (res.ok) misses = 0; else lost(); }, lost);
    };
    beat();
    setInterval(beat, 15000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') beat(); });
    window.addEventListener('pagehide', () => {
      if (timer) { clearTimeout(timer); push(true); }
      if (!superseded) navigator.sendBeacon('/__report-closed?t=' + token, '{}');
    });
    // 同じレポートを開き直したら、古いタブは役目を終える。
    try {
      const channel = new BroadcastChannel('kosei-report:' + location.pathname), me = Math.random().toString(36).slice(2);
      channel.onmessage = event => {
        if (!event.data || !event.data.opened || event.data.opened === me) return;
        superseded = true;
        window.close();
        farewell('このレポートは新しいタブで開き直しました。このタブは閉じて構いません。');
      };
      channel.postMessage({ opened: me });
    } catch {}
  }
}

// ======================================================================
// 書き出し
// ======================================================================
const PDF_CHUNK_BYTES = 49152;
const TARGET_GLOBAL = '__PDF_KOSEI_TARGET_PDF_B64_CHUNKS__';
const refGlobal = n => `__PDF_KOSEI_REF_PDF_B64_CHUNKS_${n}__`;
const OPEN_CMD = '指摘レポートを開く.cmd';
// 日本語の PDF を表示するための文字対応表（pdfjs/cmaps）。
const CMAP_NAMES = ('78-EUC-H 78-EUC-V 78-H 78-RKSJ-H 78-RKSJ-V 78-V 78ms-RKSJ-H 78ms-RKSJ-V 83pv-RKSJ-H 90ms-RKSJ-H 90ms-RKSJ-V 90msp-RKSJ-H 90msp-RKSJ-V 90pv-RKSJ-H 90pv-RKSJ-V '
  + 'Add-H Add-RKSJ-H Add-RKSJ-V Add-V Adobe-CNS1-UCS2 Adobe-GB1-UCS2 Adobe-Japan1-0 Adobe-Japan1-1 Adobe-Japan1-2 Adobe-Japan1-3 Adobe-Japan1-4 Adobe-Japan1-5 Adobe-Japan1-6 Adobe-Japan1-UCS2 Adobe-Korea1-UCS2 '
  + 'EUC-H EUC-V Ext-H Ext-RKSJ-H Ext-RKSJ-V Ext-V GBK-EUC-H GBK-EUC-V H Hankaku Hiragana KSCms-UHC-H KSCms-UHC-V Katakana NWP-H NWP-V RKSJ-H RKSJ-V Roman '
  + 'UniCNS-UCS2-H UniCNS-UTF16-H UniGB-UCS2-H UniGB-UTF16-H UniJIS-UCS2-H UniJIS-UCS2-HW-H UniJIS-UCS2-HW-V UniJIS-UCS2-V UniJIS-UTF16-H UniJIS-UTF16-V UniJIS-UTF32-H UniJIS-UTF32-V UniJIS-UTF8-H UniJIS-UTF8-V '
  + 'UniJIS2004-UTF16-H UniJIS2004-UTF16-V UniJIS2004-UTF32-H UniJIS2004-UTF32-V UniJIS2004-UTF8-H UniJIS2004-UTF8-V UniJISPro-UCS2-HW-V UniJISPro-UCS2-V UniJISPro-UTF8-V UniJISX0213-UTF32-H UniJISX0213-UTF32-V UniJISX02132004-UTF32-H UniJISX02132004-UTF32-V '
  + 'UniKS-UCS2-H UniKS-UTF16-H V').split(' ');

const encoder = new TextEncoder();
const utf8 = text => encoder.encode(text);
const toBytes = value => (value instanceof Uint8Array ? value : new Uint8Array(value || 0));
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const jsonForHtml = value => JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

export function safeFileBase(name) {
  return String(name || '').replace(/\.(?:pdf|docx|xlsx|xlsm|csv|tsv|pptx|txt|md)$/i, '').replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim() || 'document';
}
function base64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// 書き出す指摘データ。_data/指摘.json・JSON 出力・HTML に埋め込む内容は、すべてこの1つから作る。
// source: { target, references, findings, coverage, version, exportedAt }
export function buildReportData(source) {
  const target = source.target || {}, references = source.references || [], cov = source.coverage || {};
  const text = value => String(value ?? '');
  const findings = (source.findings || []).map((f, i) => ({
    no: i + 1, id: text(f.id || 'F' + (i + 1)), page: Number(f.page) || 0,
    location_label: text(f.location_label), cell_address: text(f.cell_address), block_id: text(f.block_id),
    severity: text(f.severity || 'medium'), group: text(f.group), category: text(f.category), category_label: text(f.category_label), source: text(f.source),
    issue_summary: text(f.issue_summary), quote: text(f.quote), suggestion: text(f.suggestion), suggestion_kind: text(f.suggestion_kind), reason: text(f.reason),
    reference_file: text(f.reference_file), reference_page: Number(f.reference_page) || 0, reference_location_label: text(f.reference_location_label), reference_quote: text(f.reference_quote),
    review_status: text(f.review_status || 'open'), issue_scope: text(f.issue_scope),
    confidence: typeof f.confidence === 'number' && Number.isFinite(f.confidence) ? f.confidence : null, needs_human_review: !!f.needs_human_review,
  }));
  return {
    file_name: text(target.fileName), file_format: text(target.format), total_pages: Number(target.unitCount) || (target.units || []).length || 0, unit_kind: text(target.unitKind),
    exported_at: source.exportedAt || new Date().toISOString(), version: text(source.version), app_version: text(source.version),
    findings,
    reference_file_name: text(references[0] && references[0].fileName), reference_file_names: references.map(r => text(r.fileName)),
    coverage: {
      totalUnits: Number(cov.totalUnits) || Number(target.unitCount) || 0, checkedUnitsLocal: Number(cov.checkedUnitsLocal) || 0, checkedUnitsAi: Number(cov.checkedUnitsAi) || 0,
      tablesChecked: Number(cov.tablesChecked) || 0, numbersVerified: Number(cov.numbersVerified) || 0, isPartial: !!cov.isPartial,
      uncheckedItems: (cov.uncheckedItems || []).map(item => ({ unitNumber: Number(item.unitNumber) || 0, label: text(item.label), reason: text(item.reason) })),
    },
  };
}
const statusLabel = f => (f.review_status === 'resolved' ? '対応済み' : f.review_status === 'ignored' ? '対象外' : '未対応');
const weightLabel = f => (f.severity === 'high' ? '要修正' : '確認推奨');

export function buildReportCsv(data) {
  const kit = createReviewKit();
  // 先頭が = + - @ の値を Excel が数式として動かさないよう、' を添える。負の数値はそのまま。
  const cell = value => {
    let text = String(value ?? '');
    if (/^[=+\-@\t\r]/.test(text) && !/^[+-]?[\d,.]+%?$/.test(text)) text = "'" + text;
    return /[",\r\n]/.test(text) || text !== text.trim() ? '"' + text.replace(/"/g, '""') + '"' : text;
  };
  const groups = { numeric: '数値・日付', source: '原文整合', text: '文章・表現', term: '用語・構成' };
  const rows = [['番号', '状態', '重要度', '観点', '場所', '概要', '対象箇所', '修正案', '根拠', '参照原文ファイル', '参照場所', '参照原文抜粋']];
  for (const f of data.findings) rows.push([f.no, statusLabel(f), weightLabel(f), f.category_label || groups[kit.groupOf(f)], kit.placeOf(f), kit.plain(f.issue_summary), f.quote, kit.plain(f.suggestion), kit.plain(f.reason), f.reference_file, kit.refPlaceOf(f), f.reference_quote]);
  return '\ufeff' + rows.map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function buildReportMarkdown(data) {
  const kit = createReviewKit();
  const open = data.findings.filter(f => !kit.isDone(f)), high = open.filter(kit.isHigh), rest = open.filter(f => !kit.isHigh(f));
  const line = value => String(value).replace(/\s*\r?\n\s*/g, ' ').trim();
  const cov = data.coverage, partial = cov.isPartial || cov.uncheckedItems.length > 0;
  const settled = data.findings.length - open.length;
  const out = [`## チェック結果：${data.file_name}`, ''];
  if (open.length) out.push(`未対応 **${open.length} 件**（要修正 ${high.length} ・ 確認推奨 ${rest.length}）${settled ? `、済み ${settled} 件` : ''}`);
  else if (settled) out.push(`指摘 ${settled} 件はすべて確認済みです。`);
  else out.push(partial ? '検査した範囲では、指摘は見つかりませんでした。' : '指摘事項は見つかりませんでした。');
  const range = kit.coverageText(cov, { unitKind: data.unit_kind, format: data.file_format, unitCount: data.total_pages });
  if (range) out.push('', `検査範囲：${range}`);
  if (cov.uncheckedItems.length) out.push('', `**未検査：${cov.uncheckedItems.map(kit.uncheckedText).join('、')}**`);
  if (data.reference_file_names.length) out.push('', `日本語の原文：${data.reference_file_names.join('、')}`);
  let n = 0;
  for (const [title, items] of [['要修正', high], ['確認推奨', rest]]) {
    if (!items.length) continue;
    out.push('', `### ${title}`, '');
    for (const f of items) {
      out.push(`${++n}. **${line(kit.placeOf(f))}　${line(f.category_label || f.category || '確認')}** — ${line(kit.plain(f.issue_summary))}`);
      if (f.quote) out.push(`   - 対象箇所：${line(f.quote)}`);
      if (f.suggestion) out.push(`   - 修正案：${line(kit.plain(f.suggestion))}`);
      if (f.reference_quote) out.push(`   - 原文（${[f.reference_file, kit.refPlaceOf(f)].filter(Boolean).join(' ')}）：${line(f.reference_quote)}`);
      if (f.reason) out.push(`   - 根拠：${line(kit.plain(f.reason))}`);
    }
  }
  return out.join('\n') + '\n';
}

// レポートに載せる文書。PDF は原本を別に持つので、文字だけを控えとして添える。
function slimDocument(doc, pdfGlobal) {
  if (!doc) return null;
  const isPdf = String(doc.format).toLowerCase() === 'pdf' && toBytes(doc.rawBytes).length > 0;
  const cell = c => c && { row: c.row, col: c.col, rowSpan: c.rowSpan || 1, colSpan: c.colSpan || 1, text: c.text ?? '', numericValue: c.numericValue ?? null, address: c.address || '', formula: c.formula || '' };
  const table = t => t && { title: t.title || '', rows: (t.rows || []).map(row => (row || []).map(cell)) };
  return {
    id: String(doc.id || pdfGlobal), fileName: doc.fileName || '', format: doc.format || '', unitCount: doc.unitCount || 0, unitKind: doc.unitKind || '', pdfGlobal: isPdf ? pdfGlobal : '',
    units: (doc.units || []).map(u => ({
      unitNumber: u.unitNumber, unitLabel: u.unitLabel || '', sheetName: u.sheetName || '', isImageOnly: !!u.isImageOnly,
      plainText: isPdf || !(u.blocks || []).length ? u.plainText || '' : '',
      blocks: isPdf ? [] : (u.blocks || []).map(b => ({ blockId: b.blockId, type: b.type, headingLevel: b.headingLevel || 0, text: b.table ? '' : b.text || '', table: table(b.table) || null })),
    })),
  };
}

let assetsPromise = null;
// レポートに同梱する部品（見た目と PDF の表示部品）。アプリの配信元から1度だけ読む。
export function loadReportAssets(base = new URL('../', import.meta.url)) {
  if (!assetsPromise) {
    assetsPromise = (async () => {
      const get = async path => {
        const res = await fetch(new URL(path, base), { cache: 'no-store' });
        if (!res.ok) throw new Error(`レポートの部品を読み込めませんでした（${path}）`);
        return new Uint8Array(await res.arrayBuffer());
      };
      const chunks = bytes => { const out = []; for (let i = 0; i < bytes.length; i += PDF_CHUNK_BYTES) out.push(base64(bytes.subarray(i, i + PDF_CHUNK_BYTES))); return out; };
      let payload = null;
      const buildPayload = async () => {
        const [lib, worker] = await Promise.all([get('pdfjs/build/pdf.min.mjs'), get('pdfjs/build/pdf.worker.min.mjs')]);
        const cmaps = {}, rest = [...CMAP_NAMES];
        await Promise.all(Array.from({ length: 6 }, async () => {
          for (let name; (name = rest.shift());) {
            try { cmaps[name + '.bcmap'] = base64(await get(`pdfjs/cmaps/${name}.bcmap`)); } catch (error) { console.warn(error); }
          }
        }));
        // 古い Edge でも表示できるよう、別スレッドの部品にも同じ補いを入れる（pdf.worker.compat.mjs と同じ役目）。
        const shim = utf8("for(const p of [Map.prototype,WeakMap.prototype])if(!p.getOrInsertComputed)Object.defineProperty(p,'getOrInsertComputed',{configurable:true,writable:true,value(k,f){if(!this.has(k))this.set(k,f(k));return this.get(k)}});\n");
        const patched = new Uint8Array(shim.length + worker.length);
        patched.set(shim); patched.set(worker, shim.length);
        return `window.__PDF_KOSEI_PDFJS__=${JSON.stringify({ lib: chunks(lib), worker: chunks(patched), cmaps })};\n`;
      };
      return { css: new TextDecoder().decode(await get('css/app.css')), pdfPayload: () => (payload = payload || buildPayload()) };
    })();
    assetsPromise.catch(() => { assetsPromise = null; });
  }
  return assetsPromise;
}

function pdfChunkFiles(doc, globalName, prefix) {
  const bytes = toBytes(doc.rawBytes), files = [{ name: `_data/assets/pdf_chunks/${prefix}_init.js`, text: `window.${globalName}=window.${globalName}||[];\n` }];
  for (let i = 0, n = 1; i < bytes.length; i += PDF_CHUNK_BYTES, n++) {
    files.push({ name: `_data/assets/pdf_chunks/${prefix}_${String(n).padStart(5, '0')}.js`, text: `window.${globalName}.push(${JSON.stringify(base64(bytes.subarray(i, i + PDF_CHUNK_BYTES)))});\n` });
  }
  return files;
}
function describeDocuments(source) {
  const target = slimDocument(source.target, TARGET_GLOBAL);
  const references = (source.references || []).map((doc, i) => slimDocument(doc, refGlobal(i + 1)));
  const chunks = [];
  if (target && target.pdfGlobal) chunks.push(...pdfChunkFiles(source.target, TARGET_GLOBAL, 'target'));
  references.forEach((doc, i) => { if (doc.pdfGlobal) chunks.push(...pdfChunkFiles(source.references[i], refGlobal(i + 1), 'ref' + (i + 1))); });
  return { documents: { target, references }, chunks };
}

const BRAND_MARK_SVG = '<svg class="brand-mark" viewBox="0 0 32 32" aria-hidden="true"><path class="mark-shu" d="M5 3.5v25"/><path class="mark-ink" d="M26 14V9.5l-6-6h-10v25h6M20 3.5v6h6M14 14.5h7M14 19h4"/><path class="mark-shu" d="m19 28.5.8-3.6 6.7-6.7 2.8 2.8-6.7 6.7z"/></svg>';

function reportHtml({ data, documents, css, scripts, folder }) {
  // 結果フォルダの HTML は、IE モードや確認の印が残らない開き方になりやすいので、直接開いたときは入口を案内する。
  const direct = folder ? "location.protocol!=='http:'||location.hostname!=='127.0.0.1'" : 'false';
  const message = folder
    ? 'このファイルは直接開けません。結果フォルダ（この _data フォルダのひとつ上）にある「指摘レポートを開く.cmd」をダブルクリックして開いてください。ZIPの中にある場合は、先に「すべて展開」してください。'
    : 'このレポートは Microsoft Edge で開いてください。ファイルを右クリックし、「プログラムから開く」で Microsoft Edge を選びます。';
  const guard = `(function(){
var ie=!!document.documentMode;
window.__reportDirectBlocked=ie||${direct};
if(!window.__reportDirectBlocked)return;
var box=document.createElement('div');box.id='report-direct-message';box.setAttribute('style','position:fixed;top:0;left:0;right:0;bottom:0;background:#faf8f3;color:#1c1b18;padding:48px;font:20px/1.9 sans-serif;z-index:99;');
box.appendChild(document.createTextNode('${message}'));
if(!ie){var link=document.createElement('a');link.href='#';link.setAttribute('style','display:block;margin-top:24px;color:#2f5d62;');link.appendChild(document.createTextNode('このまま表示する（確認の印はこのブラウザにだけ残ります）'));link.onclick=function(){window.__reportDirectBlocked=false;box.parentNode.removeChild(box);if(window.__reportAllowDisplay)window.__reportAllowDisplay();return false;};box.appendChild(link);}
document.body.appendChild(box);
})();`;
  return `<!doctype html>
<html lang="ja" data-view="report">
<head>
<meta charset="utf-8">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>指摘レポート ${escapeHtml(data.file_name)}</title>
<style>${css.replace(/<\/style/gi, '<\\/style')}</style>
</head>
<body class="report">
<template id="brand-mark">${BRAND_MARK_SVG}</template>
<div id="report-app" class="app"></div>
<script id="report-direct-open-guard">${guard}</script>
<script type="application/json" id="report-data">${jsonForHtml(data)}</script>
<script type="application/json" id="report-documents">${jsonForHtml(documents)}</script>
${scripts}
<script type="module">
const createReviewKit = ${createReviewKit.toString()};
const reportMain = ${reportMain.toString()};
if (window.__reportDirectBlocked) window.__reportAllowDisplay = () => reportMain(createReviewKit); else reportMain(createReviewKit);
</script>
</body>
</html>
`;
}

// 1つのファイルだけで開ける HTML レポート。
export async function buildStandaloneReportHtml(source, assets) {
  const parts = assets || await loadReportAssets(), data = buildReportData(source);
  const { documents, chunks } = describeDocuments(source);
  const inline = chunks.map(file => file.text);
  if (chunks.length) inline.unshift(await parts.pdfPayload());
  return reportHtml({ data, documents, css: parts.css, scripts: inline.map(text => `<script>${text}</script>`).join('\n'), folder: false });
}

function openCommand() {
  return ['@echo off', 'chcp 65001 >nul', 'setlocal',
    'if not exist "%~dp0_data\\report-server.ps1" goto :missing',
    'if not exist "%~dp0_data\\*.html" if not exist "%~dp0*.html" goto :missing',
    'start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%~dp0_data\\report-server.ps1"',
    'exit /b 0', ':missing',
    'echo ZIPの中から開いています。ZIPを右クリック →「すべて展開」してから、展開したフォルダの「指摘レポートを開く.cmd」を実行してください。',
    'pause', 'exit /b 1', ''].join('\r\n');
}
function folderReadme(data) {
  return ['文書校正アシスト 指摘レポート', '',
    `1. 「${OPEN_CMD}」を実行します。ZIP のときは、先に「すべて展開」してください。`,
    '   このパソコンの中だけで動く仕組みで、レポートを Edge に開きます。外部への送信は行いません。',
    '2. 右の指摘を選ぶと、左の紙面で該当箇所を示します。直したら「対応済み」、直さないと決めたら「対象外」を押します。',
    '3. 印は _data\\確認状況.json に残り、開き直しても続きから見られます。フォルダごと渡せば相手にも伝わります。',
    '   書き込めないフォルダから開いたときは、印はそのパソコンのブラウザにだけ残ります。',
    '4. 見終わったらタブを閉じてください。_data フォルダは表示に必要なので、移動・削除しないでください。', '',
    'このフォルダには、チェックした文書の中身が入っています。元の文書を渡してよい相手にだけ共有してください。',
    data.reference_file_names.length ? `日本語の原文も入っています：${data.reference_file_names.join('、')}` : '', ''].join('\r\n');
}

// 「<対象名>_校正結果」フォルダの中身。ZIP での受け渡しとフォルダ保存の両方で使う。
export async function buildReportFiles(source, assets) {
  const parts = assets || await loadReportAssets(), data = buildReportData(source);
  const { documents, chunks } = describeDocuments(source);
  const attached = chunks.length ? [{ name: '_data/assets/pdfjs_payload.js', text: await parts.pdfPayload() }, ...chunks] : [];
  const scripts = attached.map(file => `<script src="${file.name.replace(/^_data\//, '')}"></script>`).join('\n');
  const decided = data.findings.filter(f => f.review_status === 'resolved' || f.review_status === 'ignored');
  const state = { exported_at: data.exported_at, done: decided.filter(f => f.review_status === 'resolved').map(f => f.id), statuses: Object.fromEntries(decided.map(f => [f.id, f.review_status])), updated_at: data.exported_at };
  const files = [
    { name: OPEN_CMD, text: openCommand() },
    { name: '_data/指摘レポート.html', text: reportHtml({ data, documents, css: parts.css, scripts, folder: true }) },
    { name: '_data/指摘.json', text: JSON.stringify(data, null, 2) },
    { name: '_data/指摘.csv', text: buildReportCsv(data) },
    { name: '_data/確認状況.json', text: JSON.stringify(state, null, 2) },
    { name: '_data/report-server.ps1', text: REPORT_SERVER_PS1 },
    { name: '_data/README_使い方.txt', text: folderReadme(data) },
    ...attached,
  ].map(file => ({ name: file.name, bytes: utf8(file.text) }));
  return { files, data, folderName: safeFileBase(data.file_name) + '_校正結果' };
}
export async function buildReportZip(source, assets) {
  const { files, data, folderName } = await buildReportFiles(source, assets);
  return { bytes: buildZip(files), fileName: folderName + '.zip', data };
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
// 圧縮なしの ZIP。日本語 Windows で名前が化けないよう、UTF-8 の印（ビット11）を必ず立てる。
export function buildZip(files) {
  if (files.length > 0xffff) throw new Error('ファイル数が多すぎるため、ZIP を作れません。');
  if (files.reduce((sum, f) => sum + f.bytes.length + 512, 0) > 0xffffffff) throw new Error('大きすぎるため、ZIP を作れません。');
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1), date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const file of files) {
    const name = utf8(file.name.replace(/\\/g, '/')), crc = crc32(file.bytes), size = file.bytes.length;
    const common = view => {
      view.setUint16(0, 20, true); view.setUint16(2, 0x0800, true); view.setUint16(4, 0, true); view.setUint16(6, time, true); view.setUint16(8, date, true);
      view.setUint32(10, crc, true); view.setUint32(14, size, true); view.setUint32(18, size, true); view.setUint16(22, name.length, true);
    };
    const local = new Uint8Array(30 + name.length), entry = new Uint8Array(46 + name.length);
    new DataView(local.buffer).setUint32(0, 0x04034b50, true); common(new DataView(local.buffer, 4)); local.set(name, 30);
    const ev = new DataView(entry.buffer);
    ev.setUint32(0, 0x02014b50, true); ev.setUint16(4, 20, true); common(new DataView(entry.buffer, 6)); ev.setUint32(42, offset, true); entry.set(name, 46);
    parts.push(local, file.bytes); central.push(entry);
    offset += local.length + size;
  }
  const size = central.reduce((n, p) => n + p.length, 0), end = new Uint8Array(22), view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true); view.setUint16(8, files.length, true); view.setUint16(10, files.length, true); view.setUint32(12, size, true); view.setUint32(16, offset, true);
  const out = new Uint8Array(offset + size + 22);
  let at = 0;
  for (const part of [...parts, ...central, end]) { out.set(part, at); at += part.length; }
  return out;
}

// 注釈付き PDF。原本に、指摘を「ハイライト＋番号札＋コメント（指摘の理由）」として書き込む。
// pdf は、対象文書を pdf.js で開いたもの。
export async function buildAnnotatedPdf(source, pdf) {
  const { PDFDocument, PDFHexString, PDFString } = await import('../pdflib/pdf-lib.esm.min.js');
  const kit = createReviewKit(), data = buildReportData(source);
  let out, rasterized = false;
  try { out = await PDFDocument.load(toBytes(source.target.rawBytes).slice(), { updateMetadata: false }); }
  catch (error) {
    if (!/encrypt/i.test(String(error && (error.message || error)))) throw error;
    // 編集が制限された PDF は直接書き込めないので、見た目を写した PDF に付ける。
    rasterized = true;
    out = await PDFDocument.create();
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i), size = page.getViewport({ scale: 1 }), viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, canvasContext: canvas.getContext('2d', { alpha: false }), viewport }).promise;
      const blob = await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.9));
      const image = await out.embedJpg(await blob.arrayBuffer());
      out.addPage([size.width, size.height]).drawImage(image, { x: 0, y: 0, width: size.width, height: size.height });
    }
  }
  const pages = out.getPages(), ctx = out.context, taken = new Map();
  let located = 0, notes = 0, digits = null;
  // 番号札。指摘と同じ高さの余白（左端）に、印と同じ番号を置く。描くのは数字だけなので、日本語の字形は要らない。
  // 日本語の指摘理由は Contents に入れ、閲覧ソフトのコメントとして読めるようにする。
  function numberTag(page, pageNo, no, color, box) {
    const crop = page.getCropBox(), turn = ((page.getRotation().angle % 360) + 360) % 360, W = crop.width, H = crop.height;
    // 回転して表示されるページでも、見た目の向きで位置を決める（u: 左から、v: 下から）。
    const heightOf = (x, y) => (turn === 90 ? W - (x - crop.x) : turn === 180 ? H - (y - crop.y) : turn === 270 ? x - crop.x : y - crop.y);
    const toPage = (u, v) => (turn === 90 ? [crop.x + W - v, crop.y + u] : turn === 180 ? [crop.x + W - u, crop.y + H - v] : turn === 270 ? [crop.x + v, crop.y + H - u] : [crop.x + u, crop.y + v]);
    const seenWidth = turn % 180 ? H : W, seenHeight = turn % 180 ? W : H, text = String(no), w = 7 + text.length * 5.6, tall = 13, gap = 1.5;
    const top = Math.min(seenHeight - tall - 3, box ? (heightOf(box[0], box[1]) + heightOf(box[2], box[3])) / 2 - tall / 2 : seenHeight - 28);
    const used = taken.get(pageNo) || [];
    taken.set(pageNo, used);
    let column = 0, v = Math.max(3, top);
    // 同じ高さに札が重なるときは下へ、下端まで埋まったら隣の列へずらす。
    while (used.some(t => t.column === column && t.right === !box && Math.abs(t.v - v) < tall + gap)) { v -= tall + gap; if (v < 3) { column++; v = Math.max(3, top); } }
    used.push({ column, v, right: !box });
    const u = box ? 3 + column * 26 : seenWidth - w - 6 - column * 26;
    const [x1, y1] = toPage(u, v), [x2, y2] = toPage(u + w, v + tall), a = turn * Math.PI / 180, cos = Math.round(Math.cos(a)), sin = Math.round(Math.sin(a));
    digits = digits || ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica-Bold', Encoding: 'WinAnsiEncoding' }));
    const look = ctx.register(ctx.stream(`${color.join(' ')} rg 0 0 ${w.toFixed(2)} ${tall} re f BT /N 9.5 Tf 1 1 1 rg ${((w - text.length * 5.28) / 2).toFixed(2)} 3.2 Td (${text}) Tj ET`,
      { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, tall], Matrix: [cos, sin, -sin, cos, 0, 0], Resources: { Font: { N: digits } } }));
    return { Subtype: 'Text', Name: 'Comment', Rect: [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)], AP: { N: look } };
  }
  for (const f of data.findings) {
    if (f.review_status === 'ignored') continue;
    const pageNo = Math.min(pages.length, Math.max(1, f.page || 1)), page = pages[pageNo - 1];
    let boxes = await kit.locateInPdf(pdf, pageNo, f.quote);
    if (rasterized && boxes.length) {
      const viewport = (await pdf.getPage(pageNo)).getViewport({ scale: 1 });
      boxes = boxes.map(b => {
        const [x1, y1] = viewport.convertToViewportPoint(b[0], b[1]), [x2, y2] = viewport.convertToViewportPoint(b[2], b[3]);
        return [Math.min(x1, x2), viewport.height - Math.max(y1, y2), Math.max(x1, x2), viewport.height - Math.min(y1, y2)];
      });
    }
    const color = f.review_status === 'resolved' ? [0.45, 0.62, 0.62] : f.severity === 'high' ? [0.93, 0.42, 0.33] : [0.95, 0.7, 0.3];
    const ink = f.review_status === 'resolved' ? [0.18, 0.36, 0.38] : f.severity === 'high' ? [0.69, 0.2, 0.13] : [0.54, 0.32, 0.03];
    const contents = [`${f.no}. ${kit.plain(f.issue_summary)}`, f.suggestion && '修正案：' + kit.plain(f.suggestion), f.reason && '根拠：' + kit.plain(f.reason),
      f.reference_quote && `原文（${[f.reference_file, kit.refPlaceOf(f)].filter(Boolean).join(' ')}）：${f.reference_quote}`].filter(Boolean).join('\n');
    const base = { Type: 'Annot', Contents: PDFHexString.fromText(contents), T: PDFHexString.fromText(`${weightLabel(f)}・${f.category_label || f.category || '確認'}`), C: color, F: 4, NM: PDFString.of('kosei-' + f.no), M: PDFString.fromDate(new Date(data.exported_at)), P: page.ref };
    if (boxes.length) {
      located++;
      const rect = [Math.min(...boxes.map(b => b[0])), Math.min(...boxes.map(b => b[1])), Math.max(...boxes.map(b => b[2])), Math.max(...boxes.map(b => b[3]))];
      const paint = `/G gs ${color.join(' ')} rg ` + boxes.map(b => `${b[0].toFixed(2)} ${b[1].toFixed(2)} ${(b[2] - b[0]).toFixed(2)} ${(b[3] - b[1]).toFixed(2)} re f`).join(' ');
      const look = ctx.register(ctx.stream(paint, { Type: 'XObject', Subtype: 'Form', BBox: rect, Resources: { ExtGState: { G: { Type: 'ExtGState', BM: 'Multiply', ca: 0.45 } } }, Group: { S: 'Transparency', CS: 'DeviceRGB' } }));
      const mark = ctx.register(ctx.obj({ ...base, Subtype: 'Highlight', Rect: rect, QuadPoints: boxes.flatMap(b => [b[0], b[3], b[2], b[3], b[0], b[1], b[2], b[1]]), AP: { N: look } }));
      page.node.addAnnot(mark);
      // 番号札は印と同じ1件の仲間（Group）にして、コメントの一覧で二重に数えられないようにする。
      page.node.addAnnot(ctx.register(ctx.obj({ ...base, ...numberTag(page, pageNo, f.no, ink, boxes[0]), NM: PDFString.of(`kosei-${f.no}-no`), IRT: mark, RT: 'Group' })));
    } else {
      notes++;
      page.node.addAnnot(ctx.register(ctx.obj({ ...base, ...numberTag(page, pageNo, f.no, ink, null) })));
    }
  }
  return { bytes: await out.save({ useObjectStreams: true }), located, notes, rasterized };
}

// 結果フォルダの「指摘レポートを開く.cmd」から動く、このパソコン専用の小さな配信役。
const REPORT_SERVER_PS1 = String.raw`param(
  [switch]$NoBrowser,
  [int]$StopAfterRequests = 0,
  [double]$HeartbeatTimeoutSeconds = 300,
  [double]$ClosedGraceSeconds = 10,
  [double]$StartupTimeoutSeconds = 180
)

$ErrorActionPreference = 'Stop'
try {
$root = [IO.Path]::GetFullPath($PSScriptRoot)
if ((Split-Path -Leaf $root) -eq '_data') { $root = Split-Path -Parent $root }
$dataRoot = Join-Path $root '_data'
$null = [IO.Directory]::CreateDirectory($dataRoot)
# The report HTML lives in _data (issue #203). Result folders made before that keep it at the top,
# so look there too. The server root stays the result folder either way, and the report is served
# at its own relative path so that its relative links (assets/..., or _data/assets/... in old
# reports) resolve inside the folder.
$report = Get-ChildItem -LiteralPath $dataRoot -Filter '*.html' -File | Select-Object -First 1
$reportRelative = $null
if ($report) { $reportRelative = '_data/' + $report.Name }
else {
  $report = Get-ChildItem -LiteralPath $root -Filter '*.html' -File | Select-Object -First 1
  if ($report) { $reportRelative = $report.Name }
}
if (-not $report) {
  Write-Error 'Report HTML was not found. Extract the ZIP before running the launcher.'
  exit 1
}
$reportPath = '/' + (($reportRelative.Split('/') | ForEach-Object { [Uri]::EscapeDataString($_) }) -join '/')

# Review marks are saved next to the report (issue #170). The port changes on every
# launch, so the browser's localStorage (kept per port) cannot carry them over.
# The file name is built from char codes because this script is saved without a BOM.
$statePath = Join-Path $dataRoot ((-join [char[]](0x78BA, 0x8A8D, 0x72B6, 0x6CC1)) + '.json')
# Reports made by older versions kept the running server's record here. It is never served.
$legacyIdentityPath = Join-Path $dataRoot '.report-server.json'
$hash = [Security.Cryptography.SHA256]::Create()
try { $key = -join ($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant())) | ForEach-Object { $_.ToString('x2') }) } finally { $hash.Dispose() }
# The running server's record (port, token, pid) and the remembered port are kept per user, outside
# the result folder, under a name derived from the folder path. The result folder may be a read-only
# share (writing there threw before the report opened), and people opening the same shared folder
# must not overwrite each other's record. The named mutex below is per session as well.
function Resolve-ReportLocalDir {
  foreach ($base in @($env:LOCALAPPDATA, [IO.Path]::GetTempPath())) {
    if (-not $base) { continue }
    try {
      $dir = Join-Path $base 'PdfKoseiAssist\report-server'
      $null = [IO.Directory]::CreateDirectory($dir)
      return $dir
    } catch {}
  }
  return $null
}
$localDir = Resolve-ReportLocalDir
$identityPath = $null; $localPortPath = $null
if ($localDir) {
  $identityPath = Join-Path $localDir ($key + '.json')
  $localPortPath = Join-Path $localDir ($key + '.port')
}
$mutex = [Threading.Mutex]::new($false, ('Local\PdfKoseiReport.' + $key))
$owned = $false
function Open-Report([string]$ReportUrl) {
  if ($NoBrowser) { return }
  $candidates = @(([Environment]::GetEnvironmentVariable('ProgramFiles(x86)')), $env:ProgramFiles, $env:LocalAppData) | Where-Object { $_ } | ForEach-Object { Join-Path $_ 'Microsoft\Edge\Application\msedge.exe' }
  $edge = $candidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
  if (-not $edge) { throw 'Microsoft Edge was not found. Install Edge and reopen the report.' }
  Start-Process -FilePath $edge -ArgumentList @($ReportUrl) | Out-Null
}
try { $owned = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owned = $true }
if (-not $owned) {
  try {
    for ($attempt=0; $attempt -lt 30; $attempt++) {
      try {
        $record = [IO.File]::ReadAllText($identityPath) | ConvertFrom-Json
        $base = 'http://127.0.0.1:' + [int]$record.port
        $health = Invoke-RestMethod -Uri ($base + '/__report-health?t=' + $record.token) -TimeoutSec 1
        if ($health.ok -and [int]$health.pid -eq [int]$record.pid) {
          $url = $base + $reportPath + '?t=' + $record.token
          Write-Output ('REPORT_URL=' + $url)
          Open-Report $url
          exit 0
        }
      } catch {}
      Start-Sleep -Milliseconds 100
    }
    throw 'The report server is already starting. Try opening the report again.'
  } finally { $mutex.Dispose() }
}
$legacyStatePath = Join-Path $root ([IO.Path]::GetFileName($statePath))
if (!(Test-Path -LiteralPath $statePath) -and (Test-Path -LiteralPath $legacyStatePath -PathType Leaf)) {
  # A read-only folder cannot move it: keep reading the marks where they are.
  try { [IO.File]::Move($legacyStatePath, $statePath) } catch { $statePath = $legacyStatePath }
}
$stateTmpPath = $statePath + '.tmp'
# Tell the page whether marks can be saved in the folder. When they cannot (a read-only share),
# the page keeps them in the browser and says so instead of failing on every click.
$stateWritable = $true
try { [IO.File]::WriteAllBytes($stateTmpPath, [byte[]]@()); [IO.File]::Delete($stateTmpPath) } catch { $stateWritable = $false }
$stateMaxBytes = 1048576
$tokenBytes = New-Object byte[] 16
$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($tokenBytes) } finally { $rng.Dispose() }
$token = -join ($tokenBytes | ForEach-Object { $_.ToString('x2') })
$latin1 = [Text.Encoding]::GetEncoding(28591)

function Get-ContentType([string]$extension) {
  switch ($extension.ToLowerInvariant()) {
    '.html' { return 'text/html; charset=utf-8' }
    '.js'   { return 'text/javascript; charset=utf-8' }
    '.mjs'  { return 'text/javascript; charset=utf-8' }
    '.json' { return 'application/json; charset=utf-8' }
    '.csv'  { return 'text/csv; charset=utf-8' }
    '.txt'  { return 'text/plain; charset=utf-8' }
    '.wasm' { return 'application/wasm' }
    default { return 'application/octet-stream' }
  }
}

function Send-Response($stream, [int]$status, [string]$reason, [byte[]]$body, [string]$contentType, [bool]$headOnly, [string]$extraHeader = '') {
  $crlf = [char]13 + [char]10
  $extraText = ''
  if ($extraHeader) { $extraText = $extraHeader + $crlf }
  $headerText = 'HTTP/1.1 ' + $status + ' ' + $reason + $crlf +
    'Content-Type: ' + $contentType + $crlf +
    'Content-Length: ' + $body.Length + $crlf +
    'Cache-Control: no-store' + $crlf +
    'X-Content-Type-Options: nosniff' + $crlf + $extraText +
    'Connection: close' + $crlf + $crlf
  $headerBytes = [Text.Encoding]::ASCII.GetBytes($headerText)
  $stream.Write($headerBytes, 0, $headerBytes.Length)
  if (-not $headOnly -and $body.Length) { $stream.Write($body, 0, $body.Length) }
  $stream.Flush()
}

function Send-Status($stream, [int]$status, [string]$reason, [bool]$headOnly) {
  Send-Response $stream $status $reason ([Text.Encoding]::UTF8.GetBytes($reason)) 'text/plain; charset=utf-8' $headOnly
}

# Serve the same report folder on the same port. On a new port the browser sees a different origin,
# so the old tab cannot learn that the report was reopened (seen on a real PC).
# Try, in order: the port this folder used last time (kept per user, and in _data/.report-port when
# the folder is writable), the port derived from the folder path, then any free port. The derived
# port stays below the Windows dynamic port range (49152-65535): ports there are handed out to
# outgoing connections and reserved by Hyper-V/WSL, so they were sometimes taken, and a folder that
# fell back to a random port could never get the same port again (issue #224).
$portPath = Join-Path $dataRoot '.report-port'
$candidatePorts = @()
foreach ($rememberedPath in @($localPortPath, $portPath)) {
  if (-not $rememberedPath) { continue }
  try {
    $lastPort = 0
    if ([int]::TryParse(([IO.File]::ReadAllText($rememberedPath)).Trim(), [ref]$lastPort) -and $lastPort -ge 1024 -and $lastPort -le 65535 -and $candidatePorts -notcontains $lastPort) { $candidatePorts += $lastPort }
  } catch {}
}
$derivedPort = 20000 + ([Convert]::ToInt32($key.Substring(0, 4), 16) % 10000)
if ($candidatePorts -notcontains $derivedPort) { $candidatePorts += $derivedPort }
$listener = $null
foreach ($candidatePort in $candidatePorts) {
  # ReuseAddress lets us listen again while connections of the previous server linger in TIME_WAIT.
  # Never take over a port another server is listening on: probe it first.
  $candidateFree = $true; $probe = $null
  try { $probe = [Net.Sockets.TcpClient]::new(); if ($probe.ConnectAsync('127.0.0.1', $candidatePort).Wait(300) -and $probe.Connected) { $candidateFree = $false } } catch {} finally { if ($probe) { $probe.Dispose() } }
  if (-not $candidateFree) { continue }
  try {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $candidatePort)
    $listener.Server.SetSocketOption([Net.Sockets.SocketOptionLevel]::Socket, [Net.Sockets.SocketOptionName]::ReuseAddress, $true)
    $listener.Start()
    break
  } catch { $listener = $null }
}
if ($null -eq $listener) { $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $listener.Start() }
$handled = 0
try {
  $port = ([Net.IPEndPoint]$listener.LocalEndpoint).Port
  # Remember the port for the next launch. Nothing here may stop the report from opening: a folder
  # or profile that cannot be written only loses the preference (or the reuse of this server).
  try { if ($localPortPath) { [IO.File]::WriteAllText($localPortPath, [string]$port, [Text.UTF8Encoding]::new($false)) } } catch {}
  try {
    if (Test-Path -LiteralPath $portPath) { [IO.File]::SetAttributes($portPath,[IO.FileAttributes]::Normal) }
    [IO.File]::WriteAllText($portPath, [string]$port, [Text.UTF8Encoding]::new($false))
    [IO.File]::SetAttributes($portPath,[IO.FileAttributes]::Hidden)
  } catch {}
  $url ='http://127.0.0.1:' + $port + $reportPath + '?t=' + $token
  $identity = @{port=$port;token=$token;pid=$PID;started_at=(Get-Date).ToString('o')} | ConvertTo-Json -Compress
  try { if ($identityPath) { [IO.File]::WriteAllText($identityPath, $identity, [Text.UTF8Encoding]::new($false)) } } catch { Write-Warning $_.Exception.Message }
  Write-Output ('REPORT_URL=' + $url)
  Open-Report $url
  $started = Get-Date; $lastHeartbeat = $null; $closedAt = $null

  while ($true) {
    $now = Get-Date
    if (($null -ne $lastHeartbeat -and ($now-$lastHeartbeat).TotalSeconds -ge $HeartbeatTimeoutSeconds) -or
        ($null -ne $closedAt -and ($now-$closedAt).TotalSeconds -ge $ClosedGraceSeconds) -or
        ($null -eq $lastHeartbeat -and ($now-$started).TotalSeconds -ge $StartupTimeoutSeconds)) { break }
    if (-not $listener.Pending()) { Start-Sleep -Milliseconds 50; continue }
    $client = $listener.AcceptTcpClient()
    $client.ReceiveTimeout = 2000; $client.SendTimeout = 2000
    try {
      $stream = $client.GetStream()
      # Latin-1 maps bytes to chars one to one, so the body can be read back as raw bytes.
      $reader = [IO.StreamReader]::new($stream, $latin1, $false, 1024, $true)
      $requestLine = $reader.ReadLine()
      $headers = @{}
      while (($headerLine = $reader.ReadLine()) -ne $null -and $headerLine -ne '') {
        $sep = $headerLine.IndexOf(':')
        if ($sep -gt 0) { $headers[$headerLine.Substring(0, $sep).Trim()] = $headerLine.Substring($sep + 1).Trim() }
      }
      if (-not $requestLine) { continue }
      $parts = $requestLine.Split(' ')
      $method = $parts[0].ToUpperInvariant()
      $route = if ($parts.Length -ge 2) { $parts[1].Split('?')[0] } else { '' }
      if (@('/__report-health','/__report-heartbeat','/__report-closed') -contains $route) {
        $queryToken = ''
        if ($parts[1] -match '[?&]t=([0-9a-f]{32})(?:&|$)') { $queryToken = $Matches[1] }
        if ($headers['Host'] -ne ('127.0.0.1:' + $port) -or ($queryToken -cne $token -and $headers['X-Report-Token'] -cne $token)) {
          Send-Status $stream 403 'Forbidden' $false
        } elseif (($route -eq '/__report-health' -and $method -ne 'GET') -or ($route -ne '/__report-health' -and $method -ne 'POST')) {
          Send-Status $stream 405 'Method Not Allowed' $false
        } else {
          if ($route -eq '/__report-heartbeat') { $lastHeartbeat = Get-Date; $closedAt = $null }
          if ($route -eq '/__report-closed') { $closedAt = Get-Date }
          Send-Response $stream 200 'OK' ([Text.Encoding]::UTF8.GetBytes((@{ok=$true;pid=$PID} | ConvertTo-Json -Compress))) 'application/json' $false
        }
        $handled++
        if ($StopAfterRequests -gt 0 -and $handled -ge $StopAfterRequests) { break }
        continue
      }
      if ($parts.Length -ge 2 -and $parts[1].Split('?')[0] -eq '/__report-state') {
        $isWrite = ($method -eq 'PUT' -or $method -eq 'POST')
        $contentLength = 0
        if ($headers.ContainsKey('Content-Length') -and -not [int]::TryParse($headers['Content-Length'], [ref]$contentLength)) { $contentLength = -1 }
        $bodyBytes = $null
        if ($isWrite -and $contentLength -ge 0 -and $contentLength -le $stateMaxBytes) {
          $chars = New-Object char[] $contentLength
          $read = 0
          while ($read -lt $contentLength) {
            $n = $reader.Read($chars, $read, $contentLength - $read)
            if ($n -le 0) { break }
            $read += $n
          }
          $bodyBytes = $latin1.GetBytes($chars, 0, $read)
        }
        # Only the report page opened by this launch may write: the Host must be this
        # server (blocks DNS rebinding) and the per-launch token must match.
        if ($headers['Host'] -ne ('127.0.0.1:' + $port)) {
          Send-Status $stream 403 'Forbidden' ($method -eq 'HEAD')
        } elseif ($method -eq 'GET' -or $method -eq 'HEAD') {
          if (Test-Path -LiteralPath $statePath -PathType Leaf) { $body = [IO.File]::ReadAllBytes($statePath) }
          else { $body = [Text.Encoding]::UTF8.GetBytes('{}') }
          Send-Response $stream 200 'OK' $body 'application/json; charset=utf-8' ($method -eq 'HEAD') ('X-Report-State-Writable: ' + $(if ($stateWritable) { '1' } else { '0' }))
        } elseif (-not $isWrite) {
          Send-Status $stream 405 'Method Not Allowed' $false
        } elseif ($null -eq $bodyBytes) {
          Send-Status $stream 413 'Payload Too Large' $false
        } elseif (-not $token -or $headers['X-Report-Token'] -cne $token) {
          Send-Status $stream 403 'Forbidden' $false
        } else {
          $state = $null
          try { $state = [Text.Encoding]::UTF8.GetString($bodyBytes) | ConvertFrom-Json } catch { $state = $null }
          if ($bodyBytes.Length -ne $contentLength -or -not ($state -is [Management.Automation.PSCustomObject]) -or -not $state.PSObject.Properties['exported_at']) {
            Send-Status $stream 400 'Bad Request' $false
          } else {
            try {
              [IO.File]::WriteAllBytes($stateTmpPath, $bodyBytes)
              if (Test-Path -LiteralPath $statePath -PathType Leaf) {
                # PowerShell 5.1 turns $null into '' for a string argument, and Replace rejects ''.
                try { [IO.File]::Replace($stateTmpPath, $statePath, [NullString]::Value) }
                catch { [IO.File]::Copy($stateTmpPath, $statePath, $true); [IO.File]::Delete($stateTmpPath) }
              } else { [IO.File]::Move($stateTmpPath, $statePath) }
              Send-Response $stream 200 'OK' ([Text.Encoding]::UTF8.GetBytes('{"ok":true}')) 'application/json; charset=utf-8' $false
            } catch {
              Write-Warning $_.Exception.Message
              Send-Status $stream 500 'Internal Server Error' $false
            }
          }
        }
        $handled++
        if ($StopAfterRequests -gt 0 -and $handled -ge $StopAfterRequests) { break }
        continue
      }
      if ($parts.Length -lt 2 -or ($method -ne 'GET' -and $method -ne 'HEAD')) {
        Send-Response $stream 405 'Method Not Allowed' ([Text.Encoding]::UTF8.GetBytes('Method Not Allowed')) 'text/plain; charset=utf-8' ($method -eq 'HEAD')
        continue
      }

      $requestPath = $parts[1].Split('?')[0]
      if ($requestPath -eq '/') { $relative = $reportRelative.Replace('/', [IO.Path]::DirectorySeparatorChar) }
      else { $relative = [Uri]::UnescapeDataString($requestPath.TrimStart('/')).Replace('/', [IO.Path]::DirectorySeparatorChar) }
      $fullPath = [IO.Path]::GetFullPath((Join-Path $root $relative))
      $rootPrefix = $root.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
      if ($headers['Host'] -ne ('127.0.0.1:' + $port) -or $fullPath -eq $legacyIdentityPath -or $fullPath -eq $portPath -or $fullPath -eq $stateTmpPath -or -not $fullPath.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase)) {
        Send-Response $stream 403 'Forbidden' ([Text.Encoding]::UTF8.GetBytes('Forbidden')) 'text/plain; charset=utf-8' ($method -eq 'HEAD')
      } elseif (-not (Test-Path -LiteralPath $fullPath -PathType Leaf)) {
        Send-Response $stream 404 'Not Found' ([Text.Encoding]::UTF8.GetBytes('Not Found')) 'text/plain; charset=utf-8' ($method -eq 'HEAD')
      } else {
        $body = [IO.File]::ReadAllBytes($fullPath)
        Send-Response $stream 200 'OK' $body (Get-ContentType ([IO.Path]::GetExtension($fullPath))) ($method -eq 'HEAD')
      }
    } catch {
      Write-Warning $_.Exception.Message
    } finally {
      if ($client) { $client.Dispose() }
    }
    $handled++
    if ($StopAfterRequests -gt 0 -and $handled -ge $StopAfterRequests) { break }
  }
} finally {
  $listener.Stop()
  if ($owned) {
    try { if ($identityPath -and (Test-Path -LiteralPath $identityPath)) { [IO.File]::Delete($identityPath) } } catch {}
    $mutex.ReleaseMutex()
  }
  $mutex.Dispose()
}
} catch {
  if (-not $NoBrowser) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show(('Could not open the report: ' + $_.Exception.Message), 'PDF report')
  }
  throw
}`;
