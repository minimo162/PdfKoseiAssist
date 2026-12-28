// 文書校正アシスト — 画面。
// 文書を置く面 → 確かめて始める面 → 校正デスク、の 3 つだけを切り替える。
// 読み取り・検算・AI チェックの中身は engine-controller.mjs、紙面と書き出しは report-exporter.mjs が持つ。

import { APP_VERSION, SUPPORTED_EXTENSIONS, createKoseiEngineController } from './engine-controller.mjs';
import { openNativePdfDocument } from './native-pdf.mjs';
import { parseRange } from './serial-planner.mjs';
import {
  createReviewKit, buildReportData, buildReportCsv, buildReportMarkdown, buildReportFiles, buildReportZip,
  buildStandaloneReportParts, buildAnnotatedPdf, buildZip, safeFileBase,
} from './report-exporter.mjs';

const root = document.documentElement;
const $ = id => document.getElementById(id);
const kit = createReviewKit();
const { h, icon, num, unitWord } = kit;
const dropMode = root.dataset.drop === '1';

// ---------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------
// busy: 読み込み中の内容 { text, role, name }。role が 'target' のときは、確かめて始める面を先に同じ形で見せる。
let view = 'start', busy = null, message = null, startError = '', stopping = false, saved = true, stopped = false;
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
// 小窓は同時に 1 つだけ。開いている間は、次の小窓も、背面への文書のドロップも受け付けない。
const dialogOpen = () => !!document.querySelector('dialog[open]');
// foot を渡したときは、その中に閉じるボタンがあるので、右上の閉じる印は付けない。
// 知らせ（say）と確認（confirm）は、別の小窓を重ねず、ボタンの段の中に出す。
function openDialog({ title, body, foot, onClose, tall }) {
  if (dialogOpen()) return null;
  const note = h('p', { class: 'dialog-note', role: 'status' }), buttons = h('div', { class: 'dialog-buttons' });
  let usual = [], asking = false;
  const ui = {
    close: () => dialog.close(),
    say(text, tone = '') { note.textContent = text; bar.dataset.tone = tone; },
    // 「やめる」は、確認を出したボタンと同じ場所（右端）に置く。続けて 2 回押しても先へ進まない。
    confirm(text, yes, no, action) {
      asking = true; ui.say(text, 'confirm');
      const keep = h('button', { type: 'button', class: 'btn btn-line', text: no, onclick: ui.settle });
      buttons.replaceChildren(h('button', { type: 'button', class: 'btn btn-line', text: yes, onclick: () => { ui.settle(); action(); } }), keep);
      keep.focus();
    },
    settle(refocus = true) { ui.say(''); if (!asking) return; asking = false; buttons.replaceChildren(...usual); if (refocus) usual[usual.length - 1].focus(); },
  };
  const bar = h('div', { class: 'dialog-foot' }, note, buttons);
  if (foot) buttons.append(...(usual = foot(ui)));
  const dialog = h('dialog', { 'aria-label': title, class: tall ? 'is-tall' : null },
    h('div', { class: 'dialog-head' }, h('h2', { text: title }), foot ? null : h('button', { type: 'button', class: 'icon-btn', 'aria-label': '閉じる', onclick: ui.close }, icon('close'))),
    h('div', { class: 'dialog-body' }, body), foot ? bar : null);
  // 小窓の外側を押したら閉じる（文字を選んだまま外で指を離したときは閉じない）。
  let outside = false;
  dialog.addEventListener('pointerdown', event => { outside = event.target === dialog; });
  dialog.addEventListener('click', event => { if (outside && event.target === dialog) ui.close(); });
  dialog.addEventListener('cancel', event => { if (asking) { event.preventDefault(); ui.settle(); } });
  dialog.addEventListener('close', () => { dialog.remove(); if (onClose) onClose(); });
  document.body.append(dialog);
  dialog.showModal();
  return ui;
}
function ask({ title, text, yes, no }) {
  return new Promise(resolve => {
    let answer = false;
    const ui = openDialog({
      title, body: h('p', { style: 'white-space:pre-line', text }), onClose: () => resolve(answer),
      foot: ({ close }) => [h('button', { type: 'button', class: 'btn btn-line', text: no, onclick: close }), h('button', { type: 'button', class: 'btn btn-main', text: yes, onclick: () => { answer = true; close(); } })],
    });
    if (!ui) resolve(false);
  });
}
function openPrivacy() {
  openDialog({
    title: 'Copilot に送る内容',
    body: [
      h('p', null, h('strong', { text: '送るもの' }), h('br'), '文書から読み取った文章です。金額や数値は、送る前にこのパソコンの中で記号（例: ⟦#ABC⟧）に置き換えます。'),
      h('p', null, h('strong', { text: '送らないもの' }), h('br'), '元のファイルと、置き換える前の金額・数値です。'),
      h('p', { text: '会社名・人名などの言葉は置き換えません。送ってよい文書か迷うときは、「数値・表記だけをチェック」を使うと Copilot に何も送りません。' }),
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
    note: mixed ? '' : '言語だけではチェック対象を決められないため、1 つ目を対象にしました。違うときは入れ替えてください。',
  };
}
async function work(job, task) {
  if (busy) { toast('いま読み込んでいます。終わるまでお待ちください。'); return false; }
  busy = job; message = null; render();
  try { await boot; await task(); return true; }
  catch (error) { message = { tone: 'error', text: textOf(error) || '文書を読み取れませんでした。' }; return false; }
  finally { busy = null; render(); }
}
async function takeFiles(list, role) {
  if (dialogOpen()) return;
  const files = [...list];
  const good = files.filter(f => EXTENSIONS.includes(extensionOf(f.name)));
  const bad = files.filter(f => !good.includes(f)).map(refuse);
  const report = note => { if (note || bad.length) message = { tone: bad.length ? 'error' : '', text: [note, bad.length > 1 ? `次の ${bad.length} 件は読み込めませんでした。` : '', ...bad].filter(Boolean).join('\n') }; };
  // 結果の面には知らせを置く場所がないので、小窓で見せる。
  const refused = () => { report(''); if (view === 'work') { if (!openDialog({ title: '読み込めませんでした', body: h('p', { style: 'white-space:pre-line', text: message.text }) })) toast(message.text); message = null; } render(); };
  if (!good.length) { if (bad.length) refused(); return; }
  if (view === 'work' && !(await leaveResults('置いた文書を読み込みます。'))) return;
  const { target } = docs();
  const name = good.length > 1 ? `${num(good.length)} 件の文書` : good[0].name;
  await work({ text: '文書を読み取っています', role: role === 'reference' && target ? 'reference' : 'target', name }, async () => {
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
  const name = h('input', { class: 'field', maxlength: '80', id: 'paste-name' });
  const area = h('textarea', { class: 'field', 'aria-label': '本文' });
  const ui = openDialog({
    title: reference ? '日本語原文を貼り付ける' : 'テキストを貼り付ける', tall: true,
    body: [h('div', { class: 'dialog-fill' }, area), h('div', null, h('label', { class: 'dialog-label', for: 'paste-name', text: '文書の名前（空なら本文の最初の行）' }), name)],
    foot: ({ close, say }) => [h('button', { type: 'button', class: 'btn btn-line', text: '貼り付けをやめる', onclick: close }), h('button', {
      type: 'button', class: 'btn btn-main', text: 'テキストを読み込む', async onclick() {
        if (!area.value.trim()) { say('本文が空です。チェックする文章を貼り付けてください。', 'error'); area.focus(); return; }
        const text = area.value, title = name.value.trim() || titleFrom(text, reference ? '貼り付けた日本語原文' : '貼り付けたテキスト');
        close();
        await work({ text: '貼り付けた文章を読み取っています', role: reference ? 'reference' : 'target', name: title }, async () => {
          if (reference) await controller.addReferenceText(text, title); else await controller.loadTargetText(text, title);
          run = null;
          go('setup');
        });
      },
    })],
  });
  if (ui) area.focus();
}
// 枠のどこを押してもファイルを選べるようにする。中のボタンは、それぞれの動きをする。
function clickToChoose(element, role) {
  element.addEventListener('click', event => {
    if (busy || event.target.closest('button, a, input') || String(window.getSelection() || '')) return;
    choose(role);
  });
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
  if (doc.totalChars && !sheet) out.push((doc.totalChars >= 1000 ? `約 ${num(Math.round(doc.totalChars / 100) * 100)}` : num(doc.totalChars)) + ' 文字');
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
  return [...reasons].map(([reason, places]) => (places.length ? `${places.slice(0, 5).join('・')}${places.length > 5 ? ` ほか ${num(places.length - 5)} か所` : ''}：` : '') + reason);
}
const passText = p => (typeof p === 'string' ? p : (p && (p.label || p.title || p.description)) || '');
const DEPTHS = [['quick', 'クイック'], ['standard', '標準'], ['thorough', '徹底']];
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
  el.message = h('p', { class: 'warn', role: 'status', hidden: true });
  el.recover = h('div', { class: 'recover', hidden: true });
  el.name = h('h1', { class: 'doc-name' });
  el.facts = h('div', { class: 'doc-facts' });
  el.warnings = h('div');
  el.swap = h('button', { type: 'button', class: 'btn btn-line', text: '対象と原文を入れ替える', onclick: () => work({ text: '対象と原文を入れ替えています', role: '' }, () => controller.swapTargetAndFirstReference()) });
  el.replace = h('button', { type: 'button', class: 'btn btn-line', text: '別のファイルに替える', onclick: () => choose('target') });
  el.target = h('section', { class: 'sheet drop-target', 'aria-label': 'チェックする文書' }, el.name, el.facts, el.warnings, h('div', { class: 'doc-actions' }, el.swap, el.replace));
  el.sourceTitle = h('h2');
  el.sourceOpen = h('button', { type: 'button', class: 'btn btn-line', 'aria-expanded': 'false', onclick: () => { sourceOpen = true; render(); el.pick.focus(); } }, icon('plus'), '照合する資料を追加');
  el.list = h('ul', { class: 'source-list' });
  el.pick = h('button', { type: 'button', class: 'btn btn-line', text: 'ファイルを選ぶ', onclick: () => choose('reference') });
  el.paste = h('button', { type: 'button', class: 'btn btn-line', text: 'テキストを貼り付ける', onclick: () => openPaste('reference') });
  el.add = h('div', { class: 'source-add drop-target' }, h('span', { text: 'ここにドロップ' }), el.pick, el.paste);
  el.sourceBody = h('div', null, el.sourceTitle, el.list, el.add);
  el.source = h('section', { class: 'source', 'aria-label': '照合する日本語原文・資料' }, el.sourceOpen, el.sourceBody);

  el.depth = kit.segment('key', 'チェックの深さ', DEPTHS, key => setOptions({ depth: key }));
  el.range = h('input', { class: 'field', id: 'check-range', placeholder: 'すべて', 'aria-describedby': 'range-problem', oninput: () => { el.rangeProblem.hidden = RANGE.test(el.range.value); }, onchange: () => { if (RANGE.test(el.range.value)) setOptions({ pageRange: el.range.value.replace(/すべて/, '').trim() }); } });
  el.rangeProblem = h('p', { class: 'warn', id: 'range-problem', hidden: true, text: '「1-5, 8」のように、番号と範囲で入力してください。' });
  el.rangeLabel = h('span'); el.rangeTotal = h('span', { class: 'range-total' });
  el.guideList = h('ol');
  el.guide = h('details', { class: 'range-guide' }, h('summary', null, '番号と内容の対応', icon('down')), el.guideList);
  el.rangeGroup = h('div', { class: 'setup-group' }, h('label', { class: 'setup-label', for: 'check-range' }, el.rangeLabel, el.rangeTotal), el.range, el.rangeProblem, el.guide);
  const check = (key, label) => {
    const box = h('input', { type: 'checkbox', onchange: () => setOptions({ checks: { ...options().checks, [key]: box.checked } }) });
    el[key] = box;
    return h('label', { class: 'check' }, box, h('span', { text: label }));
  };
  const text = check('text', '文章・表現・論理'), numeric = check('numeric', '数値・表・日付');
  el.alignRow = check('reference', '原文との整合');
  el.planText = h('span', { 'aria-live': 'polite' });
  el.planMore = h('button', { type: 'button', class: 'link', text: '回数の内訳を見る', 'aria-expanded': 'false' });
  el.planList = h('div', { class: 'popover plan-popover', hidden: true });
  el.planWarnings = h('div', { class: 'start-reason' });
  el.reason = h('div', { class: 'start-reason', role: 'status', hidden: true });
  el.start = h('button', { type: 'button', class: 'btn btn-main', text: 'チェックを開始', onclick: () => start(false) });
  el.local = h('button', { type: 'button', class: 'btn btn-line', text: '数値・表記だけをチェック', onclick: () => start(true) });
  // 変わる文章はすべて下の帯の左側に出す。帯は画面の下端に固定なので、行が増えてもボタンは動かない。
  $('view-setup').append(
    h('div', { class: 'setup' },
      h('div', { class: 'setup-docs' }, el.target, el.message, el.source, el.recover),
      h('div', { class: 'setup-side' },
        h('div', { class: 'setup-group' }, h('span', { class: 'setup-label', text: 'チェックの深さ' }), el.depth.element),
        h('fieldset', { class: 'setup-group' }, h('legend', { class: 'setup-label', text: 'チェックする観点' }), text, numeric, el.alignRow),
        el.rangeGroup)),
    h('div', { class: 'start-block' }, h('div', { class: 'start-inner' },
      h('div', { class: 'plan' }, el.reason, el.planWarnings, h('p', { class: 'plan-line' }, el.planText, el.planMore), el.planList),
      h('div', { class: 'start-buttons' }, el.local, el.start))));
  kit.popover(el.planMore, el.planList);
  acceptDrops(el.target, 'target');
  acceptDrops(el.add, 'reference');
  clickToChoose(el.add, 'reference');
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
  const now = docs(), pending = !!busy && busy.role === 'target';
  // 別の面から読み込んでいる間は、まだ決まっていない欄（原文・範囲）を前の文書の内容で見せない。
  const target = pending && view !== 'setup' ? null : now.target, references = target ? now.references : [];
  if (!target && !pending) return;
  setup = setup || buildSetup();
  const el = setup, o = options(), state = ready().state;
  // 読み込み中も、名前・深さ・観点・ボタンは最初から本番と同じ場所に置く。
  el.message.hidden = !message;
  el.message.textContent = (message && message.text) || '';
  el.message.dataset.tone = message ? message.tone : '';
  el.name.textContent = pending ? busy.name : target.fileName;
  el.facts.replaceChildren(pending ? kit.skeleton(38) : [FORMATS[target.format] || String(target.format || '').toUpperCase(), factsOf(target), target.languageLabel].filter(Boolean).join(' ・ '));
  el.warnings.replaceChildren(...(pending ? [] : warningsOf(target).map(text => h('p', { class: 'warn', text }))));
  el.swap.hidden = !references.length;
  for (const button of [el.swap, el.replace, el.pick, el.paste]) button.disabled = !!busy;
  el.depth.set(o.depth);
  for (const key of ['text', 'numeric', 'reference']) el[key].checked = o.checks[key] !== false;
  el.alignRow.hidden = !references.length;
  el.source.hidden = el.rangeGroup.hidden = !target;
  if (target) renderSource(el, target, references, o);
  if (target) renderRange(el, target, o);
  renderPlan(el, target, references, o, state);
  renderRecover(el.recover);
}
function renderSource(el, target, references, o) {
  const japanese = isJapanese(target.language || target.languageLabel), loading = busy && busy.role === 'reference' ? busy.name : '';
  const open = sourceOpen || references.length > 0 || !japanese || !!loading;
  el.sourceOpen.hidden = open;
  el.sourceBody.hidden = !open;
  el.sourceTitle.textContent = japanese ? '照合する資料（任意）' : '日本語原文（任意）';
  el.list.hidden = !references.length && !loading;
  const listKey = JSON.stringify([references.map(d => d.id), o.referenceRanges, loading]);
  if (el.list.dataset.key === listKey || el.list.contains(document.activeElement?.closest('input'))) return;
  el.list.dataset.key = listKey;
  el.list.replaceChildren(...references.map(doc => {
    const range = h('input', { class: 'field', placeholder: '自動', value: o.referenceRanges[doc.id] || '', 'aria-label': `「${doc.fileName}」の使う範囲`, onchange: () => {
      if (!RANGE.test(range.value)) { toast('範囲は「1-5, 8」のように入力してください。'); range.focus(); return; }
      setOptions({ referenceRanges: { ...options().referenceRanges, [doc.id]: range.value.replace(/すべて/, '').trim() } });
    } });
    return h('li', { class: 'source-item' }, h('strong', { text: doc.fileName }), h('span', { class: 'quiet', text: [FORMATS[doc.format], factsOf(doc), doc.languageLabel].filter(Boolean).join(' ・ ') }),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `「${doc.fileName}」を外す`, title: 'この文書を外す', onclick: () => { controller.removeReference(doc.id); render(); } }, icon('close')),
      doc.unitCount > 1 ? h('label', { class: 'source-range' }, h('span', { text: `使う${unitWord(doc)}` }), range) : null, warningsOf(doc).map(text => h('p', { class: 'warn', text })));
  }), ...(loading ? [h('li', { class: 'source-item' }, h('strong', { text: loading }), kit.skeleton(34))] : []));
}
function renderRange(el, target, o) {
  if (document.activeElement !== el.range) { el.range.value = o.pageRange || ''; el.rangeProblem.hidden = true; }
  const word = unitWord(target), units = target.unitCount;
  el.rangeGroup.hidden = units < 2;   // 1 つしかない文書では選ぶものがない
  el.rangeLabel.textContent = word + '範囲';
  el.rangeTotal.textContent = `全 ${num(units)} ${word}（例: ${units > 7 ? '1-5, 8' : units > 2 ? `1-${units - 1}` : '1'}）`;
  if (el.guide.dataset.doc === target.id) return;
  const places = placesOf(target);
  el.guide.dataset.doc = target.id;
  el.guide.open = false;
  el.guide.hidden = !places.length;
  el.guideList.replaceChildren(...places.map(p => h('li', { title: p.text }, h('b', { text: String(p.number) }), h('span', { text: p.text }))));
}
function renderPlan(el, target, references, o, state) {
  const none = !o.checks.text && !o.checks.numeric && !(o.checks.reference && references.length), localRun = numericOnly();
  const plan = target ? controller.previewPlan() || {} : {}, passes = busy || localRun || none ? 0 : Number(plan.estimatedAiPasses) || 0;
  let warnings = busy ? [] : plan.warnings || [];
  // 検算だけのときは AI の回数に関する案内を出さず、範囲の書き間違いだけを知らせる。
  if (localRun && target && !busy) { warnings = []; try { parseRange(o.pageRange, target.unitCount); } catch (error) { warnings = [textOf(error)]; } }
  const line = busy ? busy.text : none ? '' : localRun ? '数値・日付の検算だけを行います（AIチェックなし）' : (o.checks.numeric ? '数値・日付の検算' : '表記のチェック') + (passes ? `と AIチェック ${num(passes)} 回` : '');
  if (el.planText.textContent !== line) el.planText.textContent = line;
  el.planMore.hidden = passes < 2;
  if (el.planMore.hidden && !el.planList.hidden) el.planMore.click();
  const steps = passes < 2 ? [] : (plan.passDescriptions || []).map(passText);
  if (el.planList.dataset.key !== JSON.stringify(steps)) { el.planList.dataset.key = JSON.stringify(steps); el.planList.replaceChildren(h('ol', null, steps.map(text => h('li', { text })))); }
  el.planWarnings.hidden = !warnings.length;
  el.planWarnings.replaceChildren(...warnings.map(w => h('p', { class: 'warn', text: passText(w) })));

  const signin = state === 'signin_required' && !localRun;
  el.start.disabled = !!busy || none || pendingStart;
  el.start.textContent = pendingStart ? 'サインイン待ち' : signin ? 'サインインして開始' : 'チェックを開始';
  el.local.disabled = !!busy;
  el.local.hidden = localRun;   // 「チェックを開始」がそのまま検算だけになる
  const why = busy ? '' : none ? 'チェックする観点を 1 つ以上選んでください。' : startError ? friendly(startError)
    : pendingStart ? '開いた Edge で会社のアカウントにサインインしてください。済むと自動で始まります。'
    : appLost() ? LOST + '。' : signin ? 'AIチェックには Copilot へのサインインが必要です。' : !localRun && state === 'error' ? 'Copilot に接続できていません。数値・表記だけのチェックは実行できます。' : '';
  el.reason.hidden = !why;
  el.reason.replaceChildren(...(why ? [h('p', { class: 'warn', text: why })] : []),
    ...(why && pendingStart ? [h('button', { type: 'button', class: 'btn btn-line', text: 'サインインを待たずに戻る', onclick: () => { pendingStart = false; render(); } })] : []));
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
async function leaveResults(next = '文書を選ぶ画面に戻ります。') {
  const running = isRunning(), count = findingsNow().length;
  if (running && !(await ask({ title: 'チェックを中断しますか', text: '途中までの結果は残りません。', yes: 'チェックを中断する', no: 'チェックを続ける' }))) return false;
  // 書き出したあとでも、押し間違いで結果が消えないように必ず確かめる。
  if (!running && !(await ask({ title: '結果を閉じますか', text: `${next}もう一度見るには、チェックのやり直しが必要です。${count && !saved ? `\n指摘 ${num(count)} 件は、まだ保存していません。` : ''}`, yes: count && !saved ? '保存せずに閉じる' : '結果を閉じる', no: '結果に戻る' }))) return false;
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
  if (!(await ask({ title: 'アプリを終了しますか', text: running ? 'チェックを中断して終了します。途中までの結果は残りません。' : kept ? '保存していないチェック結果は、終了すると残りません。' : 'この画面を閉じます。', yes: 'アプリを終了する', no: 'アプリに戻る' }))) return;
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
function recoverButtons() {
  return [h('button', { type: 'button', class: 'btn btn-line', text: '前回の結果を復元', onclick: restore }), h('button', { type: 'button', class: 'btn btn-plain', text: '前回の結果を破棄', async onclick() {
    if (!(await ask({ title: '前回の結果を破棄しますか', text: 'あとから復元できません。', yes: '前回の結果を破棄', no: '前回の結果を残す' }))) return;
    try { await controller.discardRecoverableJob(); } catch (error) { toast(friendly(textOf(error))); }
    render();
  } })];
}
async function restore() {
  await work({ text: '前回の結果を復元しています', role: '' }, async () => {
    const name = (recoverable() || {}).target_file_name, restored = await controller.restoreRecoverableJob();
    if (restored !== false && docs().target) { run = { startedAt: 0, endedAt: 0, localOnly: false, cancelled: false, plan: controller.previewPlan() || {} }; go('work'); }
    else message = { tone: '', text: `${name ? `「${name}」` : '前回と同じ文書'}を読み込んでから「前回の結果を復元」を押すと、結果の続きを表示できます。日本語原文を使ったときは、一緒に置いてください。` };
  });
}
function renderRecover(box) {
  const info = recoverable();
  if (box.hidden === !info) return;
  box.hidden = !info;
  box.replaceChildren(...(info ? [h('span', { text: `${info.target_file_name ? `「${info.target_file_name}」の` : '前回の'}チェック結果が残っています` }), ...recoverButtons()] : []));
}

// ---------------------------------------------------------------------
// 校正デスク
// ---------------------------------------------------------------------
const pdfs = new WeakMap(), pages = kit.createPageClient();
async function openPdf(doc) {
  const pdf = doc.pdfContext && doc.pdfContext.getPage ? doc.pdfContext : await openNativePdfDocument(new Uint8Array(doc.rawBytes));
  if (!pdf.isEncrypted) return pdf;
  const info = await pages.open(pdf);
  return kit.sizedPdf(pdf, info.pages.map(page => [page.widthPt, page.heightPt]));
}
function getPdf(doc) {
  if (!pdfs.has(doc)) {
    const loading = openPdf(doc);
    loading.catch(() => pdfs.delete(doc));
    pdfs.set(doc, loading);
  }
  return pdfs.get(doc);
}
function buildWork() {
  ribbon = kit.createRibbon({ onCancel: stopRun });
  desk = kit.createDesk({
    getPdf, renderPageImage: pages.render, copy: text => navigator.clipboard.writeText(text),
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
  const localOnly = run && run.localOnly;
  ribbon.update({
    running, stopping, coverage: cov, doc: target, error, elapsed: running ? elapsed() : '',
    text: running ? (!p.localDone ? '数値・日付・合計を検算しています' : p.total ? `AIチェック ${p.current} / ${p.total}：${p.label || '文章を確認しています'}` : 'チェックしています') : '',
    action: !running && localOnly && numericOnly() ? { label: '観点を選び直す', run: () => go('setup') } : !running && (localOnly || error || (run && run.cancelled)) ? { label: localOnly ? 'AIチェックも実行する' : error ? '設定に戻る' : 'もう一度チェックする', run: () => { go('setup'); if (localOnly || !error) start(false); } } : null,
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
  const url = URL.createObjectURL(new Blob([data].flat(), { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// レポートには、対象と照合資料の全ページの紙面を画像で入れる。ページ数が多いと時間がかかるので、進み具合を見せる。
const paperOptions = { getPdf, renderPageImage: pages.render, onProgress(done, total) {
  const box = document.querySelector('.toast[data-progress]'), text = `紙面を保存用の画像にしています（${num(done)} / ${num(total)} ページ）`;
  if (box) box.textContent = text;
  else { toast(text); clearTimeout(toastTimer); document.querySelector('.toast').dataset.progress = '1'; }
} };
const OUTPUTS = {
  async html(source, base) { download(`${base}_校正結果.html`, await buildStandaloneReportParts(source, null, paperOptions), 'text/html;charset=utf-8'); return 'HTML レポートを保存しました。'; },
  async csv(source, base) { download(`${base}_校正結果.csv`, buildReportCsv(buildReportData(source)), 'text/csv;charset=utf-8'); return 'CSV を保存しました。'; },
  async json(source, base) { download(`${base}_校正結果.json`, JSON.stringify(buildReportData(source), null, 2), 'application/json'); return 'JSON を保存しました。'; },
  async markdown(source) { await navigator.clipboard.writeText(buildReportMarkdown(buildReportData(source))); return 'Markdown をコピーしました。'; },
  async pdf(source, base) {
    const result = await buildAnnotatedPdf(source, await getPdf(source.target));
    download(`${base}_注釈付き.pdf`, result.bytes, 'application/pdf');
    if (result.skipped) return `PDF を保存しました。対象ページのない ${num(result.skipped)} 件は注釈に含みません。根拠は HTML レポートで確認できます。`;
    return 'PDF を保存しました。' + (result.notes ? `文字の位置を特定できない ${num(result.notes)} 件は、ページの右端に番号で入れました。` : result.located ? '印か番号を選ぶと、指摘の理由を読めます。' : '');
  },
  async folder(source, base, parent) {
    if (parent) {
      const { writeReportFolder } = await import('./report-folder.mjs'), set = await buildReportFiles(source, null, paperOptions);
      return `「${await writeReportFolder(parent, set.folderName, set.files)}」フォルダに保存しました。`;
    }
    const zip = await buildReportZip(source, null, paperOptions);
    download(zip.fileName, zip.bytes, 'application/zip');
    return 'レポート一式を ZIP で保存しました。すべて展開してから開いてください。';
  },
};
let exporting = false;
async function output(kind) {
  if (exporting) return;
  let parent = null;
  if (kind === 'folder' && window.showDirectoryPicker) {
    try { parent = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch (error) { if (error && error.name === 'AbortError') return; }
  }
  const source = reportSource();
  exporting = true; render();
  try { const text = await OUTPUTS[kind](source, safeFileBase(source.target.fileName), parent); saved = true; toast(text); }
  catch (error) {
    console.error(error);
    const cause = error && error.cause ? textOf(error.cause) : '';
    toast('保存できませんでした。' + textOf(error) + (isNetworkFailure(cause) ? friendly(cause) : ''));
  } finally { exporting = false; render(); }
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
  const whole = p => [promptOf(p), bodyOf(p)].filter(Boolean).join('\n\n');
  const select = h('select', { class: 'field', id: 'manual-packet', onchange: () => { at = Number(select.value); area.value = ''; ui.settle(); } }, packets.map((p, i) => h('option', { value: String(i), text: `${i + 1} / ${packets.length}　${clean(p.label) || '依頼文'}` })));
  const area = h('textarea', { class: 'field', id: 'manual-answer', oninput: () => ui.settle(false) });
  const take = h('button', { type: 'button', class: 'btn btn-main', text: '回答を取り込む', onclick() {
    if (!area.value.trim()) { ui.say('回答が空です。AI の回答を貼り付けてください。', 'error'); area.focus(); return; }
    // 同じ条件で、まだ回答の無い依頼文なら足されるだけ。AI の結果が消えるときに限って、この小窓の中で確かめる。
    const id = idOf(packets[at]), key = conditionKey(), waiting = !!run && run.key === key && controller.getPackets().some(p => p.packet_id === id && p.status !== 'done');
    const replaces = !waiting && (findingsNow().some(f => f.source !== 'local') || (controller.getCoverage() || {}).checkedUnitsAi > 0);
    if (replaces) ui.confirm('いまの AI の指摘は消え、この回答に置き換わります。', '置き換えて取り込む', '取り込みをやめる', () => importAnswer(id, key, true));
    else importAnswer(id, key, false);
  } });
  async function importAnswer(id, key, replaces) {
    try {
      const count = findingsNow().length;
      await controller.importManualResponseText(area.value, id);
      const after = findingsNow().length;
      run = { startedAt: 0, endedAt: 0, localOnly: false, cancelled: false, key, plan: controller.previewPlan() || {} };
      area.value = '';
      go('work');
      ui.say(`取り込みました。指摘は ${num(after)} 件です${replaces ? '' : `（${num(Math.max(0, after - count))} 件増えました）`}。`);
      if (at < packets.length - 1) { at++; select.value = String(at); }
    } catch (error) { ui.say('取り込めませんでした。' + textOf(error), 'error'); }
  }
  const ui = openDialog({
    title: '手動入出力', tall: true,
    body: [
      h('div', null, h('label', { class: 'dialog-label', for: 'manual-packet', text: 'AI に渡す依頼文（数値は記号に置き換え済み）' }), select, h('div', { class: 'dialog-row' },
        h('button', { type: 'button', class: 'btn btn-line', text: '依頼文をコピー', async onclick() { ui.settle(); try { await navigator.clipboard.writeText(whole(packets[at])); ui.say('依頼文をコピーしました。'); } catch { ui.say('コピーできませんでした。ZIP で保存してください。', 'error'); } } }),
        h('button', { type: 'button', class: 'btn btn-line', text: 'すべての依頼文を ZIP で保存', onclick() {
          ui.settle();
          const files = packets.map((p, i) => ({ name: `依頼文_${String(i + 1).padStart(2, '0')}.txt`, bytes: new TextEncoder().encode('\ufeff' + whole(p)) }));
          download(`${safeFileBase(target.fileName)}_依頼文.zip`, buildZip(files), 'application/zip');
          ui.say('ZIP を保存しました。');
        } }))),
      h('div', { class: 'dialog-fill' }, h('label', { class: 'dialog-label', for: 'manual-answer', text: 'AI の回答' }), area)],
    foot: ({ close }) => [h('button', { type: 'button', class: 'btn btn-line', text: '手動入出力を閉じる', onclick: close }), take],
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
  const say = (title, ...kids) => h('span', { class: 'copilot-state', role: 'status', data: { state }, title }, ...kids), wide = h('span', { class: 'wide', text: 'Copilot ' });
  slot.replaceChildren(state === 'signin_required' ? h('button', { type: 'button', class: 'btn btn-line', 'aria-label': 'Copilot にサインイン', onclick: signin }, h('span', null, h('span', { class: 'wide', text: 'Copilot に' }), 'サインイン'))
    : state === 'lost' ? say(LOST, h('span', { class: 'wide', text: 'アプリ本体の' }), '接続終了')
    : state === 'ready' ? say('Copilot 準備完了', wide, '準備完了') : state === 'error' ? say('Copilot 未接続', wide, '未接続') : say('Copilot 接続準備中', wide, '接続準備中'));
}
// 進み具合・検査した範囲・件数は、それぞれ下の帯と指摘の一覧に 1 回だけ出す。上の帯は文書の名前だけを持つ。
let topbarName = '';
function renderTopbar() {
  const { target } = docs(), name = view === 'work' && target ? target.fileName : '';
  if (name === topbarName) return;
  topbarName = name;
  $('topbar-doc').replaceChildren(...(name ? [h('strong', { text: name, title: name })] : []));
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

  const loading = view !== 'setup' && !!busy && busy.role === 'target';
  root.toggleAttribute('data-loading', loading);
  renderCopilot();
  renderTopbar();
  if (view === 'start') {
    const box = $('intake-message');
    box.replaceChildren(...(busy ? [h('p', { text: busy.text })] : message ? [h('p', { class: 'warn', data: { tone: message.tone }, text: message.text })] : []));
    $('choose-file').disabled = $('paste-text').disabled = !!busy;
    renderRecover($('recover'));
  }
  if (view === 'setup' || loading) renderSetup();
  if (view === 'work' && docs().target) renderWork(now);
  $('output-pdf').hidden = (docs().target || {}).format !== 'pdf';
  $('output-button').disabled = running || exporting;
  $('output-button').title = running ? 'チェックが終わると保存できます' : '';

  const r = ready(), click = running && (now.needs_user_visibility || (now.progress && now.progress.phase === 'needs_user_visibility'));
  if (!appLost()) lostSeen = false;
  if (appLost() && !lostSeen && view !== 'setup') attention('lost', LOST, 'この知らせを閉じる', () => { lostSeen = true; attention(''); });
  else if (click && needsSignin()) attention('signin', 'Copilot へのサインインが必要です。済むとチェックが続きます。', 'Copilot にサインイン', signin);
  else if (click) attention('click', 'Copilot の画面を一度クリックすると、チェックが続きます。', 'Copilot の画面を表示', showCopilot);
  else if (r.settings_error) attention('settings', '設定ファイルを読めないため、標準の設定で動いています。', 'この知らせを閉じる', () => { settingsSeen = true; attention(''); });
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
    const source = reportSource(), zip = await buildReportZip(source, null, paperOptions);
    document.querySelector('.toast[data-progress]')?.remove();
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
clickToChoose($('intake'), 'target');
// 小窓が開いている間は、背面で文書を受け取らない（置けないことをカーソルでも示す）。
window.addEventListener('dragover', event => { if (dialogOpen() && event.dataTransfer) event.dataTransfer.dropEffect = 'none'; });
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
