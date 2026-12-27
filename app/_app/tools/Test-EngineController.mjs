// 画面との約束（engine-controller.mjs）を、偽のサーバーで通しで確かめる。ブラウザーと Copilot は使わない。
import assert from 'node:assert/strict';
import { APP_VERSION, SUPPORTED_EXTENSIONS, createKoseiEngineController, isSameClaim } from '../js/engine-controller.mjs';
import { withoutInternalSuggestion } from '../js/answer-checks.mjs';
import { normalizeSuggestionIntegrityFinding } from '../js/finding-quality.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, what, limit = 8000) { const start = Date.now(); while (!check()) { if (Date.now() - start > limit) throw new Error(`待っても進みません: ${what}`); await sleep(5); } }
const JOB = n => String(n).padStart(32, '0'), CHAIN = 'c'.repeat(32);

/** 本体サーバーのうち、画面が使う分だけを真似る。1件ずつ順に終え、同時に2件は進めない。 */
function fakeServer({ replies = {}, stopAt = '', signinFirst = false } = {}) {
  const server = { calls: [], jobs: new Map(), ready: { state: 'ready', detail: '', updated_at: 1 }, recoverable: null, files: new Map(), stopAt, postErrors: signinFirst ? [{ status: 428, body: { error: 'サインインが必要です。', code: 'copilot_signin_required' } }] : [], maxRunning: 0, hold: false, shown: 0, ackRetries: 1 };
  const reply = (body, status = 200) => ({ ok: status < 300, status, json: async () => structuredClone(body), arrayBuffer: async () => body });
  const answerFor = packet => (typeof replies === 'function' ? replies(packet) : replies[packet.packet_id]) ?? JSON.stringify({ packet_id: packet.packet_id, checked_pages: packet.target_pages, checked_pages_all: true, no_findings_reason: '確認しました', findings: [] });
  function advance(job) {
    if (job.mode === 'queued') { job.mode = 'running'; return; }
    if (job.mode !== 'running' || server.hold) return;
    const running = job.per_packet.find(item => item.status === 'running');
    if (running) { const text = answerFor(job.packets.find(packet => packet.packet_id === running.packet_id)); Object.assign(running, text === 'ERROR' ? { status: 'error', error: '応答がありません' } : { status: 'done', reply_text: text, response_text: text, model_used: 'mock' }); return; }
    const next = job.per_packet.find(item => item.status === 'queued');
    if (!next) { job.mode = 'done'; job.recovery_checkpoint_ready = true; return; }
    if (next.packet_id === server.stopAt) { server.stopAt = ''; next.status = 'paused'; job.mode = 'needs_user_visibility'; job.recovery_checkpoint_ready = true; server.ready = { ...server.ready, state: 'signin_required' }; return; }
    next.status = 'running'; server.maxRunning = Math.max(server.maxRunning, job.per_packet.filter(item => item.status === 'running').length);
  }
  server.fetch = async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    server.calls.push({ path, method: init.method || 'GET', body });
    if (server.files.has(path)) { const bytes = server.files.get(path); return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }; }
    if (path === '/__health') return reply({ ok: true, app: 'pdf-kosei-assist', version: APP_VERSION });
    if (path === '/api/ready-state') return reply(server.ready);
    if (path === '/api/show-copilot') { server.shown++; return reply({ ok: true }); }
    if (path === '/api/review/recoverable') return reply(server.recoverable ? { recoverable: true, ...server.recoverable } : { recoverable: false });
    if (path === '/api/review/recoverable/result') return server.recoverable ? reply(server.recoverable) : reply({ error: 'ありません' }, 404);
    if (path === '/api/review/recoverable/ack') { server.recoverable = null; return reply({ ok: true }); }
    if (path === '/api/review/cancel') { for (const job of server.jobs.values()) if (!['done', 'cancelled'].includes(job.mode)) { job.mode = 'cancelled'; for (const item of job.per_packet) if (item.status !== 'done') item.status = 'cancelled'; else item.reply_text = item.response_text = ''; } return reply({ ok: true }); }
    if (path === '/api/review/jobs') {
      const failure = server.postErrors.shift();
      if (failure) { server.ready = { ...server.ready, state: 'signin_required' }; return reply(failure.body, failure.status); }
      if ([...server.jobs.values()].some(job => ['queued', 'running'].includes(job.mode))) return reply({ error: '実行中です。' }, 409);
      const id = JOB(server.jobs.size + 1), job = { id, mode: 'queued', body, packets: body.packets, per_packet: body.packets.map(packet => ({ packet_id: packet.packet_id, status: 'queued' })), recovery_chain_id: body.recovery_chain_id || CHAIN, recovery_ancestor_job_ids: body.recovery_parent_job_id ? [...(body.recovery_ancestor_job_ids || []), body.recovery_parent_job_id] : [] };
      server.jobs.set(id, job);
      return reply({ job_id: id });
    }
    const m = path.match(/^\/api\/review\/jobs\/([0-9a-f]{32})(\/ack)?$/), job = m && server.jobs.get(m[1]);
    if (!job) return reply({ error: 'ありません' }, 404);
    if (m[2]) { if (body.chain_id !== job.recovery_chain_id) return reply({ error: '番号違い' }, 400); if (server.ackRetries-- > 0) return reply({ error: '準備中', code: 'recovery_not_ready' }, 409); job.acked = body; return reply({ ok: true, job_id: job.id, chain_id: job.recovery_chain_id }); }
    advance(job);
    const { packets, body: _, ...state } = job;
    return reply(state);
  };
  return server;
}
function memoryStorage() { const map = new Map(); return { map, getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value), removeItem: key => map.delete(key) }; }
function open(server, storage = memoryStorage()) {
  const events = { state: 0, findings: [], ready: [] };
  const engine = createKoseiEngineController({ fetch: server.fetch, storage, pollIntervalMs: 5, readyIntervalMs: 500, resumeWaitMs: 60, onStateChange: () => { events.state++; }, onFindingsChange: (findings, coverage) => events.findings.push({ findings, coverage, running: engine?.getStatus().running }), onReadyStateChange: state => events.ready.push(state) });
  return { engine, events, storage };
}
const done = engine => until(() => !engine.getStatus().running, 'チェックの終わり');
const JA = '2025年度の売上高は1,820百万円でした。\n営業利益は96百万円に増加しました。', EN = 'Net sales were ¥1,280 million in fiscal 2025.\nOperating income incresed to ¥96 million.';
const LONG = Array.from({ length: 4 }, (_, i) => `# ${'甲乙丙丁'[i]}部の方針\n${`${'甲乙丙丁'[i]}部は設備の点検と人材の育成を合わせて進めます。`.repeat(400)}`).join('\n');
const typoReply = packet => JSON.stringify({ packet_id: packet.packet_id, checked_pages: packet.target_pages, checked_pages_all: true, findings: [{ page: 1, severity: 'medium', category: 'typo', issue_summary: 'つづりの誤り', quote: 'Operating income incresed', suggestion: 'Operating income increased', suggestion_kind: 'replacement', reason: 'つづり' }] });

// ---- 約束した名前がすべてある ----
{
  const { engine } = open(fakeServer());
  assert.equal(APP_VERSION, '96.0'); assert.deepEqual(SUPPORTED_EXTENSIONS, ['.pdf', '.docx', '.xlsx', '.xlsm', '.csv', '.tsv', '.pptx', '.txt', '.md']);
  for (const name of 'init destroy getReadyState openSignin loadTargetFile loadTargetFromUrl loadTargetText addReferenceFile addReferenceFromUrl addReferenceText removeReference clearReferences clearAll swapTargetAndFirstReference detectLanguageFromUrl getDocuments setOptions getOptions autoEstimateReferenceRange previewPlan runLocalChecksOnly startReview cancelReview acknowledgeCancelled getStatus getPackets getImportedAnswerSummary getFindings getCoverage setFindingStatus setInitialReviewStatuses buildManualPromptPackage importManualResponseText getRecoverableInfo restoreRecoverableJob discardRecoverableJob getReportPayload'.split(' ')) assert.equal(typeof engine[name], 'function', name);
  assert.equal(engine.getStatus().running, false); assert.deepEqual(engine.getFindings(), []); assert.equal(engine.previewPlan().maskedGuarantee, true);
  await assert.rejects(engine.startReview(), /読み込んで/);
  engine.destroy();
}
// ---- 日英の照合を最後まで。検算が先に届き、AI の結果が後から加わる ----
{
  const server = fakeServer({ replies: typoReply }), { engine, events, storage } = open(server);
  await engine.init();
  assert.equal(engine.getReadyState().copilotReady, true); assert.equal(engine.getReadyState().state, 'ready');
  server.files.set('/api/drop/x/input/1', new TextEncoder().encode(EN)); server.files.set('/api/drop/x/input/2', new TextEncoder().encode(JA));
  assert.deepEqual([(await engine.detectLanguageFromUrl('/api/drop/x/input/1', 'a.txt')).language, (await engine.detectLanguageFromUrl('/api/drop/x/input/2', 'b.txt')).language], ['英語', '日本語']);
  const document = await engine.loadTargetFromUrl('/api/drop/x/input/1', 'report_en.txt'); await engine.addReferenceFromUrl('/api/drop/x/input/2', 'report_ja.txt');
  assert.equal(document.fileName, 'report_en.txt'); assert.equal(engine.getDocuments().references.length, 1);
  const preview = engine.previewPlan();
  assert.equal(preview.estimatedAiPasses, 1); assert.equal(preview.hasReference, true); assert.equal(preview.modeLabel, '標準');
  const startedAt = Date.now();
  assert.equal(await engine.startReview('standard'), true);
  assert.ok(Date.now() - startedAt < 1000); assert.equal(engine.getStatus().running, true); assert.equal(engine.getStatus().localDone, true);
  assert.equal(await engine.startReview('standard'), false, '二重に始められる');
  await assert.rejects(engine.loadTargetText('別の文書'), /実行中/);
  const first = events.findings.find(item => item.findings.length);
  assert.ok(first && first.findings.every(item => item.source === 'local'), '検算の結果が先に届いていない');
  await done(engine);
  const status = engine.getStatus(), findings = engine.getFindings();
  assert.equal(status.last_error, ''); assert.equal(status.aiDone, true); assert.equal(status.progress.done, 1); assert.match(status.job_id, /^[0-9a-f]{32}$/);
  const local = findings.find(item => item.source === 'local'), ai = findings.find(item => item.source === 'ai');
  assert.ok(local && ai); assert.equal(ai.quote, 'Operating income incresed'); assert.equal(ai.review_status, 'open');
  assert.deepEqual(engine.getPackets().map(item => item.status), ['done']); assert.match(engine.getImportedAnswerSummary()[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual([engine.getCoverage().isPartial, engine.getCoverage().checkedUnitsAi, engine.getCoverage().totalUnits], [false, document.unitCount, document.unitCount]);
  // 送ったのは、伏字のテキストだけ。原本を渡す項目は無い。
  const [{ body }] = server.calls.filter(call => call.path === '/api/review/jobs');
  assert.equal(body.attach_mode, 'masked-text'); assert.equal(body.recovery_metadata.schema, 'kosei-recovery-v1');
  assert.doesNotMatch(JSON.stringify(body.packets), /1,280|1280|1,820|1820|report_en/); assert.doesNotMatch(JSON.stringify(body), /base64|pdf_path|target_pdf"/);
  assert.ok(server.jobs.get(status.job_id).acked, '取り込んだあとの片付けをしていない');
  // 消し込みは文書ごとに保存し、同じ文書を開き直すと戻る。中身や引用は保存しない。
  engine.setFindingStatus(ai.id, 'resolved');
  assert.doesNotMatch([...storage.map.values()].join(), /Operating|incresed/);
  const again = open(server, storage); await again.engine.loadTargetText(EN, 'report_en.txt');
  await again.engine.startReview('standard'); await done(again.engine);
  assert.equal(again.engine.getFindings().find(item => item.source === 'ai').review_status, 'resolved');
  assert.throws(() => engine.setFindingStatus(ai.id, 'x'));
  const payload = engine.getReportPayload();
  assert.deepEqual([payload.version, payload.file_name, payload.reference_file_name, payload.packets.length], ['96.0', 'report_en.txt', 'report_ja.txt', 1]);
  assert.equal(await engine.swapTargetAndFirstReference(), true); assert.equal(engine.getDocuments().target.fileName, 'report_ja.txt'); assert.deepEqual(engine.getFindings(), []);
  engine.destroy(); again.engine.destroy();
}
// ---- 長い文書: 1件ずつ進み、1件終わるごとに結果が届く ----
{
  const server = fakeServer(), { engine, events } = open(server);
  await engine.loadTargetText(LONG, 'long.md');
  assert.ok(engine.previewPlan().estimatedAiPasses >= 3);
  await engine.startReview('full'); await done(engine);
  assert.equal(server.maxRunning, 1); assert.equal(server.jobs.size, 1);
  assert.ok(events.findings.length >= engine.getPackets().length + 1);
  assert.equal(engine.getCoverage().isPartial, false);
  engine.destroy();
}
// ---- 途中の1件だけ失敗: ほかの結果を残し、確認していない範囲を示す ----
{
  const server = fakeServer({ replies: packet => (packet.packet_id === 'KOSEI_P003' ? 'ERROR' : packet.packet_id === 'KOSEI_P002' ? 'これは JSON ではありません' : undefined) }), { engine } = open(server);
  await engine.loadTargetText(LONG, 'long.md'); await engine.startReview('standard'); await done(engine);
  assert.deepEqual(engine.getPackets().slice(0, 3).map(item => item.status), ['done', 'error', 'error']);
  const coverage = engine.getCoverage();
  assert.equal(coverage.isPartial, true); assert.ok(coverage.uncheckedItems.length); assert.ok(coverage.checkedUnitsAi < coverage.totalUnits);
  assert.ok(![...server.jobs.values()][0].acked, '読み取れなかった回答を消している');
  engine.destroy();
}
// ---- 開始時にサインインが要る → 済んだら自動で始まる ----
{
  const server = fakeServer({ signinFirst: true }), { engine } = open(server);
  await engine.loadTargetText('設備の点検を進めます。', 'a.txt'); await engine.startReview();
  await until(() => engine.getStatus().needs_user_visibility, 'サインイン待ち');
  assert.equal(engine.getStatus().running, true); assert.equal(engine.getReadyState().signinRequired, true); await engine.openSignin(); assert.equal(server.shown, 1);
  server.ready = { ...server.ready, state: 'ready', updated_at: 2 };
  await done(engine); assert.equal(engine.getStatus().last_error, ''); assert.equal(server.jobs.size, 1);
  engine.destroy();
}
// ---- 途中でサインインが切れる → 残りだけを続きから送る ----
{
  const server = fakeServer({ stopAt: 'KOSEI_P002' }), { engine } = open(server);
  await engine.loadTargetText(LONG, 'long.md'); await engine.startReview();
  await until(() => engine.getStatus().needs_user_visibility, 'サインイン待ち'); assert.equal(engine.getStatus().progress.done, 1);
  server.ready = { ...server.ready, state: 'ready', updated_at: 3 };
  await done(engine);
  const [, second] = [...server.jobs.values()];
  assert.equal(server.jobs.size, 2); assert.ok(!second.packets.some(packet => packet.packet_id === 'KOSEI_P001')); assert.deepEqual([second.body.recovery_chain_id, second.body.recovery_parent_job_id], [CHAIN, JOB(1)]);
  assert.ok(engine.getPackets().every(item => item.status === 'done')); assert.equal(engine.getCoverage().isPartial, false);
  engine.destroy();
}
// ---- 中断: 済んだ分は残し、残りは未確認として示す ----
{
  const server = fakeServer({ replies: packet => { if (packet.packet_id === 'KOSEI_P002') server.hold = true; } }), { engine } = open(server);
  await engine.loadTargetText(LONG, 'long.md'); await engine.startReview();
  await until(() => engine.getStatus().progress.done >= 1, '1件目');
  await engine.cancelReview(); await done(engine);
  const status = engine.getStatus();
  assert.equal(status.cancelled, true); assert.equal(status.last_error, ''); assert.equal(engine.getPackets()[0].status, 'done'); assert.equal(engine.getPackets().at(-1).status, 'cancelled');
  assert.ok(engine.getCoverage().uncheckedItems.some(item => /中断/.test(item.reason)));
  const job = server.jobs.get(status.job_id); server.ackRetries = 1;
  assert.deepEqual(await engine.acknowledgeCancelled({ id: status.job_id, recovery_chain_id: CHAIN }), { job_id: status.job_id, chain_id: CHAIN }); assert.equal(job.acked.discard_cancelled_only, true);
  assert.deepEqual(await engine.acknowledgeCancelled(status.job_id), { job_id: status.job_id, chain_id: CHAIN });
  engine.destroy();
}
// ---- 前回の結果の復元（同じ文書のときだけ） ----
{
  const server = fakeServer({ replies: typoReply }), first = open(server);
  await first.engine.loadTargetText(EN, 'report_en.txt'); await first.engine.addReferenceText(JA, 'report_ja.txt'); await first.engine.startReview('standard'); await done(first.engine);
  const job = [...server.jobs.values()][0], before = first.engine.getFindings();
  server.recoverable = { id: job.id, recovery_chain_id: CHAIN, mode: 'done', target_file_name: 'report_en.txt', target_pdf_sha256: job.body.target_pdf_sha256, recovery_metadata: job.body.recovery_metadata, packets: job.per_packet.map(item => ({ packet_id: item.packet_id, status: item.status, raw_answer: item.reply_text })) };
  const next = open(server); await next.engine.init();
  assert.ok(next.engine.getRecoverableInfo()); assert.equal(await next.engine.restoreRecoverableJob(), false, '文書が無いのに復元している');
  await next.engine.loadTargetText('別の文書です。', 'x.txt'); await assert.rejects(next.engine.restoreRecoverableJob(), /別の文書/);
  await next.engine.loadTargetText(EN, 'report_en.txt'); await assert.rejects(next.engine.restoreRecoverableJob(), /report_ja\.txt/);
  await next.engine.addReferenceText(JA, 'report_ja.txt'); assert.equal(await next.engine.restoreRecoverableJob(), true);
  assert.deepEqual(next.engine.getFindings(), before); assert.equal(next.engine.getRecoverableInfo(), null);
  // 送ったときと同じ伏字を作り直せなければ、数値を取り違えるので取り込まない。
  const changed = structuredClone(job.body.recovery_metadata); changed.mask_seed = (changed.mask_seed % 1000) + 1;
  server.recoverable = { id: job.id, mode: 'done', target_pdf_sha256: job.body.target_pdf_sha256, recovery_metadata: changed, packets: [] };
  const wrong = open(server); await wrong.engine.init(); await wrong.engine.loadTargetText(EN, 'report_en.txt'); await wrong.engine.addReferenceText(JA, 'report_ja.txt');
  await assert.rejects(wrong.engine.restoreRecoverableJob(), /作り直せない/); assert.ok(!wrong.engine.getFindings().some(item => item.source === 'ai')); wrong.engine.destroy();
  server.recoverable = { id: job.id }; const third = open(server); await third.engine.init(); await third.engine.discardRecoverableJob(); assert.equal(third.engine.getRecoverableInfo(), null); assert.equal(server.recoverable, null);
  for (const { engine } of [first, next, third]) engine.destroy();
}
// ---- 検算だけ・手動・設定・1回だけの検証用プロファイル ----
{
  const server = fakeServer({ replies: typoReply }), { engine } = open(server);
  await engine.loadTargetText(EN, 'report_en.txt'); await engine.addReferenceText(JA, 'report_ja.txt');
  const result = await engine.runLocalChecksOnly();
  assert.equal(server.calls.some(call => call.path === '/api/review/jobs'), false); assert.ok(result.findings.length); assert.equal(result.coverage.isPartial, true); assert.equal(result.coverage.checkedUnitsAi, 0);
  const options = engine.setOptions({ pageRange: '1', checks: { text: false } }); assert.equal(options.targetRange, '1'); assert.equal(options.checkWriting, false); assert.equal(engine.setOptions({ checkWriting: true, targetRange: '' }).checks.text, true);
  const before = JSON.stringify([{ ...engine.getStatus(), elapsedMs: 0 }, engine.getFindings(), engine.getCoverage(), engine.getPackets()]);
  const manual = engine.buildManualPromptPackage();
  // 依頼文を作っただけ・読めない回答を貼っただけでは、検算だけを終えた状態を変えない。
  const snapshot = () => JSON.stringify([{ ...engine.getStatus(), elapsedMs: 0 }, engine.getFindings(), engine.getCoverage(), engine.getPackets()]);
  assert.equal(snapshot(), before); assert.deepEqual(engine.buildManualPromptPackage(), manual);
  await assert.rejects(engine.importManualResponseText('壊れた回答', 'KOSEI_P001')); assert.equal(snapshot(), before); assert.doesNotMatch(before, /受け取れなかった/);
  assert.equal(manual.files.length, 2); assert.equal(manual.packets.length, 1); assert.doesNotMatch(JSON.stringify(manual), /1,280|1,820|report_en/);
  const added = await engine.importManualResponseText(typoReply({ packet_id: 'KOSEI_P001', target_pages: [1] }), 'KOSEI_P001'); assert.equal(added.addedCount, 1); assert.equal(engine.getCoverage().isPartial, false);
  await assert.rejects(engine.importManualResponseText('壊れた回答', 'KOSEI_P001'));
  for (const [profile, hasRef] of [[{ type: 'proofread', samples: 1 }, false], [{ type: 'consistency', sectionWidth: 1, overlap: 0, combined: true }, true], ['document_check', false], ['quick', true]]) {
    assert.equal(await engine.startReview(profile), true); await done(engine);
    const last = [...server.jobs.values()].at(-1); assert.equal(last.packets.length, 1); assert.equal(last.packets[0].has_ref, hasRef, JSON.stringify(profile));
  }
  engine.setOptions({ localOnly: true }); await engine.startReview('standard'); await done(engine); assert.equal(engine.getCoverage().uncheckedItems.length > 0, true);
  engine.setOptions({ localOnly: false, targetRange: '99' }); await assert.rejects(engine.startReview(), /範囲/); assert.equal(engine.getStatus().running, false);
  engine.clearAll(); assert.equal(engine.getDocuments().target, null);
  await engine.loadTargetText('本文', 'a.txt'); for (let i = 0; i < 5; i++) await engine.addReferenceText(`原文${i}`, `r${i}.txt`); await assert.rejects(engine.addReferenceText('六つ目', 'r6.txt'), /5件/);
  engine.removeReference(engine.getDocuments().references[0].id); assert.equal(engine.getDocuments().references.length, 4); engine.clearReferences(); assert.equal(engine.getDocuments().references.length, 0);
  engine.destroy();
}
// ---- サーバーが落ちた・開始できない: 検算の結果を残して理由を示す ----
{
  const server = fakeServer(), { engine } = open(server);
  server.postErrors.push({ status: 503, body: { error: 'Copilot の準備ができていません。', code: 'copilot_not_ready' } });
  await engine.loadTargetText(EN, 'report_en.txt'); await engine.addReferenceText(JA, 'report_ja.txt'); await engine.startReview(); await done(engine);
  assert.match(engine.getStatus().last_error, /準備ができていません/); assert.ok(engine.getFindings().length); assert.ok(engine.getPackets().every(item => item.status === 'error')); assert.equal(engine.getCoverage().isPartial, true);
  engine.destroy();
}
// 検算・原文照合・AI が同じ合計を指摘。AI が取り込み時に棄却されていないことも確認する。
{
  const replies = packet => {
    const line = packet.text.split('\n').find(text => /^Total\b/.test(text.trim()));
    if (!line) return;
    return JSON.stringify({ packet_id: packet.packet_id, checked_pages_all: true, findings: [
      { page: 1, severity: 'high', category: 'logic', issue_summary: '合計が原文と異なります', quote: line.trim(), suggestion: '合計を確認する', suggestion_kind: 'action', reason: '内訳の合計と一致しません。' },
    ] });
  };
  const { engine } = open(fakeServer({ replies }));
  await engine.loadTargetText('This table shows the estimated training costs.\n\nItem\tAmount\nA\t150,000\nB\t80,000\nC\t20,000\nTotal\t260,000', 'target.txt');
  await engine.addReferenceText('研修にかかる費用を報告します。\n\n項目\t金額\nA\t150,000\nB\t80,000\nC\t20,000\n合計\t250,000', 'source.txt');
  await engine.startReview('standard'); await done(engine);
  assert.equal(engine.getStatus().last_error, '');
  assert.ok(engine.getPackets().some(packet => packet.findings_count === 1));
  const findings = engine.getFindings();
  assert.deepEqual(findings.map(f => [f.source, f.category, f.reference_quote]), [['local', 'sum_mismatch', '合計 | 250,000']]);
  engine.destroy();
}
// ---- 検算と同じ誤りを AI も返す: 1件にまとめ、作り直しを頼む内部向けの文を出さない ----
{
  const source = '開催日は2026年12月25日（木）です。申込は2026年12月24日（木）までに確認しまた(必須)\n\n品目\t4月\t5月\n資材\t500\t300\n運送\t700\t400\n合計\t1,250\t700\n';
  // 伏字のまま返す Copilot の代わりに、送られた本文から該当する行を引用する。
  const replies = packet => {
    const line = pattern => packet.text.split('\n').find(item => pattern.test(item)).trim();
    const sentence = line(/開催日は/).replace(/^.*?(?=開催日は)/, '');
    return JSON.stringify({ packet_id: packet.packet_id, checked_pages: packet.target_pages, checked_pages_all: true, findings: [
      { page: 1, severity: 'high', category: 'typo', issue_summary: '曜日が日付と合っていません', quote: sentence.split('です')[0], suggestion: '開催日は2026年12月25日（金）', suggestion_kind: 'replacement', reason: 'この日は金曜日です。', confidence: 0.9 },
      { page: 1, severity: 'high', category: 'logic', issue_summary: '合計が内訳と一致していません', quote: line(/合計/), suggestion: '合計を確かめる', suggestion_kind: 'action', reason: '内訳を足した値と違います。', confidence: 0.9 },
      { page: 1, severity: 'medium', category: 'typo', issue_summary: '脱字があります', quote: sentence.slice(sentence.indexOf('申込は')), suggestion: '申込は2026年12月31日（木）までに確認しました(必須)', suggestion_kind: 'replacement', reason: '「確認しました」の脱字です。', confidence: 0.9 },
    ] });
  };
  const { engine } = open(fakeServer({ replies }));
  await engine.loadTargetText(source, 'a.txt'); await engine.startReview('standard'); await done(engine);
  assert.equal(engine.getStatus().last_error, '');
  const findings = engine.getFindings(), dump = JSON.stringify(findings.map(item => [item.source, item.category, item.quote, item.suggestion, item.reason]), null, 1);
  assert.deepEqual(findings.filter(item => item.category === 'date_weekday_mismatch').map(item => [item.source, item.suggestion]), [['local', '2026年12月25日（金）']], dump);
  assert.equal(findings.filter(item => item.category === 'sum_mismatch').length, 1, dump);
  const ai = findings.filter(item => item.source === 'ai');
  assert.equal(ai.length, 1, dump); assert.equal(ai[0].issue_summary, '脱字があります');
  assert.equal(ai[0].suggestion, ''); assert.equal(ai[0].suggestion_kind, ''); assert.match(ai[0].reason, /脱字です。（自動の修正案は/);
  assert.doesNotMatch(JSON.stringify(findings), /作り直/);
  engine.destroy();
}
{
  // 関門が返す実際の定型文を消せること（文言が変わったらここで気付く）。ふつうの修正案はそのまま。
  const gated = normalizeSuggestionIntegrityFinding({ quote: 'CX 30 are sold.', suggestion: 'CX 30.00 is sold.', category: 'grammar', reason: '主語と動詞' });
  assert.notEqual(gated.suggestion, 'CX 30.00 is sold.'); assert.equal(withoutInternalSuggestion(gated).suggestion, '');
  const normal = { suggestion: '計画案を作り直す', reason: '' }; assert.equal(withoutInternalSuggestion(normal), normal);

  const local = { source: 'local', page: 1, block_id: 'u1-t1', cell_address: '', category: 'sum_mismatch', issue_summary: '「合計」（4月）が内訳の合計と合いません', quote: '合計 | 1,250 | 700', stated_value: '1,250' };
  const ai = { source: 'ai', page: 1, block_id: 'u1-t1', cell_address: '', category: 'logic', issue_summary: '合計が内訳と合いません', quote: '合計 1,250 700', suggestion: '', reason: '1,200 のはずが 1,250 です。' };
  assert.equal(isSameClaim(local, ai), true);
  const paired = { ...local, reference_quote: 'Total | 1,200 | 700' };
  const numeric = { ...ai, category: 'number_mismatch', issue_summary: '数値が原文と違います' };
  assert.equal(isSameClaim(paired, numeric), true);
  assert.equal(isSameClaim(paired, { ...numeric, reason: '700 が違います' }), false);
  assert.equal(isSameClaim(paired, { ...numeric, block_id: 'u1-t2' }), false);
  assert.equal(isSameClaim({ ...paired, cell_address: 'B4' }, { ...numeric, cell_address: 'C4' }), false);
  for (const [why, change] of Object.entries({ 別のページ: { page: 2 }, 別の列: { reason: '内訳は 750 ですが 700 です。' }, 別の主旨: { issue_summary: '用語が不統一です', reason: '「合致」とします。' }, 別の値: { quote: '合計 700', reason: '' }, 訳し漏れ: { category: 'omission' } })) assert.equal(isSameClaim(local, { ...ai, ...change }), false, why);
  const day = { source: 'local', page: 1, category: 'date_weekday_mismatch', issue_summary: '2026年12月25日 は金曜日です', quote: '2026年12月25日（木）' };
  assert.equal(isSameClaim(day, { ...ai, issue_summary: '曜日の誤り', quote: '12月25日（木）に開催', reason: '' }), true);
  assert.equal(isSameClaim(day, { ...ai, issue_summary: '曜日の誤り', quote: '12月18日（木）に開催', reason: '' }), false);
  assert.equal(isSameClaim(day, { ...ai, issue_summary: '他のページの開催日と違います', quote: '2026年12月25日（木）', reason: '3ページでは26日です。' }), false);
}
console.log('Test-EngineController: ok');
