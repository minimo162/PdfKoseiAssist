// 画面とエンジンの間に立つ唯一の口。文書・設定・進み具合・指摘を持ち、変わるたびに画面へ知らせる。DOM には触れない。
import { LANGUAGE_LABELS, SUPPORTED_EXTENSIONS as EXTENSIONS, loadDocument, loadPastedText, sha256Hex } from './doc-loaders.mjs';
import { extractDates, runLocalChecks } from './local-checks.mjs';
import { withoutInternalSuggestion } from './answer-checks.mjs';
import { buildReviewPlan, estimateReferenceRange, importAnswer, layoutPlan, mergeFindings, parseJsonLoose, parseRange, toServerPacket } from './serial-planner.mjs';

export const APP_VERSION = '96.0';
export const SUPPORTED_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.xlsm', '.csv', '.tsv', '.pptx', '.txt', '.md'];
if (SUPPORTED_EXTENSIONS.join() !== EXTENSIONS.join()) throw new Error('対応形式の一覧が読み込み処理と一致していません。');

const MAX_REFERENCES = 5, SIGNIN_WAIT_MS = 10 * 60 * 1000, STATUS_KEY = 'kosei.review-status.';
const DEFAULT_OPTIONS = { depth: 'standard', targetRange: '', referenceRanges: {}, docType: 'auto', checkWriting: true, checkNumbers: true, checkTranslation: true, localOnly: false };
const SIGNIN_MESSAGE = 'Copilotへのサインインが必要です。「Copilot にサインイン」からサインインして、もう一度実行してください。';
class Stopped extends Error {}

// ---- 検算と AI の重なり ------------------------------------------------------------
// AI は同じ誤りを「誤字」「論理」など別の種類で返したり、引用の切り方を変えたりする。種類と引用だけで比べる
// mergeFindings では残るので、検算が誤りと判定した日付・数値そのものと、指摘の主旨の両方が同じものを1件にまとめる。
const CLAIM_TOPICS = {
  sum_mismatch: /合計|総計|小計|内訳|縦計|横計|差引|合算|足し|\b(?:sub)?total|\bsum\b/i,
  product_mismatch: /単価|数量|掛け|乗算|積|計算|×|unit price|quantity/i,
  rate_mismatch: /率|前[年期月]|比率|割合|構成比|増減|増加|減少|差額|計算|percent|%/i,
  unit_conversion_mismatch: /単位|桁|換算|金額|数値|数字|million|billion|thousand/i,
  date_mismatch: /日付|月日|年月日|\d日|\bdate\b/i,
  cross_value_mismatch: /一致|食い違|異な|違[いっう]|矛盾|不整合|そろ[えっ]|揃/,
};
const WEEKDAY_TOPIC = /曜|[(（][日月火水木金土][)）]|\b(?:sun|mon|tues|wednes|thurs|fri|satur)day\b|day of the week/i;
const CALENDAR_TOPIC = /存在しない|実在しない|ありえない|あり得ない|暦|元号|和暦|西暦|逆転|より前|does not exist|invalid date/i;
const squeeze = text => String(text || '').normalize('NFKC').replace(/[\s|]+/g, '').toLowerCase();
const numbersOf = text => new Set([...String(text || '').normalize('NFKC').matchAll(/\d[\d,]*(?:\.\d+)?/g)].map(m => String(Number(m[0].replace(/,/g, '')))));
/** AI の指摘が、検算の指摘と同じ箇所の同じ誤りを述べているか。言い切れないときは別の指摘として残す。 */
export function isSameClaim(local, ai) {
  if (local.source !== 'local' || ai.source !== 'ai' || local.page !== ai.page || ['omission', 'addition'].includes(ai.category)) return false;
  const explained = `${ai.issue_summary || ''} ${ai.reason || ''}`, claim = `${explained} ${ai.suggestion || ''}`;
  if (local.category === 'date_weekday_mismatch') {
    if (!(WEEKDAY_TOPIC.test(local.issue_summary) ? WEEKDAY_TOPIC : CALENDAR_TOPIC).test(claim)) return false;
    const dates = extractDates(`${local.quote}\n${local.issue_summary}`);
    return extractDates(ai.quote).some(a => dates.some(b => a.month === b.month && a.day === b.day && (!a.year || !b.year || a.year === b.year)));
  }
  const [value] = numbersOf(local.stated_value);
  // 原文照合も兼ねる合計なら、AI が「合計」と書かず数値の相違として返すこともある。
  const pairedSum = local.category === 'sum_mismatch' && local.reference_quote;
  if (pairedSum && local.block_id && ai.block_id && local.block_id !== ai.block_id) return false;
  if (pairedSum && local.cell_address && ai.cell_address && local.cell_address !== ai.cell_address) return false;
  const numericClaim = pairedSum && (ai.category === 'number_mismatch' || CLAIM_TOPICS.unit_conversion_mismatch.test(claim));
  if ((!numericClaim && !CLAIM_TOPICS[local.category]?.test(claim)) || value === undefined) return false;
  if (local.cell_address && local.cell_address === ai.cell_address) return true;
  const a = squeeze(local.quote), b = squeeze(ai.quote), quoted = numbersOf(ai.quote), told = numbersOf(explained);
  if (!b || !(a.includes(b) || b.includes(a) || (local.block_id && local.block_id === ai.block_id))) return false;
  // 行をまるごと引用した指摘は、説明が別の列の値だけを挙げていれば、別の誤りとして残す。
  return told.has(value) || (quoted.has(value) && ![...told].some(number => quoted.has(number)));
}
/** 検算と同じ誤りを述べた AI の指摘を除き、AI だけが持つ原文の情報は検算の側へ移す。 */
function foldIntoLocal(local, answers) {
  const kept = local.map(item => ({ ...item }));
  const rest = answers.map(list => list.filter(item => {
    const same = kept.find(other => isSameClaim(other, item));
    if (same && !same.reference_quote && item.reference_quote) for (const key of ['reference_file', 'reference_page', 'reference_location_label', 'reference_quote']) same[key] = item[key];
    return !same;
  }));
  return [kept, ...rest];
}

/** callbacks: onStateChange / onFindingsChange / onReadyStateChange。fetch・storage・間隔は、テストで差し替えるときだけ渡す。 */
export function createKoseiEngineController(callbacks = {}) {
  const request = callbacks.fetch || ((...args) => globalThis.fetch(...args));
  const storage = () => { try { return callbacks.storage || globalThis.localStorage || null; } catch { return null; } };
  const pollMs = callbacks.pollIntervalMs || 1200, readyMs = callbacks.readyIntervalMs || 4000, resumeMs = callbacks.resumeWaitMs || 20000;
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  let target = null, references = [], options = { ...DEFAULT_OPTIONS };
  let ready = { state: 'unknown', detail: '' }, version = '', readyTimer = 0, destroyed = false, recoverable = null;
  let statuses = {}, session = newSession(), token = 0, manual = null;

  function newSession() {
    return { running: false, phase: 'idle', plan: null, planKey: '', local: null, answers: new Map(), packets: new Map(), job: null, needsVisibility: false, cancelled: false, cancelRequested: false, error: '', startedAt: 0, endedAt: 0, packetStartedAt: 0, durations: [], aiRequested: false, findings: [], depth: '' };
  }
  const emit = (name, ...args) => { if (destroyed || typeof callbacks[name] !== 'function') return; try { callbacks[name](...args); } catch (error) { console.error(error); } };
  const changed = () => emit('onStateChange', getStatus());

  // ---- 通信 -----------------------------------------------------------------
  async function api(path, body, method = body === undefined ? 'GET' : 'POST') {
    const response = await request(path, { method, cache: 'no-store', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { const error = new Error(data.error || `アプリの本体から応答がありません（${response.status}）。`); error.status = response.status; error.code = data.code || ''; throw error; }
    return data;
  }
  async function refreshReady() {
    let next;
    try { next = await api('/api/ready-state'); } catch (error) { next = { state: 'error', detail: 'アプリの本体と通信できません。', error: String(error?.message || error) }; }
    const before = JSON.stringify([ready.state, ready.detail, ready.job_running, ready.settings_error]);
    ready = next;
    if (before !== JSON.stringify([next.state, next.detail, next.job_running, next.settings_error])) emit('onReadyStateChange', getReadyState());
    return next;
  }
  function watchReady() {
    clearTimeout(readyTimer);
    if (destroyed) return;
    // 準備できるまでは短い間隔で、できた後はゆっくり見る。
    readyTimer = setTimeout(async () => { await refreshReady(); watchReady(); }, ready.state === 'ready' && !session.running ? readyMs * 2 : Math.max(250, readyMs / 2));
    readyTimer.unref?.();
  }
  function getReadyState() {
    const state = String(ready.state || 'unknown'), busy = Boolean(ready.job_running) || session.running;
    const statusText = state === 'ready' ? 'Copilot 準備完了' : state === 'signin_required' ? 'Copilot へのサインインが必要です' : state === 'error' ? 'Copilot に接続できていません' : 'Copilot 接続準備中';
    return { copilotReady: state === 'ready', signinRequired: state === 'signin_required', busy, statusText, detailText: String(ready.detail || ''), version: version || APP_VERSION, raw: { ...ready }, state, settings_error: String(ready.settings_error || '') };
  }
  async function openSignin() {
    try { return await api('/api/show-copilot', {}); } catch (error) { if (error.status === 403) throw error; return api('/api/open-copilot', {}); } finally { refreshReady(); }
  }

  // ---- 文書 -----------------------------------------------------------------
  const assertIdle = () => { if (session.running) throw new Error('チェックの実行中です。中断してから、文書を変えてください。'); };
  const release = document => { const pdf = document?.pdfContext; if (pdf) setTimeout(() => { if (target !== document && !references.includes(document)) Promise.resolve(pdf.loadingTask?.destroy?.()).catch(() => {}); }, 3000).unref?.(); };
  function resetResults() { token++; session = newSession(); manual = null; emit('onFindingsChange', [], getCoverage()); changed(); }
  function readStatuses(document) {
    try { const saved = JSON.parse(storage()?.getItem(STATUS_KEY + document.sha256) || '{}'); return saved && typeof saved === 'object' ? saved : {}; } catch { return {}; }
  }
  function saveStatuses() {
    if (!target) return;
    try { if (Object.keys(statuses).length) storage()?.setItem(STATUS_KEY + target.sha256, JSON.stringify(statuses)); else storage()?.removeItem(STATUS_KEY + target.sha256); } catch { /* 保存できなくても、画面での操作は続けられる */ }
  }
  function setTarget(document) {
    const old = target;
    target = document; statuses = readStatuses(document); options = { ...options, targetRange: '' };
    if (old && old !== document) release(old);
    resetResults();
    return document;
  }
  function addReference(document) {
    if (references.some(item => item.sha256 === document.sha256 && item.fileName === document.fileName)) return document;
    if (references.length >= MAX_REFERENCES) throw new Error(`原文・資料は${MAX_REFERENCES}件までです。使わないものを外してから追加してください。`);
    references = [...references, document];
    resetResults();
    return document;
  }
  async function loadGuarded(load, apply) {
    assertIdle();
    const document = await load();
    assertIdle();
    return apply(document);
  }
  async function fetchBytes(url) {
    const response = await request(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`ファイルを読み込めませんでした（${response.status}）。`);
    return new Uint8Array(await response.arrayBuffer());
  }
  function clearReferences() { assertIdle(); const old = references; references = []; options = { ...options, referenceRanges: {} }; old.forEach(release); if (old.length) resetResults(); }
  function removeReference(id) { assertIdle(); const old = references.find(item => item.id === id); if (!old) return; references = references.filter(item => item !== old); const { [id]: _, ...rest } = options.referenceRanges; options = { ...options, referenceRanges: rest }; release(old); resetResults(); }
  function clearAll() { assertIdle(); const old = [target, ...references]; target = null; references = []; statuses = {}; options = { ...DEFAULT_OPTIONS, depth: options.depth }; old.forEach(release); resetResults(); }
  async function swapTargetAndFirstReference() {
    assertIdle();
    if (!target || !references.length) return false;
    const [first, ...rest] = references, old = target;
    target = first; references = [old, ...rest]; statuses = readStatuses(first); options = { ...options, targetRange: '', referenceRanges: {} };
    resetResults();
    return true;
  }
  async function detectLanguageFromUrl(url, fileName) {
    const document = await loadDocument(await fetchBytes(url), fileName || decodeURIComponent(String(url).split(/[?#]/)[0].split('/').pop() || ''));
    const result = { language: LANGUAGE_LABELS[document.language], pages: document.unitCount, sample_chars: document.totalChars };
    Promise.resolve(document.pdfContext?.loadingTask?.destroy?.()).catch(() => {});
    return result;
  }

  // ---- 設定と見積もり -----------------------------------------------------------
  function setOptions(partial = {}) {
    const next = { ...options };
    for (const key of Object.keys(DEFAULT_OPTIONS)) if (partial[key] !== undefined) next[key] = partial[key];
    if (partial.pageRange !== undefined) next.targetRange = String(partial.pageRange || '');
    const checks = partial.checks || {};
    if (checks.text !== undefined) next.checkWriting = checks.text !== false;
    if (checks.numeric !== undefined) next.checkNumbers = checks.numeric !== false;
    if (checks.reference !== undefined) next.checkTranslation = checks.reference !== false;
    if (!['quick', 'standard', 'thorough'].includes(next.depth)) next.depth = 'standard';
    options = next;
    changed();
    return getOptions();
  }
  // pageRange と checks は、画面側が使う別名。
  const getOptions = () => ({ ...options, referenceRanges: { ...options.referenceRanges }, pageRange: options.targetRange, checks: { text: options.checkWriting, numeric: options.checkNumbers, reference: options.checkTranslation } });
  const plannerInput = effective => ({ target, references: effective.noReference ? [] : references, options: effective });
  function autoEstimateReferenceRange() {
    if (!target || !references.length) return { reference_range: '' };
    return { reference_range: estimateReferenceRange({ target, reference: references[0], targetRange: options.targetRange }) };
  }
  function previewPlan(effective = options) {
    const modeLabel = { quick: 'クイック', standard: '標準', thorough: '徹底' }[effective.depth], base = { estimatedAiPasses: 0, passDescriptions: [], modeLabel, hasReference: false, maskedGuarantee: true, warnings: [] };
    if (!target) return base;
    try {
      const layout = layoutPlan(plannerInput(effective)), skip = effective.localOnly || !(effective.checkWriting || effective.checkNumbers || (effective.checkTranslation && layout.paired));
      return { ...base, estimatedAiPasses: skip ? 0 : layout.passes.length, passDescriptions: skip ? [] : layout.passes.map(pass => pass.label), hasReference: layout.paired, warnings: layout.warnings };
    } catch (error) { return { ...base, warnings: [String(error?.message || error)] }; }
  }
  function effectiveOptions(profile) {
    const next = { ...options }, type = typeof profile === 'object' && profile ? profile.type : profile;
    if (['quick', 'standard', 'thorough'].includes(type)) next.depth = type;
    // 1往復だけで確かめる検証用の指定。
    if (type === 'proofread') { next.noReference = true; if (Number(profile.samples) === 1) next.depth = 'quick'; }
    if (type === 'consistency') { next.noReference = Boolean(profile.noRef); if (profile.combined && Number(profile.sectionWidth) === 1) next.depth = 'quick'; }
    if (type === 'document_check') next.noReference = true;
    return next;
  }

  // ---- 結果 -----------------------------------------------------------------
  function rebuildFindings() {
    const answered = [...session.answers.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, answer]) => answer.findings.map(withoutInternalSuggestion));
    session.findings = mergeFindings(foldIntoLocal(session.local?.findings || [], answered)).map(item => ({ ...item, review_status: statuses[item.id] || 'open' }));
    emit('onFindingsChange', getFindings(), getCoverage());
    changed();
  }
  const getFindings = () => session.findings.map(item => ({ ...item }));
  function getCoverage() {
    const local = session.local?.coverage, total = target?.units.length || 0;
    const out = { totalUnits: total, checkedUnitsLocal: local?.checkedUnitsLocal || 0, checkedUnitsAi: 0, tablesChecked: local?.tablesChecked || 0, numbersVerified: local?.numbersVerified || 0, isPartial: Boolean(local?.isPartial), uncheckedItems: [...(local?.uncheckedItems || [])] };
    if (!local) return out;
    if (!session.aiRequested) { if (!session.running) { out.uncheckedItems.push({ label: '文章・論理', reason: 'AI による文章・論理のチェックは行っていません。' }); out.isPartial = true; } return out; }
    const plan = session.plan, missing = new Map();
    out.uncheckedItems.push(...(plan?.uncheckedItems || []));
    if (plan) {
      const readers = plan.packets.filter(packet => packet.role !== 'overview'), done = new Set(), open = new Set();
      for (const packet of readers) { const checked = new Set(session.answers.get(packet.packet_id)?.checked || []); for (const page of packet.target_pages) (checked.has(page) ? done : open).add(page); }
      out.checkedUnitsAi = [...done].filter(page => !open.has(page) && !plan.uncheckedItems.some(item => item.unitNumber === page)).length;
      if (!session.running) {
        for (const packet of plan.packets) {
          const answer = session.answers.get(packet.packet_id);
          const why = answer?.readError ? `Copilot が一部を読み取れませんでした（${answer.readError}）。` : session.cancelled && !answer ? '途中で中断したため、AI では確認していません。' : 'AI の回答を受け取れなかったため、確認していません。';
          if (packet.role === 'overview') { if (!answer) out.uncheckedItems.push({ label: '全体の一貫性', reason: why }); continue; }
          for (const page of packet.target_pages) if (answer?.readError || !(answer?.checked || []).includes(page)) missing.set(page, answer && !answer.readError ? 'AI の回答で、確認済みになっていません。' : why);
        }
      }
    } else if (!session.running) out.uncheckedItems.push({ label: '文書全体', reason: session.cancelled ? '途中で中断したため、AI では確認していません。' : 'AI チェックを実行できませんでした。' });
    for (const [page, reason] of missing) if (!out.uncheckedItems.some(item => item.unitNumber === page && /AI/.test(item.reason))) out.uncheckedItems.push({ unitNumber: page, label: target.units[page - 1]?.unitLabel || `${page}`, reason });
    out.isPartial = out.isPartial || out.uncheckedItems.length > 0;
    return out;
  }
  function setFindingStatus(id, status) {
    if (!['open', 'resolved', 'ignored'].includes(status)) throw new Error('状態の指定が正しくありません。');
    if (status === 'open') delete statuses[id]; else statuses[id] = status;
    saveStatuses(); rebuildFindings();
    return getFindings();
  }
  function setInitialReviewStatuses(map = {}) {
    statuses = { ...statuses, ...Object.fromEntries(Object.entries(map).filter(([, status]) => ['open', 'resolved', 'ignored'].includes(status))) };
    saveStatuses(); rebuildFindings();
  }

  // ---- 端末内の検算 --------------------------------------------------------------
  function computeLocal(effective) {
    const used = effective.noReference || !effective.checkTranslation ? [] : references;
    const units = parseRange(effective.targetRange, target.units.length), referenceUnits = Object.fromEntries(used.map(document => [document.id, parseRange(effective.referenceRanges[document.id], document.units.length)]));
    return runLocalChecks({ target, references: used, units, referenceUnits, options: effective });
  }
  function begin(effective, aiRequested) {
    if (!target) throw new Error('先に、チェックする文書を読み込んでください。');
    parseRange(effective.targetRange, target.units.length);
    for (const document of references) parseRange(effective.referenceRanges[document.id], document.units.length);
    session = { ...newSession(), running: true, phase: 'local', startedAt: Date.now(), aiRequested, depth: effective.depth };
    token++;
    changed();
    return token;
  }
  function finish(error = '') {
    Object.assign(session, { running: false, needsVisibility: false, phase: session.cancelled ? 'cancelled' : error ? 'error' : 'done', error: session.cancelled ? '' : error, endedAt: Date.now(), job: session.job });
    for (const state of session.packets.values()) if (!['done', 'error'].includes(state.status)) Object.assign(state, session.cancelled ? { status: 'cancelled' } : { status: 'error', error: state.error || error || '確認できませんでした。' });
    rebuildFindings();
    refreshReady();
  }
  async function localStep(effective, mine) {
    // 画面が「検算中」を描けるように、一度だけ譲ってから計算する。
    await wait(0);
    if (mine !== token) throw new Stopped();
    session.local = computeLocal(effective);
    rebuildFindings();
  }
  async function runLocalChecksOnly() {
    if (session.running) throw new Error('チェックの実行中です。');
    const effective = { ...options, localOnly: true }, mine = begin(effective, false);
    try { await localStep(effective, mine); } catch (error) { if (error instanceof Stopped) return { findings: getFindings(), coverage: getCoverage() }; finish(String(error?.message || error)); throw error; }
    finish();
    return { findings: getFindings(), coverage: getCoverage() };
  }

  // ---- AI チェック（1件ずつ順に） -----------------------------------------------------
  function createPlan(effective, seed = 0) {
    const value = seed || (globalThis.crypto.getRandomValues(new Uint32Array(1))[0] || 1);
    return Object.assign(buildReviewPlan({ ...plannerInput(effective), seed: value }), { effective });
  }
  function preparePlan(effective, seed = 0) { return usePlan(createPlan(effective, seed)); }
  function usePlan(plan) {
    session.plan = plan; session.planKey = keyOf(plan.effective);
    session.packets = new Map(plan.packets.map(packet => [packet.packet_id, { packet_id: packet.packet_id, label: packet.label, status: 'queued', findings_count: 0, error: '', sha256: '' }]));
    return plan;
  }
  async function recoveryMetadata(plan, packets) {
    const { depth, docType, checkWriting, checkNumbers, checkTranslation, targetRange, referenceRanges, noReference = false } = plan.effective;
    // 復元のときに同じ伏字を作り直せたかを確かめるため、送ったテキストの指紋を残す。
    const saved = {}, fingerprints = await Promise.all(packets.map(textPrint));
    packets.forEach((packet, i) => { saved[packet.packet_id] = JSON.stringify({ v: 1, app: APP_VERSION, text: fingerprints[i], depth, docType, checkWriting, checkNumbers, checkTranslation, targetRange, noReference, ranges: references.map(document => referenceRanges[document.id] || '') }); });
    const sections = (noReference ? [] : references).map((document, index) => ({ refId: `REF${index + 1}`, refIndex: index + 1, fileName: document.fileName, originalFileName: document.fileName, totalPages: document.units.length, sourcePageCount: document.units.length, sourceSha256: document.sha256, mode: 'masked-text', pages: [] }));
    return {
      schema: 'kosei-recovery-v1', target_pdf_sha256: target.sha256, mask_seed: plan.seed,
      packets: packets.map(packet => ({ packet_id: packet.packet_id, target_pages: packet.target_pages, kind: packet.kind, has_ref: packet.has_ref, profile: packet.profile, stage_metadata_present: false, stage_index: 1, stage_order: 1, stage_total: 1, stage_id: '', stage_label: '', page_map: [],
        packet_definition: { packetId: packet.packet_id, kind: packet.kind, targetLanguage: target.language, referenceLanguage: references[0]?.language || '', profile: packet.profile, recoveryLens: '', recoveryRound: 0, recoveryStrategy: saved[packet.packet_id], combined: false, targetCheckPages: packet.target_pages, targetContextBeforePages: [], targetContextAfterPages: [], targetContextPages: [], referenceCandidatePages: [], referenceSections: sections } })),
    };
  }
  const textPrint = async packet => (await sha256Hex(new TextEncoder().encode(packet.text))).slice(0, 32);
  async function acceptAnswer(packet, raw, mine) {
    const state = session.packets.get(packet.packet_id);
    if (session.answers.has(packet.packet_id) || state.importing) return;
    state.importing = true;
    try {
      const answer = await importAnswer(raw, packet, session.plan), sha256 = await sha256Hex(new TextEncoder().encode(raw));
      if (mine !== token) return;
      session.answers.set(packet.packet_id, answer);
      Object.assign(state, { status: 'done', findings_count: answer.findings.length, error: '', sha256 });
      if (session.packetStartedAt) session.durations.push(Date.now() - session.packetStartedAt);
      session.packetStartedAt = Date.now();
      rebuildFindings();
    } catch (error) { if (mine === token) { Object.assign(state, { status: 'error', importFailed: true, error: String(error?.message || error) }); changed(); } } finally { state.importing = false; }
  }
  /** ジョブの状態を1回読み、届いた回答をその場で取り込む。 */
  async function pollOnce(jobId, mine) {
    const job = await api(`/api/review/jobs/${jobId}`);
    if (mine !== token) throw new Stopped();
    session.job = { ...session.job, id: jobId, chainId: job.recovery_chain_id || session.job?.chainId || '', ancestors: job.recovery_ancestor_job_ids || [], mode: job.mode };
    for (const item of job.per_packet || []) {
      const packet = session.plan.packets.find(entry => entry.packet_id === item.packet_id), state = packet && session.packets.get(item.packet_id);
      if (!state || state.status === 'done') continue;
      const reply = item.reply_text || item.response_text || '';
      if (['done', 'warning'].includes(item.status) && reply) { if (state.status !== 'error') await acceptAnswer(packet, reply, mine); } else if (item.status === 'error' || item.status === 'cancelled') Object.assign(state, { status: item.status, error: item.error || '' });
      else { if (item.status === 'running' && state.status !== 'running') session.packetStartedAt = Date.now(); Object.assign(state, { status: item.status === 'paused' ? 'queued' : item.status, detail: item.detail || '' }); }
    }
    if (mine !== token) throw new Stopped();
    changed();
    return job;
  }
  const unfinished = () => session.plan.packets.filter(packet => !['done', 'error', 'cancelled'].includes(session.packets.get(packet.packet_id).status));
  const checkCancelled = mine => { if (mine !== token) throw new Stopped(); if (session.cancelRequested) { session.cancelled = true; throw new Stopped(); } };
  async function waitUntilReady(mine, resuming = false) {
    const startedAt = Date.now(), first = await refreshReady();
    for (let errors = 0; ;) {
      checkCancelled(mine);
      const state = ready.state || 'unknown';
      // 止まった直後の「準備完了」は古いことがある。状態が書き換わるか、少し待ってから続ける。
      const fresh = !resuming || ready.updated_at !== first.updated_at || Date.now() - startedAt > resumeMs;
      if (['ready', 'unknown', 'preparing'].includes(state) && fresh) break;
      if (state === 'error' && ++errors > 20) throw new Error('Copilot の画面を準備できませんでした。「Copilot にサインイン」で画面を表示して、状態を確認してください。');
      if (Date.now() - startedAt > SIGNIN_WAIT_MS) throw new Error(SIGNIN_MESSAGE);
      const blocked = state === 'signin_required' || resuming;
      if (session.needsVisibility !== blocked || session.phase !== 'needs_user_visibility') { session.needsVisibility = blocked; session.phase = blocked ? 'needs_user_visibility' : 'preparing'; changed(); }
      await wait(pollMs);
      await refreshReady();
    }
    if (session.needsVisibility) { session.needsVisibility = false; changed(); }
  }
  async function submit(packets, mine) {
    const parent = session.job;
    const body = {
      attach_mode: 'masked-text', target_file_name: target.fileName, target_page_count: target.units.length, target_pdf_sha256: target.sha256, recovery_metadata: await recoveryMetadata(session.plan, packets),
      ...(parent?.id && parent.chainId ? { recovery_chain_id: parent.chainId, recovery_parent_job_id: parent.id, ...(parent.ancestors?.length ? { recovery_ancestor_job_ids: parent.ancestors } : {}) } : {}), packets: packets.map(toServerPacket),
    };
    const { job_id: id } = await api('/api/review/jobs', body);
    if (!id) throw new Error('チェックを開始できませんでした。');
    session.job = { id, chainId: parent?.chainId || '', ancestors: [], mode: 'queued' };
    if (mine !== token) { await api('/api/review/cancel', {}).catch(() => {}); throw new Stopped(); }
  }
  async function acknowledge() {
    const { id, chainId } = session.job;
    for (let i = 0; i < 10; i++) { try { await api(`/api/review/jobs/${id}/ack`, { chain_id: chainId }); return true; } catch (error) { if (error.code !== 'recovery_not_ready') return false; await wait(Math.min(1000, pollMs)); } }
    return false;
  }
  async function runAi(effective, mine) {
    let error = '';
    try {
      session.phase = 'planning'; changed();
      await wait(0);
      checkCancelled(mine);
      const plan = preparePlan(effective);
      changed();
      let resuming = false;
      while (unfinished().length) {
        await waitUntilReady(mine, resuming);
        session.phase = 'ai'; session.packetStartedAt = Date.now(); changed();
        try { await submit(unfinished(), mine); } catch (failure) { if (failure.status === 428) { ready = { ...ready, state: 'signin_required' }; resuming = false; continue; } throw failure; }
        let job, failures = 0;
        for (;;) {
          try { job = await pollOnce(session.job.id, mine); failures = 0; } catch (failure) { if (failure instanceof Stopped || failure.status === 404 || ++failures > 15) throw failure; await wait(pollMs); continue; }
          if (session.cancelRequested && !session.cancelSent) { session.cancelSent = true; await api('/api/review/cancel', {}).catch(() => {}); }
          if (!['queued', 'running'].includes(job.mode)) break;
          await wait(pollMs);
          if (mine !== token) throw new Stopped();
        }
        if (job.mode === 'cancelled') { session.cancelled = true; break; }
        if (job.mode !== 'needs_user_visibility') { if (job.error) error = String(job.error); break; }
        resuming = true;
      }
      if (!session.cancelled) {
        const broken = plan.packets.map(packet => session.packets.get(packet.packet_id)).filter(state => state.status !== 'done');
        if (broken.length === plan.packets.length && broken.length) error = broken[0].error || error || 'Copilot の回答を受け取れませんでした。';
        else if (!broken.length) error = '';
        // 取り込めたら、サーバーに残した回答を消してもらう。取り込めなかった回答があるときは残し、あとから復元できるようにする。
        if (session.job && !broken.some(state => state.error && state.importFailed)) await acknowledge();
      }
    } catch (failure) {
      if (mine !== token) return;
      if (!(failure instanceof Stopped)) error = String(failure?.message || failure);
    }
    if (mine === token) finish(error);
  }
  /** 受け付けたらすぐ true を返す。検算の結果は1秒以内、AI の結果は1回終わるごとに onFindingsChange で届く。 */
  async function startReview(runProfile) {
    if (session.running) return false;
    const effective = effectiveOptions(runProfile), mine = begin(effective, !effective.localOnly);
    try { await localStep(effective, mine); } catch (error) { if (error instanceof Stopped) return true; finish(String(error?.message || error)); throw error; }
    if (session.cancelRequested) { session.cancelled = true; finish(); return true; }
    const wanted = effective.checkWriting || effective.checkNumbers || (effective.checkTranslation && !effective.noReference && references.length > 0);
    if (effective.localOnly || !wanted) { session.aiRequested = false; finish(); return true; }
    runAi(effective, mine);
    return true;
  }
  async function cancelReview() {
    if (!session.running) return;
    session.cancelRequested = true; session.phase = 'cancelling';
    changed();
    const id = session.job?.id;
    if (!id || session.cancelSent || ['done', 'error', 'cancelled', 'needs_user_visibility'].includes(session.job.mode)) return;
    // 中止すると未取り込みの回答は消えるので、届いている分を先に取り込む。
    try { await pollOnce(id, token); } catch { /* 中止を優先する */ }
    if (session.cancelSent) return;
    session.cancelSent = true;
    await api('/api/review/cancel', {}).catch(error => { if (error.status !== 404) { session.cancelSent = false; throw error; } });
  }
  async function acknowledgeCancelled(job) {
    const object = job && typeof job === 'object' ? job : {}, id = String(object.id || object.job_id || (typeof job === 'string' ? job : '') || session.job?.id || '');
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error('中止したチェックの番号が正しくありません。');
    const chain = String(object.recovery_chain_id || object.chain_id || (session.job?.id === id ? session.job.chainId : '') || '') || String((await api(`/api/review/jobs/${id}`)).recovery_chain_id || '');
    for (let i = 0; ; i++) {
      try { await api(`/api/review/jobs/${id}/ack`, { chain_id: chain, discard_cancelled_only: true }); return { job_id: id, chain_id: chain }; } catch (error) { if (error.status !== 409 || i >= 20) throw error; await wait(Math.min(500, pollMs)); }
    }
  }

  // ---- 進み具合 ---------------------------------------------------------------
  function getStatus() {
    const { running, plan, job, packets } = session, states = [...packets.values()], total = states.length, done = states.filter(item => ['done', 'error', 'cancelled'].includes(item.status)).length;
    const current = plan?.packets.find(packet => session.packets.get(packet.packet_id).status === 'running') || plan?.packets.find(packet => session.packets.get(packet.packet_id).status === 'queued') || null, currentPass = current ? plan.packets.indexOf(current) + 1 : total;
    const average = session.durations.length ? session.durations.reduce((a, b) => a + b, 0) / session.durations.length : 75000;
    const remaining = running && total ? Math.max(0, Math.round(average * (total - done) - (session.packetStartedAt ? Math.min(average * 0.9, Date.now() - session.packetStartedAt) : 0))) : 0;
    const label = { idle: '', local: '数値・日付・表記を検算しています', planning: '送る内容の数値を記号に置き換えています', preparing: 'Copilot の準備を待っています', needs_user_visibility: 'Copilot の画面でサインインを確かめてください', cancelling: '中断しています', ai: current?.label || 'AI の回答を取り込んでいます', done: '完了しました', cancelled: '中断しました', error: '最後まで終わりませんでした' }[session.phase] || '';
    return {
      job_id: job?.id || '', running, card: running ? `AIチェック ${done} / ${total}` : label, detail: running ? label : session.error,
      progress: { phase: session.phase, stage_label: label, stage_index: currentPass, stage_total: total, done, total, remaining_ms: remaining, remaining_label: remaining ? (remaining < 60000 ? '残り1分以内' : `残り約${Math.ceil(remaining / 60000)}分`) : '' },
      needs_user_visibility: session.needsVisibility, last_error: session.error, total_pages: target?.units.length || 0,
      depth: session.depth || options.depth, currentPass, totalPasses: total, passLabel: current?.label || '', elapsedMs: session.startedAt ? (session.endedAt || Date.now()) - session.startedAt : 0,
      findingsCount: session.findings.length, localDone: Boolean(session.local), aiDone: session.aiRequested && !running && total > 0 && states.every(item => item.status === 'done'), cancelled: session.cancelled,
    };
  }
  function getPackets() {
    if (!session.packets.size && session.aiRequested && !session.running) return [{ packet_id: 'KOSEI_P001', label: 'AIチェック', status: session.cancelled ? 'cancelled' : 'error', findings_count: 0, error: session.error }];
    return [...session.packets.values()].map(({ packet_id, label, status, findings_count, error }) => ({ packet_id, label, status, findings_count, error }));
  }
  const getImportedAnswerSummary = () => [...session.packets.values()].filter(item => item.sha256).map(({ packet_id, findings_count, sha256 }) => ({ packet_id, findings_count, sha256 }));

  // ---- 手動入出力 ---------------------------------------------------------------
  const keyOf = effective => JSON.stringify([target?.id, references.map(item => item.id), { ...effective, localOnly: false }]);
  /** 手動で渡す依頼の一式。実行済みのチェックと条件が同じならその依頼を、違えば別に作って手元に置く。 */
  function manualPlan() {
    const effective = { ...options, localOnly: false }, key = keyOf(effective);
    if (session.plan && session.planKey === key) return session.plan;
    if (manual?.key !== key) manual = { key, plan: createPlan(effective) };
    return manual.plan;
  }
  /** 依頼文を作るだけ。画面の状態・指摘・確認範囲は、回答を取り込むまで変えない。 */
  function buildManualPromptPackage() {
    if (!target) throw new Error('先に、チェックする文書を読み込んでください。');
    if (session.running) throw new Error('チェックの実行中です。');
    const { packets } = manualPlan();
    return {
      files: packets.flatMap(packet => [{ name: packet.prompt_name, content: packet.prompt }, { name: packet.text_name, content: packet.text }]),
      instructions: '1回分ずつ、依頼文を貼り付けて同じ番号のテキストを添付し、返ってきた回答をそのまま取り込んでください。数値は記号に置き換えてあります。',
      packetsMeta: packets.map(({ packet_id, label, target_pages, has_ref, prompt_name, text_name }) => ({ packet_id, label, target_pages, has_ref, prompt_name, text_name })),
      packets: packets.map(({ packet_id, label, prompt, text, prompt_name, text_name }) => ({ packet_id, label, prompt, text, prompt_name, text_name })),
    };
  }
  async function importManualResponseText(rawText, packetId = '') {
    if (!target) throw new Error('先に、チェックする文書を読み込んでください。');
    if (session.running) throw new Error('チェックの実行中です。');
    const plan = manualPlan(), mine = token, answered = String(parseJsonLoose(rawText).packet_id || ''), id = packetId || answered, packet = plan.packets.find(item => item.packet_id === id) || (!id && plan.packets.length === 1 ? plan.packets[0] : null);
    if (!packet) throw new Error('どの依頼文への回答か分かりません。依頼文の番号を選んでください。');
    const answer = await importAnswer(rawText, packet, plan), sha256 = await sha256Hex(new TextEncoder().encode(rawText));
    if (mine !== token) throw new Error('取り込みの途中で文書やチェックが変わりました。もう一度取り込んでください。');
    // ここまで読み取れて初めて、手動の依頼を今のチェックにする。別の条件で受け取った回答とは混ぜない。
    const before = new Set(session.findings.map(item => item.id));
    if (session.plan !== plan) { session = { ...newSession(), local: session.local || computeLocal(plan.effective), depth: plan.effective.depth }; usePlan(plan); }
    for (const item of session.local?.findings || []) before.add(item.id);
    session.answers.set(packet.packet_id, answer); session.aiRequested = true;
    Object.assign(session.packets.get(packet.packet_id), { status: 'done', findings_count: answer.findings.length, error: '', importFailed: false, sha256 });
    if (session.phase === 'idle' || [...session.packets.values()].every(item => item.status === 'done')) Object.assign(session, { phase: 'done', error: '', cancelled: false });
    rebuildFindings();
    return { addedCount: session.findings.filter(item => !before.has(item.id)).length, findings: getFindings() };
  }

  // ---- 前回の結果 ---------------------------------------------------------------
  async function probeRecoverable() { try { const info = await api('/api/review/recoverable'); recoverable = info.recoverable ? info : null; } catch { recoverable = null; } changed(); return recoverable; }
  async function restoreRecoverableJob() {
    assertIdle();
    if (!recoverable || !target) return false;
    const result = await api('/api/review/recoverable/result'), metadata = result.recovery_metadata || {}, definitions = (metadata.packets || []).map(item => item.packet_definition).filter(Boolean);
    if (String(result.target_pdf_sha256 || '').toLowerCase() !== target.sha256) throw new Error(`前回とは別の文書です。「${result.target_file_name || '前回の文書'}」を読み込んでから復元してください。`);
    let saved;
    try { saved = JSON.parse(definitions[0].recoveryStrategy); } catch { saved = null; }
    if (saved?.v !== 1) throw new Error('前回の結果は、別の版のアプリで作られたため復元できません。もう一度チェックしてください。');
    const needed = [...new Map(definitions.flatMap(item => item.referenceSections || []).map(item => [item.refIndex, item])).values()].sort((a, b) => a.refIndex - b.refIndex), ordered = needed.map(item => references.find(document => document.sha256 === String(item.sourceSha256).toLowerCase()));
    if (ordered.some(item => !item)) throw new Error(`前回使った原文「${needed[ordered.findIndex(item => !item)].fileName}」も追加してから復元してください。`);
    if (!saved.noReference) references = ordered;
    const { ranges = [], noReference, text: _text, app: _app, v: _v, ...rest } = saved;
    options = { ...options, ...Object.fromEntries(Object.entries(rest).filter(([key]) => key in DEFAULT_OPTIONS)), referenceRanges: Object.fromEntries(references.map((document, i) => [document.id, ranges[i] || '']).filter(([, range]) => range)), localOnly: false };
    const effective = { ...options, noReference }, mine = begin(effective, true);
    try {
      await localStep(effective, mine);
      preparePlan(effective, Number(metadata.mask_seed));
      // 記号の割り当てが前回と1つでも違えば、別の数値に戻してしまう。1件でも合わなければ取り込まない。
      for (const definition of definitions) { const packet = session.plan.packets.find(entry => entry.packet_id === definition.packetId); if (!packet || JSON.parse(definition.recoveryStrategy).text !== await textPrint(packet)) throw new Error('前回と同じ条件を作り直せないため、復元できません。もう一度チェックしてください。'); }
      session.job = { id: result.id, chainId: result.recovery_chain_id, ancestors: [], mode: result.mode };
      for (const item of result.packets || []) { const packet = session.plan.packets.find(entry => entry.packet_id === item.packet_id), raw = item.reply_text || item.raw_answer; if (packet && raw && ['done', 'warning'].includes(item.status)) await acceptAnswer(packet, raw, mine); }
      if (session.answers.size && await acknowledge()) recoverable = null;
      finish(session.answers.size ? '' : '前回の回答を取り込めませんでした。もう一度チェックしてください。');
    } catch (error) { if (!(error instanceof Stopped)) { finish(String(error?.message || error)); throw error; } }
    return session.answers.size > 0;
  }
  async function discardRecoverableJob() {
    if (!recoverable) return;
    try { await api('/api/review/recoverable/ack', {}); } catch (error) { if (error.status !== 404) throw error; }
    recoverable = null;
    changed();
  }

  function getReportPayload() {
    return { version: APP_VERSION, generatedAt: new Date().toISOString(), file_name: target?.fileName || '', total_pages: target?.units.length || 0, reference_file_name: references[0]?.fileName || '', reference_file_names: references.map(item => item.fileName), targetDoc: target, referenceDocs: [...references], findings: getFindings(), coverage: getCoverage(), packets: getPackets(), options: getOptions() };
  }

  return {
    async init() {
      const health = await api('/__health');
      if (health.app !== 'pdf-kosei-assist') throw new Error('アプリの本体に接続できませんでした。');
      version = String(health.version || '');
      if (version && version !== APP_VERSION) throw new Error(`アプリの本体（v${version}）と画面（v${APP_VERSION}）の版が違います。アプリを終了して、起動し直してください。`);
      await Promise.all([refreshReady(), probeRecoverable()]);
      watchReady();
    },
    destroy() { destroyed = true; token++; clearTimeout(readyTimer); },
    getReadyState, openSignin,
    loadTargetFile: (file, name) => loadGuarded(() => loadDocument(file, name || file?.name), setTarget),
    loadTargetFromUrl: (url, name) => loadGuarded(async () => loadDocument(await fetchBytes(url), name), setTarget),
    loadTargetText: (text, title = '貼り付けテキスト.txt') => loadGuarded(() => loadPastedText(text, title), setTarget),
    addReferenceFile: (file, name) => loadGuarded(() => loadDocument(file, name || file?.name), addReference),
    addReferenceFromUrl: (url, name) => loadGuarded(async () => loadDocument(await fetchBytes(url), name), addReference),
    addReferenceText: (text, title = '日本語原文（貼り付け）.txt') => loadGuarded(() => loadPastedText(text, title), addReference),
    removeReference, clearReferences, clearAll, swapTargetAndFirstReference, detectLanguageFromUrl,
    getDocuments: () => ({ target, references: [...references] }),
    setOptions, getOptions, autoEstimateReferenceRange, previewPlan: () => previewPlan(), runLocalChecksOnly, startReview, cancelReview, acknowledgeCancelled,
    getStatus, getPackets, getImportedAnswerSummary, getFindings, getCoverage, setFindingStatus, setInitialReviewStatuses, buildManualPromptPackage, importManualResponseText,
    getRecoverableInfo: () => (recoverable ? { ...recoverable } : null), restoreRecoverableJob, discardRecoverableJob, getReportPayload,
  };
}
