// 文書校正アシスト — 画面。
// 文書を置く面 → 確かめて始める面 → 校正デスク、の 3 つだけを切り替える。
// 読み取り・検算・AI チェックの中身は engine-controller.mjs、紙面と書き出しは report-exporter.mjs が持つ。

import { APP_VERSION, SUPPORTED_EXTENSIONS, createKoseiEngineController } from './engine-controller.mjs';
import { parseRange } from './serial-planner.mjs';
import {
  createReviewKit, buildReportData, buildReportCsv, buildReportMarkdown, buildReportFiles, buildReportZip,
  buildStandaloneReportHtml, buildAnnotatedPdf, buildZip, safeFileBase,
} from './report-exporter.mjs';

const root = document.documentElement;
const $ = id => document.getElementById(id);
const kit = createReviewKit();
const { h, icon, num, unitWord } = kit;
const dropMode = root.dataset.drop === '1';

// ---------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------
let view = 'start', busy = '', message = null, startError = '', stopping = false, saved = true, stopped = false;
let pendingStart = false;      // サインインが済みしだい始める
let run = null;                // { startedAt, endedAt, localOnly, plan, cancelled, pending }
let wasRunning = false, clock = 0, scheduled = 0, desk = null, ribbon = null, shownDocs = '';

const controller = createKoseiEngineController({
  onStateChange: schedule,
  onFindingsChange: () => { saved = false; schedule(); },
  onReadyStateChange: schedule,
});
const boot = Promise.resolve().then(() => controller.init());
boot.catch(() => {});

function schedule() {
  if (scheduled) return;
  scheduled = setTimeout(() => { scheduled = 0; render(); }, 30);
}
const docs = () => { const d = controller.getDocuments() || {}; return { target: d.target || null, references: d.references || [] }; };
const status = () => controller.getStatus() || {};
const findingsNow = () => controller.getFindings() || [];
// 文書と設定の組。手動で取り込む回答が、いまの結果に足されるのか、置き換わるのかを見分ける。
const conditionKey = () => { const { target, references } = docs(); return JSON.stringify([[target, ...references].map(d => d && d.id), controller.getOptions()]); };
// 始める操作をしてからエンジンが動き出すまでの間も「実行中」とみなす（終わったように見せない）。
const isRunning = () => !!status().running || !!(run && run.pending);
const ready = () => { const s = controller.getReadyState(); return typeof s === 'string' ? { state: s } : s || {}; };
const needsSignin = () => ready().state === 'signin_required';
const textOf = error => String((error && error.message) || error || '').trim();
// 通信そのものが失敗したときは、Copilot ではなくアプリ本体（このパソコンの中のサーバー）が止まっている。
const isNetworkFailure = text => /failed to fetch|networkerror|load failed/i.test(String(text || ''));
const appLost = () => isNetworkFailure((ready().raw || {}).error);
const LOST = 'アプリ本体との接続が終了しました（再度起動してください）';
const isJapanese = language => /日本|^ja/i.test(String(language || ''));

// 画面の帯・見出し・書き出すレポートはすべてこの値を使う。
// 調べていない範囲をエンジンが挙げていなくても、検算だけ・失敗のときは必ず書く（問題なしに見せない）。
function coverage() {
  const base = controller.getCoverage(), { target } = docs();
  if (!run || !target || isRunning() || (base && base.uncheckedItems.length)) return base || null;
  const nothing = !base || !base.checkedUnitsLocal, failed = startError || status().last_error;
  if (!nothing && !run.localOnly && !failed) return base;
  const reason = !nothing ? 'AI による文章・論理のチェックは行っていません' : run.cancelled ? '始める前に中断したため、何も調べていません' : 'チェックを始められなかったため、何も調べていません';
  return { totalUnits: target.unitCount, ...(base || {}), isPartial: true, uncheckedItems: [{ unitNumber: 0, label: '文書全体', reason }] };
}
const reportSource = () => ({ ...docs(), findings: findingsNow(), coverage: coverage(), version: APP_VERSION, exportedAt: new Date().toISOString() });

// ---------------------------------------------------------------------
// 知らせ・小窓
// ---------------------------------------------------------------------
let toastTimer = 0;
function toast(text) {
  document.querySelector('.toast')?.remove();
  document.body.append(h('div', { class: 'toast', role: 'status', text }));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => document.querySelector('.toast')?.remove(), 4200);
}
function attention(key, text, label, action) {
  const old = document.querySelector('.attention');
  if (old && old.dataset.key === key) return;
  old?.remove();
  if (!key) return;
  document.body.append(h('div', { class: 'attention', role: 'alert', data: { key } }, h('span', { text }), h('button', { type: 'button', class: 'btn btn-line', text: label, onclick: action })));
}
function openDialog({ title, body, foot, onClose, wide }) {
  const close = () => dialog.close();
  const dialog = h('dialog', { 'aria-label': title, style: wide ? 'width:min(860px,calc(100vw - 32px))' : null },
    h('div', { class: 'dialog-head' }, h('h2', { text: title }), h('button', { type: 'button', class: 'icon-btn', 'aria-label': '閉じる', onclick: close }, icon('close'))),
    h('div', { class: 'dialog-body' }, body), foot ? h('div', { class: 'dialog-foot' }, foot(close)) : null);
  // 小窓の外側を押したら閉じる（文字を選んだまま外で指を離したときは閉じない）。
  let outside = false;
  dialog.addEventListener('pointerdown', event => { outside = event.target === dialog; });
  dialog.addEventListener('click', event => { if (outside && event.target === dialog) close(); });
  dialog.addEventListener('close', () => { dialog.remove(); if (onClose) onClose(); });
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
function ask({ title, text, yes, no = 'やめる' }) {
  return new Promise(resolve => {
    let answer = false;
    openDialog({
      title, body: h('p', { style: 'white-space:pre-line', text }), onClose: () => resolve(answer),
      foot: close => [h('button', { type: 'button', class: 'btn btn-plain', text: no, onclick: close }), h('button', { type: 'button', class: 'btn btn-line', text: yes, onclick: () => { answer = true; close(); } })],
    });
  });
}
function openPrivacy() {
  openDialog({
    title: 'Copilot に送る内容',
    body: [
      h('p', null, h('strong', { text: '送るもの' }), h('br'), '文書から読み取った文章です。金額や数値は、送る前にこのパソコンの中で記号（例: ⟦#ABC⟧）に置き換えます。'),
      h('p', null, h('strong', { text: '送らないもの' }), h('br'), '元のファイルと、置き換える前の金額・数値です。'),
      h('p', null, h('strong', { text: 'このパソコンの中だけで行うこと' }), h('br'), '合計の検算、日付と曜日の照合、日英の数値の照合は、送らずに計算します。'),
      h('p', { class: 'quiet', text: '会社名・人名などの言葉は置き換えません。送ってよい文書か迷うときは、「ローカル数値・表記チェックのみ今すぐ実行」を使ってください。' }),
    ],
  });
}

// ---------------------------------------------------------------------
// 文書の受け取り
// ---------------------------------------------------------------------
const EXTENSIONS = [...SUPPORTED_EXTENSIONS].map(e => '.' + String(e).replace(/^\./, '').toLowerCase());
const extensionOf = name => (/\.[^.]+$/.exec(String(name || '')) || [''])[0].toLowerCase();
function refuse(file) {
  const old = { '.doc': 'Word で .docx に', '.xls': 'Excel で .xlsx に', '.ppt': 'PowerPoint で .pptx に' }[extensionOf(file.name)];
  return failure(file, old ? `古い形式のため読めません。${old}保存し直してから置いてください。` : '対応していない形式です。PDF・Word・Excel・PowerPoint・テキストを置いてください。');
}
// 読めなかったファイルは 1 件ずつ「名前: 理由」で残す（理由の側にも名前があれば重ねない）。
function failure(file, error) {
  return `「${file.name}」: ${textOf(error).replace(`「${file.name}」は`, '') || '文書を読み取れませんでした。'}`;
}
async function languageOf(file) {
  const url = URL.createObjectURL(file);
  try { const { language } = await controller.detectLanguageFromUrl(url, file.name); return language === '不明' ? '' : String(language || ''); }
  finally { URL.revokeObjectURL(url); }
}
// 英語（または日英混在）の文書を対象に、日本語の文書を原文に割り当てる。
function assign(files, languages) {
  const guess = languages.map((l, i) => l || (/(?:^|[_\-. (])(?:ja|jp|jpn|日本語|和文)(?=[_\-. )]|$)/i.test(files[i].name) ? '日本語' : /(?:^|[_\-. (])(?:en|eng|english|英語|英文)(?=[_\-. )]|$)/i.test(files[i].name) ? '英語' : ''));
  const foreign = guess.findIndex(l => l && !isJapanese(l));
  const at = foreign < 0 ? 0 : foreign, mixed = foreign >= 0 && guess.some(isJapanese);
  return {
    target: files[at], references: files.filter((_, i) => i !== at),
    note: mixed ? '英語の文書をチェック対象、日本語の文書を原文にしました。逆のときは入れ替えてください。' : '言語だけでは役割を決められないため、1 つ目をチェック対象、残りを照合用の資料にしました。違うときは入れ替えてください。',
  };
}
async function work(label, task) {
  if (busy) { toast('いま読み込んでいます。終わるまでお待ちください。'); return false; }
  busy = label; message = null; render();
  try { await boot; await task(); return true; }
  catch (error) { message = { tone: 'error', text: textOf(error) || '文書を読み取れませんでした。' }; return false; }
  finally { busy = ''; render(); }
}
async function takeFiles(list, role) {
  const files = [...list];
  const good = files.filter(f => EXTENSIONS.includes(extensionOf(f.name)));
  const bad = files.filter(f => !good.includes(f)).map(refuse);
  const report = note => { if (note || bad.length) message = { tone: bad.length ? 'error' : '', text: [note, bad.length > 1 ? `次の ${bad.length} 件は読み込めませんでした。` : '', ...bad].filter(Boolean).join('\n') }; };
  // 結果の面には知らせを置く場所がないので、小窓で見せる。
  const refused = () => { report(''); if (view === 'work') { openDialog({ title: '読み込めませんでした', body: h('p', { style: 'white-space:pre-line;overflow-wrap:anywhere', text: message.text }) }); message = null; } render(); };
  if (!good.length) { if (bad.length) refused(); return; }
  if (view === 'work' && !(await leaveResults('置いた文書を読み込みますか？'))) return;
  const { target } = docs();
  await work(good.length > 1 ? `${good.length} 件の文書を読み取っています…` : `「${good[0].name}」を読み取っています…`, async () => {
    let note = '', loaded = 0;
    // 1 件が読めなくても残りは読み込み、読めなかったものはすべて理由を知らせる。
    const attempt = async (file, task) => { try { const result = await task(); loaded++; return result; } catch (error) { bad.push(failure(file, error)); return null; } };
    if (role === 'reference' && target) for (const file of good) await attempt(file, () => controller.addReferenceFile(file, file.name));
    else {
      const usable = [], languages = [];
      if (good.length === 1) usable.push(good[0]);
      else for (const file of good) { try { languages.push(await languageOf(file)); usable.push(file); } catch (error) { bad.push(failure(file, error)); } }
      if (usable.length === 1) await attempt(usable[0], () => controller.loadTargetFile(usable[0], usable[0].name));
      else if (usable.length) {
        const plan = assign(usable, languages);
        controller.clearReferences();
        if (await attempt(plan.target, () => controller.loadTargetFile(plan.target, plan.target.name))) {
          for (const file of plan.references) await attempt(file, () => controller.addReferenceFile(file, file.name));
          note = plan.note;
        }
      }
    }
    if (!loaded) { refused(); return; }
    run = null;
    report(note);
    go('setup');
  });
}
let pickRole = 'target';
function choose(role) {
  pickRole = role;
  $('file-input').value = '';
  $('file-input').click();
}
// 名前を付けずに進んだときの仮の名前。見出し記号などを除いた、最初の意味のある行から作る。
function titleFrom(text, fallback) {
  const { target, references } = docs(), used = new Set([target, ...references].filter(Boolean).map(d => d.fileName));
  let title = fallback;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^[\s|>#＃・●○■◆□▼▲◎※=]+/, '').replace(/^[-*+]\s+/, '').replace(/\*\*|__|`/g, '').replace(/^(?:件名|subject)\s*[:：]\s*/i, '').replace(/[|\s]+/g, ' ').replace(/[\s。．、,]+$/, '').trim();
    if (!/\p{L}.*\p{L}/u.test(line)) continue;
    const letters = [...line];
    title = letters.length > 24 ? letters.slice(0, 24).join('').trim() + '…' : line;
    break;
  }
  let name = title;
  for (let n = 2; used.has(name); n++) name = `${title} (${n})`;
  return name;
}
function openPaste(role) {
  const reference = role === 'reference';
  const name = h('input', { class: 'field', maxlength: '80', placeholder: '空のままなら、本文の最初の行から付けます' });
  const area = h('textarea', { class: 'field', rows: '12', placeholder: reference ? '日本語の原文をここに貼り付け' : 'メールや原稿の本文をここに貼り付け', 'aria-label': '本文' });
  const problem = h('p', { class: 'warn', hidden: true, role: 'alert' });
  openDialog({
    title: reference ? '日本語の原文を貼り付ける' : 'テキストを貼り付ける',
    body: [area, h('label', null, h('span', { class: 'quiet', text: '文書の名前' }), name), problem],
    foot: close => [h('button', { type: 'button', class: 'btn btn-plain', text: 'やめる', onclick: close }), h('button', {
      type: 'button', class: 'btn btn-main', text: 'この内容で進む', async onclick() {
        if (!area.value.trim()) { problem.textContent = '本文が空です。チェックする文章を貼り付けてください。'; problem.hidden = false; area.focus(); return; }
        const text = area.value, title = name.value.trim() || titleFrom(text, reference ? '貼り付けた日本語原文' : '貼り付けたテキスト');
        close();
        await work('貼り付けた文章を読み取っています…', async () => {
          if (reference) await controller.addReferenceText(text, title); else await controller.loadTargetText(text, title);
          run = null;
          go('setup');
        });
      },
    })],
  });
  area.focus();
}
function acceptDrops(element, role) {
  let depth = 0;
  const files = event => event.dataTransfer && [...event.dataTransfer.types].includes('Files');
  element.addEventListener('dragenter', event => { if (files(event)) { depth++; element.classList.add('is-over'); } });
  element.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; element.classList.remove('is-over'); } });
  element.addEventListener('drop', event => {
    depth = 0; element.classList.remove('is-over');
    if (!files(event)) return;
    event.preventDefault(); event.stopPropagation();
    takeFiles(event.dataTransfer.files, role);
  });
}

// ---------------------------------------------------------------------
// 確かめて始める面
// ---------------------------------------------------------------------
const FORMAT_GROUPS = [['PDF', ['.pdf']], ['Word', ['.docx']], ['Excel', ['.xlsx', '.xlsm', '.csv', '.tsv']], ['PowerPoint', ['.pptx']], ['テキスト', ['.txt', '.md']]];
// 最初の面の「対応形式」。受け付ける一覧から作り、表記と実際をずらさない。
const formatLine = () => FORMAT_GROUPS.map(([label, list]) => [label, list.filter(e => EXTENSIONS.includes(e))]).filter(([, list]) => list.length).map(([label, list]) => (label === 'PDF' ? label : `${label} (${list.join(', ')})`)).join(' / ');
const FORMATS = { pdf: 'PDF', docx: 'Word', xlsx: 'Excel', xlsm: 'Excel', csv: 'CSV', tsv: 'TSV', pptx: 'PowerPoint', txt: 'テキスト', md: 'テキスト', text: 'テキスト' };
function factsOf(doc) {
  const out = [], sheet = unitWord(doc) === 'シート';
  if (unitWord(doc) !== 'セクション') out.push(`全 ${num(doc.unitCount)} ${unitWord(doc)}`);
  if (doc.totalChars && !sheet) out.push(`約 ${num(doc.totalChars >= 1000 ? Math.round(doc.totalChars / 100) * 100 : doc.totalChars)} 文字`);
  if (doc.tableCount) out.push(`表 ${num(doc.tableCount)} 件`);
  return out.join(' ・ ');
}
// 読み取れなかったところを、理由ごとにまとめて知らせる。
function warningsOf(doc) {
  const reasons = new Map();
  for (const item of doc.uncheckedReasons || []) {
    const { label = '', reason = '' } = typeof item === 'string' ? { reason: item } : item;
    if (reason) reasons.set(reason, [...(reasons.get(reason) || []), label].filter(Boolean));
  }
  return [...reasons].slice(0, 4).map(([reason, places]) => (places.length ? `${places.slice(0, 5).join('・')}${places.length > 5 ? ` ほか ${num(places.length - 5)} か所` : ''}：` : '') + reason);
}
const passText = p => (typeof p === 'string' ? p : (p && (p.label || p.title || p.description)) || '');
const DEPTHS = [['quick', 'クイック'], ['standard', '標準（推奨）'], ['thorough', '徹底']];
// 「1」「2」が文書のどこを指すかの対応。ページ番号で分かる PDF と、1 つしかない文書では要らない。
function placesOf(doc) {
  if (doc.unitCount < 2 || unitWord(doc) === 'ページ') return [];
  return (doc.units || []).map(unit => {
    const blocks = unit.blocks || [], block = blocks.find(b => !b.table && /^(?:heading|title)/i.test(b.type || '') && b.text) || blocks.find(b => !b.table && String(b.text || '').trim());
    return { number: unit.unitNumber, text: unit.sheetName ? unit.sheetName + (unit.hidden ? '（非表示）' : '') : String((block && block.text) || unit.plainText || '').replace(/\s+/g, ' ').trim().slice(0, 60) || '（文字なし）' };
  });
}
const RANGE = /^\s*(?:すべて|\d+\s*(?:[-–〜~]\s*\d+)?(?:\s*[,、]\s*\d+\s*(?:[-–〜~]\s*\d+)?)*)?\s*$/;

let setup = null;
function buildSetup() {
  const el = {};
  el.message = h('p', { class: 'warn', role: 'status', hidden: true, style: 'white-space:pre-line' });
  el.recover = h('div', { class: 'warn', hidden: true });
  el.name = h('h1', { class: 'doc-name' });
  el.facts = h('div', { class: 'doc-facts' });
  el.warnings = h('div');
  el.swap = h('button', { type: 'button', class: 'btn btn-line', text: '⇄ 対象と原文を入れ替える', onclick: () => work('入れ替えています…', () => controller.swapTargetAndFirstReference()) });
  el.target = h('section', { class: 'sheet drop-target', 'aria-label': 'チェックする文書' }, h('p', { class: 'eyebrow', text: 'チェックする文書' }), el.name, el.facts, el.warnings,
    h('div', { class: 'doc-actions' }, el.swap, h('button', { type: 'button', class: 'btn btn-plain', text: '別のファイルに替える', onclick: () => choose('target') })));
  el.sourceTitle = h('h2');
  el.sourceLead = h('p', { class: 'quiet' });
  el.sourceOpen = h('button', { type: 'button', class: 'btn btn-plain', text: '＋ 照合用の元資料・参照ファイルを追加する（任意）', 'aria-expanded': 'false', onclick: () => { sourceOpen = true; render(); el.pick.focus(); } });
  el.list = h('ul', { class: 'source-list' });
  el.pick = h('button', { type: 'button', class: 'btn btn-line', text: 'ファイルを選ぶ', onclick: () => choose('reference') });
  el.add = h('div', { class: 'source-add drop-target' }, h('span', { text: 'ここにドロップ' }), el.pick, h('button', { type: 'button', class: 'btn btn-plain', text: 'テキストを貼り付ける', onclick: () => openPaste('reference') }));
  el.sourceBody = h('div', null, el.sourceTitle, el.sourceLead, el.list, el.add);
  el.source = h('section', { class: 'source', 'aria-label': '照合する原文' }, el.sourceOpen, el.sourceBody);

  el.depths = DEPTHS.map(([key, label]) => h('button', { type: 'button', role: 'radio', data: { key }, text: label, onclick: () => setOptions({ depth: key }) }));
  const depthRow = h('div', { class: 'segment', role: 'radiogroup', 'aria-label': 'チェックの深さ' }, el.depths);
  depthRow.addEventListener('keydown', event => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key], i = el.depths.indexOf(document.activeElement);
    if (!step || i < 0) return;
    event.preventDefault();
    const next = el.depths[(i + step + 3) % 3];
    next.click(); next.focus();
  });
  el.range = h('input', { class: 'field', 'aria-describedby': 'range-problem', oninput: () => { el.rangeProblem.hidden = RANGE.test(el.range.value); }, onchange: () => { if (RANGE.test(el.range.value)) setOptions({ pageRange: el.range.value.replace(/すべて/, '').trim() }); } });
  el.rangeProblem = h('p', { class: 'warn', id: 'range-problem', hidden: true, text: '「1-5, 8」のように、番号と範囲で入力してください。' });
  el.rangeLabel = h('span'); el.rangeTotal = h('span', { class: 'range-total' });
  el.rangeFixed = h('p', { class: 'range-fixed' });
  el.guideList = h('ol');
  el.guide = h('details', { class: 'range-guide' }, h('summary', { text: '番号と内容の対応を見る' }), el.guideList);
  el.by = {};
  const check = (key, label) => {
    const box = h('input', { type: 'checkbox', onchange: () => setOptions({ checks: { ...options().checks, [key]: box.checked } }) });
    el[key] = box;
    el.by[key] = h('span', { class: 'check-by' });
    return h('label', { class: 'check' }, box, h('span', { text: label }), el.by[key]);
  };
  el.alignRow = null;
  const text = check('text', '文章・表現・論理'), numeric = check('numeric', '数値・表・日付');
  el.alignRow = check('reference', '原文との整合');
  el.plan = h('div', { class: 'plan', 'aria-live': 'polite' });
  el.start = h('button', { type: 'button', class: 'btn btn-main', text: 'チェックを開始', onclick: () => start(false) });
  el.reason = h('div', { class: 'start-reason', hidden: true });
  el.local = h('button', { type: 'button', class: 'btn btn-line', text: 'ローカル数値・表記チェックのみ今すぐ実行', onclick: () => start(true) });
  $('view-setup').append(h('div', { class: 'setup' },
    h('div', { class: 'setup-docs' }, el.recover, el.message, el.target, el.source),
    h('div', { class: 'setup-side' },
      h('div', { class: 'setup-group' }, h('span', { class: 'label', text: 'チェックの深さ' }), depthRow),
      h('div', { class: 'setup-group' }, h('label', { class: 'label', for: 'check-range' }, el.rangeLabel, el.rangeTotal), el.range, el.rangeFixed, el.rangeProblem, el.guide),
      h('fieldset', null, h('legend', { text: 'チェックする観点' }), text, numeric, el.alignRow),
      el.plan, h('div', { class: 'start-block' }, el.reason, el.start, el.local))));
  el.range.id = 'check-range';
  acceptDrops(el.target, 'target');
  acceptDrops(el.add, 'reference');
  return el;
}
let sourceOpen = false;
function options() {
  const o = controller.getOptions() || {};
  return { depth: 'standard', pageRange: '', referenceRanges: {}, ...o, checks: { text: true, numeric: true, reference: true, ...(o.checks || {}) } };
}
function setOptions(partial) { controller.setOptions(partial); render(); }
// AI に頼む観点（文章・原文との整合）を選んでいなければ、数値の検算だけをこのパソコンの中で行う。
function numericOnly() {
  const { checks } = options();
  return !!checks.numeric && !checks.text && !(checks.reference && docs().references.length);
}

function renderSetup() {
  const { target, references } = docs();
  if (!target) return;
  setup = setup || buildSetup();
  const el = setup, o = options(), state = ready().state, japanese = isJapanese(target.language || target.languageLabel);
  el.message.hidden = !message && !busy;
  el.message.textContent = busy || (message && message.text) || '';
  el.message.dataset.tone = !busy && message ? message.tone : '';
  el.name.textContent = target.fileName;
  el.facts.replaceChildren(h('span', { class: 'badge', text: FORMATS[target.format] || String(target.format || '').toUpperCase() }), h('span', { text: factsOf(target) }), h('span', { text: target.languageLabel || '' }));
  el.warnings.replaceChildren(...warningsOf(target).map(text => h('p', { class: 'warn', text })));
  el.swap.hidden = !references.length;

  const open = sourceOpen || references.length > 0 || !japanese;
  el.sourceOpen.hidden = open;
  el.sourceBody.hidden = !open;
  el.sourceTitle.textContent = japanese ? '照合用の元資料・参照ファイル' : '日本語の原文を添える';
  el.sourceLead.textContent = japanese ? '任意です。元資料と食い違う数値や記述を探します。' : '任意です。訳抜け・数値の単位換算・意味のズレを照合します。';
  el.list.hidden = !references.length;
  const listKey = JSON.stringify([references.map(d => d.id), o.referenceRanges]);
  if (el.list.dataset.key !== listKey && !el.list.contains(document.activeElement?.closest('input'))) {
    el.list.dataset.key = listKey;
    el.list.replaceChildren(...references.map(doc => {
      const range = h('input', { class: 'field field-small', placeholder: '自動', value: o.referenceRanges[doc.id] || '', 'aria-label': `「${doc.fileName}」の使う範囲`, onchange: () => {
        if (!RANGE.test(range.value)) { toast('範囲は「1-5, 8」のように入力してください。'); range.focus(); return; }
        setOptions({ referenceRanges: { ...options().referenceRanges, [doc.id]: range.value.replace(/すべて/, '').trim() } });
      } });
      return h('li', { class: 'source-item' }, h('strong', { text: doc.fileName }), h('span', { class: 'quiet', text: [FORMATS[doc.format], factsOf(doc), doc.languageLabel].filter(Boolean).join(' ・ ') }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `「${doc.fileName}」を外す`, onclick: () => { controller.removeReference(doc.id); render(); } }, icon('close')),
        doc.unitCount > 1 ? h('label', { class: 'source-range' }, h('span', { text: `使う${unitWord(doc)}` }), range) : null, warningsOf(doc).map(text => h('p', { class: 'warn', text })));
    }));
  }
  for (const button of el.depths) { const on = button.dataset.key === o.depth; button.setAttribute('aria-checked', String(on)); button.tabIndex = on ? 0 : -1; }
  if (document.activeElement !== el.range) { el.range.value = o.pageRange || ''; el.rangeProblem.hidden = true; }
  const word = unitWord(target), units = target.unitCount, several = units > 1;
  el.rangeLabel.textContent = word + '範囲';
  el.rangeTotal.textContent = several ? `全 ${num(units)} ${word}` : '';
  el.range.placeholder = `すべて（例: ${units > 7 ? '1-5, 8' : units > 2 ? `1-${units - 1}` : '1'}）`;
  el.range.hidden = !several;
  el.rangeFixed.hidden = several;
  el.rangeFixed.textContent = `${word === 'セクション' ? '全文' : '全体'}（1${word}）`;
  if (el.guide.dataset.doc !== target.id) {
    const places = placesOf(target);
    el.guide.dataset.doc = target.id;
    el.guide.open = false;
    el.guide.hidden = !places.length;
    el.guideList.replaceChildren(...places.map(p => h('li', { title: p.text }, h('b', { text: String(p.number) }), h('span', { text: p.text }))));
  }
  for (const key of ['text', 'numeric', 'reference']) el[key].checked = o.checks[key] !== false;
  el.alignRow.hidden = !references.length;

  const none = !o.checks.text && !o.checks.numeric && !(o.checks.reference && references.length), localRun = numericOnly();
  el.by.text.textContent = 'AIチェック';
  el.by.numeric.textContent = localRun || !o.checks.numeric ? 'このパソコンで検算' : 'このパソコンで検算 ＋ AIチェック';
  el.by.reference.textContent = 'このパソコンで数値照合 ＋ AIチェック';
  const plan = controller.previewPlan() || {}, passes = localRun || none ? 0 : Number(plan.estimatedAiPasses) || 0;
  let warnings = plan.warnings || [];
  // 検算だけのときは AI の回数に関する案内を出さず、範囲の書き間違いだけを知らせる。
  if (localRun) { warnings = []; try { parseRange(o.pageRange, units); } catch (error) { warnings = [textOf(error)]; } }
  el.plan.replaceChildren(...(none ? [] : [h('p', null, o.checks.numeric ? 'ローカル数値・日付検算（即時）' : 'ローカル表記チェック（即時）', ' ＋ ', h('strong', { text: `AIチェック ${num(passes)} 回` }), passes ? '（数値は自動マスク保護）' : ''),
    passes ? h('ul', null, (plan.passDescriptions || []).slice(0, 5).map((p, i) => h('li', { text: `${i + 1}. ${passText(p)}` }))) : null,
    passes ? h('p', { class: 'plan-note', text: `回数は、深さと文書${references.length ? '・原文' : ''}の長さで決まります。` }) : localRun ? h('p', { class: 'plan-note', text: `「文章・表現・論理」${references.length ? 'か「原文との整合」' : ''}を選ぶと、AIチェックも行います。` }) : null]).filter(Boolean),
    ...warnings.map(w => h('p', { class: 'warn', text: passText(w) })));

  el.start.disabled = !!busy || none || pendingStart;
  el.start.textContent = pendingStart ? 'サインインを待っています' : 'チェックを開始';
  el.local.disabled = !!busy;
  el.local.hidden = localRun;   // 「チェックを開始」がそのまま検算だけになる
  const why = none ? 'チェックする観点を 1 つ以上選んでください。' : startError ? friendly(startError)
    : pendingStart ? '開いた Edge で会社のアカウントにサインインしてください。済むと自動で始まります。'
    : appLost() ? LOST + '。' : localRun ? '' : state === 'signin_required' ? 'AI チェックには Copilot へのサインインが必要です。' : state === 'error' ? 'Copilot に接続できていません。数値と表記のチェックはこのまま実行できます。' : '';
  el.reason.hidden = !why;
  el.reason.replaceChildren(...(why ? [h('p', { class: 'warn', text: why }), pendingStart ? h('button', { type: 'button', class: 'btn btn-plain', text: '待つのをやめる', onclick: () => { pendingStart = false; render(); } })
    : state === 'signin_required' ? h('button', { type: 'button', class: 'btn btn-signin', text: 'Copilot にサインイン', onclick: signin }) : ''] : []));
  renderRecover(el.recover);
}

// ---------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------
function friendly(error) {
  const text = String(error || '');
  if (/428|sign-?in|サインイン/i.test(text)) return 'Copilot へのサインインが必要なため、AI チェックを実行できませんでした。';
  if (isNetworkFailure(text)) return 'アプリの本体と通信できませんでした。「PDF校正アシスト起動.cmd」から起動し直してください。';
  return text;
}
async function signin() { try { await controller.openSignin(); } catch (error) { toast('サインインの画面を開けませんでした。' + friendly(textOf(error))); } }
async function start(localOnly) {
  if (busy || isRunning()) return;
  if (setup && !RANGE.test(setup.range.value)) { setup.rangeProblem.hidden = false; setup.range.focus(); return; }
  localOnly = localOnly || numericOnly();
  if (!localOnly && needsSignin()) { pendingStart = true; render(); await signin(); return; }
  pendingStart = false;
  begin(localOnly, () => (localOnly ? controller.runLocalChecksOnly() : controller.startReview('full')));
}
function begin(localOnly, task) {
  startError = ''; message = null; stopping = false;
  const mine = run = { startedAt: Date.now(), endedAt: 0, localOnly, cancelled: false, pending: true, key: conditionKey(), plan: controller.previewPlan() || {} };
  go('work');
  Promise.resolve().then(task).catch(error => { startError = textOf(error) || 'チェックを開始できませんでした。'; }).finally(() => { mine.pending = false; render(); });
}
async function stopRun() {
  if (stopping || !isRunning()) return;
  stopping = true;
  if (run) run.cancelled = true;
  render();
  try { await controller.cancelReview(); } catch (error) { stopping = false; if (run) run.cancelled = false; toast('中断できませんでした。' + friendly(textOf(error))); }
  render();
}
async function untilStopped(seconds = 40) {
  const limit = Date.now() + seconds * 1000;
  while (isRunning() && Date.now() < limit) await new Promise(done => setTimeout(done, 200));
  if (isRunning()) throw new Error('チェックを止められませんでした。少し待ってから、もう一度お試しください。');
}
// 結果から離れる前の確認。離れてよければ true。
async function leaveResults(next = '新しい文書の選択画面に戻りますか？') {
  const running = isRunning(), count = findingsNow().length;
  if (running && !(await ask({ title: 'チェックを中断しますか', text: 'いまのチェックを途中で止めて、別の文書に移ります。', yes: '中断して移る', no: '続ける' }))) return false;
  // 書き出したあとでも、押し間違いで結果が消えないように必ず確かめる。
  if (!running && !(await ask({ title: '結果を閉じますか', text: `現在のチェック結果を閉じて、${next}\n${count && !saved ? `指摘 ${num(count)} 件は、まだ保存していません。` : ''}もう一度見るには、チェックのやり直しが必要です。`, yes: count && !saved ? '保存せずに閉じる' : '閉じる', no: '結果に戻る' }))) return false;
  try { if (running) { await stopRun(); await untilStopped(); } } catch (error) { toast(textOf(error)); return false; }
  return true;
}
function clearDocuments() {
  controller.clearAll();
  run = null; message = null; startError = ''; pendingStart = false; sourceOpen = false; saved = true;
  go('start');
}
async function newDocument() {
  if (view === 'work' && !(await leaveResults())) return;
  clearDocuments();
  $('choose-file').focus();
}
async function exitApp() {
  const running = isRunning(), kept = !!recoverable() || (view === 'work' && !saved && findingsNow().length > 0);
  if (!(await ask({ title: 'アプリを終了しますか', text: running ? 'チェックを中断して終了します。途中までの結果は残りません。' : kept ? '保存していないチェック結果は、終了すると残りません。' : 'この画面と、裏で動いている処理を終わらせます。', yes: '終了する' }))) return;
  try {
    let body = {};
    if (running) {
      const job = status().job_id;
      await stopRun(); await untilStopped();
      const done = job ? await controller.acknowledgeCancelled(job) : null;
      if (job) body = { shutdown_intent_job_id: job, shutdown_intent_chain_id: (done && (done.chain_id || done.recovery_chain_id)) || '' };
    } else if (recoverable()) await controller.discardRecoverableJob();
    const response = await fetch('/__shutdown', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || '終了できませんでした。少し待ってから、もう一度お試しください。');
    stopped = true; root.dataset.koseiStartup = 'stopped';
    clearInterval(heartbeat); controller.destroy(); $('app').remove();
    document.body.append(h('div', { class: 'stopped', role: 'status' }, h('h2', { text: 'アプリを終了しました' }), h('p', { text: 'このタブは閉じて構いません。' })));
  } catch (error) { toast(friendly(textOf(error))); }
}

// ---------------------------------------------------------------------
// 前回の結果の復元
// ---------------------------------------------------------------------
const recoverable = () => { const info = controller.getRecoverableInfo(); return info && info.recoverable !== false ? info : null; };
let recoverLater = false;
function recoverButtons() {
  return [h('button', { type: 'button', class: 'btn btn-line', text: '復元', onclick: restore }), h('button', { type: 'button', class: 'btn btn-plain', text: '破棄', async onclick() {
    if (!(await ask({ title: '前回の結果を破棄しますか', text: '前回のチェック結果を消します。あとから復元できません。', yes: '破棄する' }))) return;
    try { await controller.discardRecoverableJob(); } catch (error) { toast(friendly(textOf(error))); }
    render();
  } })];
}
async function restore() {
  await work('前回の結果を復元しています…', async () => {
    const name = (recoverable() || {}).target_file_name, restored = await controller.restoreRecoverableJob();
    if (restored !== false && docs().target) { run = { startedAt: 0, endedAt: 0, localOnly: false, cancelled: false, plan: controller.previewPlan() || {} }; go('work'); }
    else message = { tone: '', text: `${name ? `「${name}」` : '前回と同じ文書'}を読み込んでから「復元」を押すと、結果の続きを表示できます。日本語の原文を使ったときは、原文も一緒に置いてください。` };
  });
}
function renderRecover(box) {
  const show = !!recoverable() && !recoverLater;
  if (box.hidden === !show) return;
  box.hidden = !show;
  box.replaceChildren(...(show ? [h('span', { text: '前回のチェック結果が残っています。' }), ' ', ...recoverButtons()] : []));
}

// ---------------------------------------------------------------------
// 校正デスク
// ---------------------------------------------------------------------
const pdfs = new Map();
let pdfLibrary = null;
function pdfjs() {
  if (!pdfLibrary) pdfLibrary = (async () => {
    for (const proto of [Map.prototype, WeakMap.prototype]) if (!proto.getOrInsertComputed) Object.defineProperty(proto, 'getOrInsertComputed', { configurable: true, writable: true, value(key, make) { if (!this.has(key)) this.set(key, make(key)); return this.get(key); } });
    const lib = await import('../pdfjs/build/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('../pdfjs/build/pdf.worker.compat.mjs', import.meta.url).href;
    return lib;
  })();
  return pdfLibrary;
}
function getPdf(doc) {
  if (doc.pdfContext && doc.pdfContext.getPage) return Promise.resolve(doc.pdfContext);
  if (!pdfs.has(doc.id)) {
    const loading = pdfjs().then(lib => lib.getDocument({ data: new Uint8Array(doc.rawBytes).slice(), cMapUrl: new URL('../pdfjs/cmaps/', import.meta.url).href, cMapPacked: true, useSystemFonts: true }).promise);
    loading.catch(() => pdfs.delete(doc.id));
    pdfs.set(doc.id, loading);
  }
  return pdfs.get(doc.id);
}
function buildWork() {
  ribbon = kit.createRibbon({ onCancel: stopRun });
  desk = kit.createDesk({
    getPdf, copy: text => navigator.clipboard.writeText(text),
    onStatus: (id, next) => { controller.setFindingStatus(id, next); saved = false; },
  });
  $('view-work').append(ribbon.element, desk.element);
}
const clean = text => String(text || '').replace(/パケット/g, 'チェック').replace(/ステージ|ワーカー/g, '').trim();
function progressOf(now) {
  const plan = (run && run.plan) || {}, p = now.progress || {};
  const total = run && run.localOnly ? 0 : Number(p.total) || Number(plan.estimatedAiPasses) || 0;
  const done = Math.min(total, Number(p.done) || 0), local = controller.getCoverage();
  return { total, done, current: Math.min(total, done + 1), localDone: !now.running || !!now.localDone || !!(local && local.checkedUnitsLocal), label: clean(p.stage_label) || passText((plan.passDescriptions || [])[done]) };
}
function elapsed() {
  if (!run || !run.startedAt) return '';
  const s = Math.max(0, Math.round(((run.endedAt || Date.now()) - run.startedAt) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function renderWork(now) {
  if (!desk) buildWork();
  const { target, references } = docs(), running = !!now.running, p = progressOf(now), cov = coverage();
  const error = !running && (startError || now.last_error) && !(run && run.cancelled) ? friendly(startError || now.last_error) : '';
  const passes = Array.from({ length: Math.min(p.total, 8) }, (_, i) => ({ state: i < p.done || (!running && !error && !(cov && cov.isPartial)) ? 'done' : running ? (p.localDone && i === p.done ? 'active' : 'wait') : 'failed', label: passText(((run && run.plan && run.plan.passDescriptions) || [])[i]) || `AIチェック ${i + 1} 回目`, short: `AI ${i + 1}` }));
  const localOnly = run && run.localOnly;
  ribbon.update({
    running, stopping, coverage: cov, doc: target, error, elapsed: running ? elapsed() : '',
    steps: run && run.startedAt ? [{ state: p.localDone ? 'done' : 'active', label: 'このパソコンの中での検算', short: '検算' }, ...passes] : [],
    text: running ? (!p.localDone ? '数値・日付・合計を検算しています' : p.total ? `AIチェック ${p.current} / ${p.total}：${p.label || '文章を確認しています'}` : '確認しています') : '',
    detail: running && p.localDone ? 'ローカル検算完了' : '',
    action: !running && localOnly && numericOnly() ? { label: '観点を選び直す', run: () => go('setup') } : !running && (localOnly || error || (run && run.cancelled)) ? { label: localOnly ? 'AIチェックも実行' : error ? '設定に戻る' : 'もう一度チェック', run: () => { go('setup'); if (localOnly || !error) start(false); } } : null,
  });
  desk.setProgress({ coverage: cov, running });
  const key = [target, ...references].map(d => d && d.id).join('|');
  if (shownDocs !== key) { shownDocs = key; desk.setDocuments({ target, references }); }
  desk.setFindings(findingsNow());
}

// ---------------------------------------------------------------------
// 書き出し
// ---------------------------------------------------------------------
function download(name, data, type) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
const OUTPUTS = {
  async html(source, base) { download(`${base}_校正結果.html`, await buildStandaloneReportHtml(source), 'text/html;charset=utf-8'); return 'HTML レポートを保存しました。'; },
  async csv(source, base) { download(`${base}_校正結果.csv`, buildReportCsv(buildReportData(source)), 'text/csv;charset=utf-8'); return 'CSV を保存しました。'; },
  async json(source, base) { download(`${base}_校正結果.json`, JSON.stringify(buildReportData(source), null, 2), 'application/json'); return 'JSON を保存しました。'; },
  async markdown(source) { await navigator.clipboard.writeText(buildReportMarkdown(buildReportData(source))); return 'Markdown をコピーしました。'; },
  async pdf(source, base) {
    const result = await buildAnnotatedPdf(source, await getPdf(source.target));
    download(`${base}_注釈付き.pdf`, result.bytes, 'application/pdf');
    return '注釈付き PDF を保存しました。印か番号を選ぶと、指摘の理由を読めます。' + (result.notes ? `場所を特定できない ${num(result.notes)} 件は、ページの右端に番号で入れました。` : '');
  },
  async folder(source, base, parent) {
    if (parent) {
      const { writeReportFolder } = await import('./report-folder.mjs'), set = await buildReportFiles(source);
      return `「${await writeReportFolder(parent, set.folderName, set.files)}」フォルダに保存しました。`;
    }
    const zip = await buildReportZip(source);
    download(zip.fileName, zip.bytes, 'application/zip');
    return 'レポート一式を ZIP で保存しました。すべて展開してから開いてください。';
  },
};
async function output(kind) {
  let parent = null;
  if (kind === 'folder' && window.showDirectoryPicker) {
    try { parent = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch (error) { if (error && error.name === 'AbortError') return; }
  }
  const source = reportSource();
  try { const text = await OUTPUTS[kind](source, safeFileBase(source.target.fileName), parent); saved = true; toast(text); }
  catch (error) { console.error(error); toast('保存できませんでした。' + textOf(error)); }
}

// ---------------------------------------------------------------------
// 手動入出力（オフライン補助）
// ---------------------------------------------------------------------
async function openManual() {
  const { target } = docs();
  if (!target) { toast('先に、チェックする文書を置いてください。'); return; }
  if (isRunning()) { toast('チェックが終わってから開いてください。'); return; }
  // 開いて閉じるだけなら、画面の結果も進み具合も変えない。変えるのは、回答を取り込んだときだけ。
  let packets;
  try { packets = controller.buildManualPromptPackage().packets || []; }
  catch (error) { toast('依頼文を作れませんでした。' + textOf(error)); return; }
  if (!packets.length) { toast('いまの設定では、AI に渡す依頼文はありません。'); return; }
  let at = 0;
  const idOf = p => String(p.packet_id || ''), promptOf = p => String(p.prompt || ''), bodyOf = p => String(p.text || '');
  const select = h('select', { class: 'field', 'aria-label': '依頼文の番号', onchange: () => { at = Number(select.value); area.value = ''; note.hidden = true; } }, packets.map((p, i) => h('option', { value: String(i), text: `${i + 1} / ${packets.length}　${clean(p.label) || '依頼文'}` })));
  const area = h('textarea', { class: 'field', rows: '9', placeholder: 'AI の回答をそのまま貼り付け', 'aria-label': 'AI の回答' });
  const note = h('p', { class: 'warn', hidden: true, role: 'status' });
  const say = (text, tone) => { note.textContent = text; note.dataset.tone = tone || ''; note.hidden = false; };
  const whole = p => [promptOf(p), bodyOf(p)].filter(Boolean).join('\n\n');
  openDialog({
    title: '手動入出力（オフライン補助）', wide: true,
    body: [
      h('p', { class: 'quiet', text: '依頼文の数値は記号に置き換えてあります。AI に貼り付けて、返ってきた回答をここに戻してください。' }),
      h('div', { class: 'setup-group' }, h('strong', { text: '1. 依頼文を渡す' }), select, h('div', { class: 'intake-actions', style: 'margin-top:10px' },
        h('button', { type: 'button', class: 'btn btn-line', text: '依頼文をコピー', async onclick() { try { await navigator.clipboard.writeText(whole(packets[at])); say('コピーしました。AI の入力欄に貼り付けてください。'); } catch { say('コピーできませんでした。ZIP で保存してください。', 'error'); } } }),
        h('button', { type: 'button', class: 'btn btn-line', text: 'すべての依頼文を ZIP で保存', onclick() {
          const files = packets.map((p, i) => ({ name: `依頼文_${String(i + 1).padStart(2, '0')}.txt`, bytes: new TextEncoder().encode('﻿' + whole(p)) }));
          download(`${safeFileBase(target.fileName)}_依頼文.zip`, buildZip(files), 'application/zip');
          say('ZIP を保存しました。');
        } }))),
      h('div', { class: 'setup-group' }, h('strong', { text: '2. 回答を取り込む' }), area), note],
    foot: close => [h('button', { type: 'button', class: 'btn btn-plain', text: '閉じる', onclick: close }), h('button', { type: 'button', class: 'btn btn-line', text: '回答を取り込む', async onclick() {
      if (!area.value.trim()) { say('回答が空です。AI の回答を貼り付けてください。', 'error'); area.focus(); return; }
      // 同じ条件で、まだ回答の無い依頼文なら足されるだけ。AI の結果が消えるときに限って確かめる。
      const id = idOf(packets[at]), key = conditionKey(), waiting = !!run && run.key === key && controller.getPackets().some(p => p.packet_id === id && p.status !== 'done');
      const replaces = !waiting && (findingsNow().some(f => f.source !== 'local') || (controller.getCoverage() || {}).checkedUnitsAi > 0);
      if (replaces && !(await ask({ title: 'AI の結果を置き換えますか', text: 'いま表示している AI の指摘は消え、手動で取り込む結果に置き換わります。残したいときは、先に「結果を出力」で保存してください。', yes: '置き換えて取り込む' }))) return;
      try {
        const count = findingsNow().length;
        await controller.importManualResponseText(area.value, id);
        const after = findingsNow().length;
        run = { startedAt: 0, endedAt: 0, localOnly: false, cancelled: false, key, plan: controller.previewPlan() || {} };
        area.value = '';
        go('work');
        say(`取り込みました。指摘は ${num(after)} 件です${replaces ? '' : `（${num(Math.max(0, after - count))} 件増えました）`}。`);
        if (at < packets.length - 1) { at++; select.value = String(at); }
      } catch (error) { say('取り込めませんでした。' + textOf(error), 'error'); }
    } })],
  });
}

// ---------------------------------------------------------------------
// 描画
// ---------------------------------------------------------------------
function go(next) {
  view = next;
  root.dataset.view = next;
  render();
}
function renderCopilot() {
  const state = appLost() ? 'lost' : String(ready().state || 'unknown'), slot = $('copilot');
  if (slot.dataset.state === state) return;
  slot.dataset.state = state;
  slot.replaceChildren(state === 'signin_required' ? h('button', { type: 'button', class: 'btn btn-signin', text: 'Copilot にサインイン', onclick: signin })
    : h('span', { class: 'copilot-state', role: 'status', data: { state }, title: state === 'ready' ? 'Copilot 準備完了' : state === 'lost' ? LOST : '', text: state === 'ready' ? 'Copilot 準備完了' : state === 'lost' ? 'アプリ本体の接続終了' : state === 'error' ? 'Copilot 未接続' : 'Copilot 接続準備中' }));
}
let topbarKey = '';
function renderTopbar(now) {
  const { target } = docs(), recover = view === 'start' && !!recoverable();
  let line = '';
  if (view === 'work' && now.running) {
    const p = progressOf(now);
    line = !p.localDone ? `検算しています（${elapsed()}）` : `ローカル検算完了${p.total ? ` ・ AIチェック ${p.current} / ${p.total} を実行中` : ''}（${elapsed()}）`;
  } else if (view === 'work' && run && run.startedAt) line = run.localOnly ? 'ローカル検算のみ完了' : run.cancelled ? '中断しました' : startError || now.last_error ? '最後まで終わりませんでした' : `チェック完了${run.endedAt ? `（${elapsed()}）` : ''}`;
  else if (target && view !== 'start') line = factsOf(target);
  const key = JSON.stringify([view, target && target.id, line, recover]);
  if (key === topbarKey) return;
  topbarKey = key;
  const box = $('topbar-doc');
  if (recover) box.replaceChildren(h('div', { class: 'recover' }, h('span', { text: '前回のチェック結果が残っています' }), recoverButtons()));
  else if (view === 'start' || !target) box.replaceChildren();
  else box.replaceChildren(h('strong', { text: target.fileName, title: target.fileName }), h('span', { text: line }));
}
function render() {
  if (stopped) return;
  const now = { ...status(), running: isRunning() }, running = now.running;
  if (now.running && run && status().running) run.pending = false;
  // 自動操作や復元で始まったときも、同じ流れで見せる。
  if (running && !wasRunning) {
    if (!run || run.endedAt) run = { startedAt: Date.now(), endedAt: 0, localOnly: false, cancelled: false, plan: controller.previewPlan() || {} };
    wasRunning = true;
    if (view !== 'work') { view = 'work'; root.dataset.view = 'work'; }
  } else if (!running && wasRunning) {
    wasRunning = false; stopping = false;
    if (run) run.endedAt = Date.now();
  }
  if (running && !clock) clock = setInterval(render, 1000);
  if (!running && clock) { clearInterval(clock); clock = 0; }

  renderCopilot();
  renderTopbar(now);
  if (view === 'start') {
    const box = $('intake-message');
    box.replaceChildren(...(busy ? [h('p', { text: busy })] : message ? [h('p', { class: 'warn', style: 'white-space:pre-line', data: { tone: message.tone }, text: message.text })] : []));
    $('choose-file').disabled = !!busy;
  }
  if (view === 'setup') renderSetup();
  if (view === 'work' && docs().target) renderWork(now);
  $('output-pdf').hidden = (docs().target || {}).format !== 'pdf';
  $('output-button').disabled = running;
  $('output-button').title = running ? 'チェックが終わると保存できます' : '';

  const r = ready(), click = running && (now.needs_user_visibility || (now.progress && now.progress.phase === 'needs_user_visibility'));
  if (!appLost()) lostSeen = false;
  if (appLost() && !lostSeen) attention('lost', LOST, '閉じる', () => { lostSeen = true; attention(''); });
  else if (click && needsSignin()) attention('signin', 'Copilot へのサインインが必要です。済むとチェックが続きます。', 'Copilot にサインイン', signin);
  else if (click) attention('click', 'Copilot の画面を一度クリックすると、チェックが続きます。', 'Copilot の画面を表示', showCopilot);
  else if (r.settings_error) attention('settings', '設定ファイルを読めないため、標準の設定で動いています。', '閉じる', () => { settingsSeen = true; attention(''); });
  else attention('');
  if (settingsSeen && document.querySelector('.attention[data-key="settings"]')) attention('');

  if (pendingStart && r.state === 'ready') { pendingStart = false; start(false); }
}
let settingsSeen = false, lostSeen = false;
async function showCopilot() {
  try { const res = await fetch('/api/show-copilot', { method: 'POST' }); if (!res.ok) throw new Error(); toast('Copilot の画面を表示しました。'); }
  catch (error) { toast(isNetworkFailure(textOf(error)) ? LOST : 'Copilot の画面を表示できませんでした。接続の準備が終わってから、もう一度お試しください。'); }
}

// ---------------------------------------------------------------------
// 自動操作の口（「送る」からの実行・検証で使う。名前と戻り値を変えない）
// ---------------------------------------------------------------------
// 始められなかった理由は例外ではなく status().last_error に出す（呼ぶ側はそれを見て止まる）。
function launch(profile) {
  if (!docs().target) { startError = 'チェックする文書が読み込まれていません。'; render(); return false; }
  begin(false, () => controller.startReview(profile));
  if (profile !== 'full') run.key = '';   // 画面の設定とは違う条件で動く
  return true;
}
const nameFrom = (url, name) => name || decodeURIComponent(String(url).split(/[?#]/)[0].split('/').pop() || '');
const referencePages = () => docs().references.reduce((n, d) => n + (Number(d.unitCount) || 0), 0);
function targetPages() {
  const { target } = docs();
  if (!target) return 0;
  try { return (parseRange(options().pageRange, target.unitCount) || { size: target.unitCount }).size; } catch { return 0; }
}
const pageTextOf = (doc, page) => { const unit = doc && (doc.units || [])[(Number(page) || 1) - 1]; return String((unit && unit.plainText) || ''); };
async function addReferenceFrom(url, name) {
  const before = new Set(docs().references.map(d => d.id));
  await controller.addReferenceFromUrl(url, nameFrom(url, name));
  const { references } = docs(), added = references.filter(d => !before.has(d.id));
  render();
  return { reference_total_pages: referencePages(), added_count: added.length, added_ids: added.map(d => d.id) };
}
window.__koseiAutomation = {
  version: APP_VERSION,
  loadedAt: new Date().toISOString(),
  get lastError() { return this.status().last_error; },
  async detectLanguage(url, name) { await boot; return controller.detectLanguageFromUrl(url, name); },
  async loadTarget(url, name) { await boot; await controller.loadTargetFromUrl(url, nameFrom(url, name)); run = null; startError = ''; go('setup'); return { total_pages: docs().target.unitCount }; },
  async loadReference(url, name) { await boot; controller.clearReferences(); return addReferenceFrom(url, name); },
  async addReference(url, name) { await boot; return addReferenceFrom(url, name); },
  reset() { clearDocuments(); return true; },
  selectAllPages() { return this.setPageRange(''); },
  setPageRange(text) { controller.setOptions({ pageRange: String(text || '') }); render(); return { target_pages: targetPages() }; },
  async autoReferenceRange() { return controller.autoEstimateReferenceRange(); },
  startFull: () => launch('full'),
  startDocumentCheck: () => launch('document_check'),
  startProofread: opts => launch({ type: 'proofread', ...(opts || {}) }),
  // 旧版の「幅・観点・往復」を変える測定は、いまのエンジンにはない。違う条件で走ったように見せず、始める前に断る。
  startConsistency(opts) {
    if (opts && (Number(opts.sectionWidth) > 1 || opts.lenses || opts.rounds)) throw new Error('sectionWidth・lenses・rounds を変える測定は、この版では使えません。');
    return launch({ type: 'consistency', ...(opts || {}) });
  },
  status() {
    const now = status();
    return { ...now, last_error: now.last_error || startError, target_pages: targetPages(), reference_total_pages: referencePages(), findings: now.findingsCount || 0 };
  },
  report() { const data = buildReportData(reportSource()); return { ...data, count: data.findings.length }; },
  pageText: page => pageTextOf(docs().target, page),
  referencePageText: (index, page) => pageTextOf(docs().references[Number(index) || 0], page),
  packets: () => controller.getPackets(),
  importedAnswerSummary: () => controller.getImportedAnswerSummary(),
  cancel: () => controller.cancelReview(),
  acknowledgeCancelled: job => controller.acknowledgeCancelled(job),
  async exportReportZip(postUrl) {
    if (postUrl && !/^\/api\/drop\/[0-9a-f]{32}\/report$/.test(postUrl)) throw new Error('保存先が不正です。');
    const source = reportSource(), zip = await buildReportZip(source);
    if (postUrl) {
      const response = await fetch(postUrl, { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: new Blob([zip.bytes], { type: 'application/zip' }) });
      if (!response.ok) throw new Error('レポートを保存できませんでした（' + response.status + '）。');
    }
    return { ok: true, bytes: zip.bytes.length, file_name: zip.fileName, findings: source.findings.length, excluded: 0, highlight_error_count: 0 };
  },
};
window.__koseiBenchmark = window.__koseiAutomation;

// ---------------------------------------------------------------------
// 起動
// ---------------------------------------------------------------------
$('file-input').accept = EXTENSIONS.join(',');
document.querySelector('.intake-formats').textContent = formatLine();
$('file-input').addEventListener('change', event => { if (event.target.files.length) takeFiles([...event.target.files], pickRole); });
$('choose-file').addEventListener('click', () => choose('target'));
$('paste-text').addEventListener('click', () => openPaste('target'));
$('new-document').addEventListener('click', newDocument);
acceptDrops($('intake'), 'target');
window.addEventListener('drop', event => { if (event.dataTransfer && event.dataTransfer.files.length) takeFiles(event.dataTransfer.files, view === 'setup' ? 'reference' : 'target'); });
kit.popover($('output-button'), $('output-menu'));
kit.popover($('menu-button'), $('menu'));
// 小窓が閉じて元のボタンへ戻ってから開く（閉じたあとの戻り先を残すため）。
const later = task => () => setTimeout(task, 0);
$('output-menu').addEventListener('click', event => { const kind = event.target.closest('[data-output]')?.dataset.output; if (kind) output(kind); });
$('show-copilot').addEventListener('click', showCopilot);
$('show-privacy').addEventListener('click', later(openPrivacy));
$('show-manual').addEventListener('click', later(openManual));
$('exit-app').addEventListener('click', later(exitApp));
if (root.dataset.advanced) $('menu-button').parentElement.before(h('button', { type: 'button', class: 'btn btn-plain only-doc', text: '手動入出力', onclick: openManual }));

// 画面が開いている間だけサーバーを動かしておく。
const beat = () => { fetch('/__heartbeat', { method: 'POST', cache: 'no-store' }).catch(() => {}); };
const heartbeat = setInterval(beat, 6000);
window.addEventListener('beforeunload', () => { if (!dropMode && !stopped) navigator.sendBeacon('/__page-closed', new Blob([], { type: 'text/plain' })); });
if (dropMode) {
  $('app').inert = true;
  document.body.append(h('p', { class: 'drop-banner', role: 'status', text: '自動校正の実行中です。この画面は自動で閉じます。' }));
}

boot.then(() => { root.dataset.koseiStartup = 'ready'; render(); }, error => {
  console.error(error);
  window.koseiStartupFailed('アプリの準備ができませんでした。' + friendly(textOf(error)));
});
render();
