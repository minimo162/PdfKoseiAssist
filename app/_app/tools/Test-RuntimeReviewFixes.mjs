import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const fixes = readFileSync(join(ROOT, 'src', 'RuntimeReviewFixes.ps1'), 'utf8');
const client = readFileSync(join(ROOT, 'src', 'CopilotClient.ps1'), 'utf8');
const paths = readFileSync(join(ROOT, 'src', 'Paths.ps1'), 'utf8');
const cancelUx = readFileSync(join(ROOT, 'js', 'cancel-review-ux.js'), 'utf8');

const results = [];
const ok = name => results.push({ ok: true, name });
const fail = (name, detail) => results.push({ ok: false, name, detail });

// 回答取得は CopilotClient.ps1 の Get-KoseiLatestResponseText に一本化した（RuntimeReviewFixes 側は委譲のみ）。
// 製品の埋め込みJSと共通部品（kosei-dom）・セレクタ定義をそのまま取り出して走らせる。
const readerMatch = client.match(
  /function Get-KoseiLatestResponseText \{[\s\S]*?\$js = @'\r?\n([\s\S]*?)\r?\n'@/
);
const preludeMatch = client.match(/\$script:KoseiPageJsPrelude = @'\r?\n([\s\S]*?)\r?\n'@/);
const psArray = name => {
  const m = client.match(new RegExp('\\$script:' + name + ' = @\\(([\\s\\S]*?)\\n\\)'));
  if (!m) return null;
  return [...m[1].matchAll(/^\s*'((?:[^']|'')*)',?\s*$/gm)].map(x => x[1].replace(/''/g, "'"));
};
const selectors = psArray('KoseiAssistantMessageSelectors');
const bodySelectors = psArray('KoseiAssistantBodySelectors');
const userScopeMatch = client.match(/\$script:KoseiUserMessageScope = '((?:[^']|'')*)'/);
const userScope = userScopeMatch ? userScopeMatch[1].replace(/''/g, "'") : null;
if (!readerMatch || !preludeMatch || !selectors || !bodySelectors || !userScope) {
  console.error('Get-KoseiLatestResponseText の埋め込みJS／共通部品／セレクタ定義が見つかりません');
  process.exit(1);
}
const prelude = preludeMatch[1];
const readerJs = readerMatch[1]
  .replace('/*__KOSEI_DOM__*/', prelude)
  .replace('__ASSISTANT_SELECTORS__', JSON.stringify(selectors))
  .replace('__ASSISTANT_BODY_SELECTORS__', JSON.stringify(bodySelectors))
  .replace('__USER_MESSAGE_SCOPE__', JSON.stringify(userScope));

function fakeNode({ innerText = '', textContent = '', selectorIndex = 0, id = '', bodies = null, bodySelector = '' }) {
  const contained = new Set();
  return {
    innerText,
    textContent,
    contain(node) {
      contained.add(node);
    },
    contains(node) {
      return contained.has(node);
    },
    matches(selector) {
      if (bodySelector && selector === bodySelector) return true;
      return selector === selectors[selectorIndex];
    },
    ...(bodies ? { querySelectorAll() { return bodies; } } : {}),
    getAttribute(name) {
      if (name === 'data-message-id' || name === 'id') return id;
      if (name === 'data-testid' && selectorIndex === 0) return 'markdown-reply';
      return '';
    }
  };
}

function runReader(nodes) {
  let combinedQuery = '';
  const document = {
    querySelectorAll(query) {
      if (query === '*') return [];
      combinedQuery = query;
      return nodes;
    }
  };
  const value = vm.runInNewContext(readerJs, { document, JSON });
  return { result: JSON.parse(value), combinedQuery };
}

const validAnswer =
  '{"packet_id":"SEC_001_STRUCTURE_R2","checked_pages":[84,85],"findings":[],"read_error":"","no_findings_reason":"確認済み"} KOSEI_END';

try {
  const oldAnswer = fakeNode({
    innerText: '{"packet_id":"OLD_PACKET","findings":[]} KOSEI_END',
    textContent: '{"packet_id":"OLD_PACKET","findings":[]} KOSEI_END',
    selectorIndex: 0,
    id: 'old'
  });
  const latestAnswer = fakeNode({
    innerText: validAnswer,
    textContent: validAnswer,
    selectorIndex: 1,
    id: 'latest'
  });
  const nestedFragment = fakeNode({
    innerText: '確認済み',
    textContent: '確認済み',
    selectorIndex: 2,
    id: 'nested-fragment'
  });
  latestAnswer.contain(nestedFragment);
  const trailingEmpty = fakeNode({ selectorIndex: 0, id: 'empty' });
  const { result, combinedQuery } = runReader([oldAnswer, latestAnswer, nestedFragment, trailingEmpty]);

  assert.equal(result.text, validAnswer);
  assert.equal(result.selectorIndex, 2);
  assert.equal(result.skippedEmpty, 1);
  assert.equal(result.candidateCount, 3);
  assert.equal(result.rawCandidateCount, 4);
  assert.equal(result.assistantDomKey, 'latest');
  assert.match(combinedQuery, /markdown-reply/);
  assert.match(combinedQuery, /data-content="ai-message"/);
  ok('異なる回答セレクターに旧回答が残ってもDOM上の最新回答を採用する');
} catch (error) {
  fail('異なる回答セレクターに旧回答が残ってもDOM上の最新回答を採用する', error.stack);
}

try {
  const minimizedAnswer = fakeNode({
    innerText: '',
    textContent: validAnswer,
    selectorIndex: 1,
    id: 'minimized'
  });
  const { result } = runReader([minimizedAnswer]);
  assert.equal(result.text, validAnswer);
  assert.equal(result.fallback, 'textContent');
  assert.ok(result.text.endsWith('} KOSEI_END'));
  assert.ok(result.text.includes('"findings":[]'));
  ok('非アクティブ／最小化時もtextContentから同一行の完了マーカー付きJSONを読む');
} catch (error) {
  fail('非アクティブ／最小化時もtextContentから同一行の完了マーカー付きJSONを読む', error.stack);
}

try {
  // 既存の5セレクタは先頭・同じ順（selectorIndex のログ互換）。新しい M365 の要素は後ろへフォールバックとして足す。
  assert.deepEqual(selectors.slice(0, 5), [
    '[data-testid="markdown-reply"]',
    '[data-content="ai-message"]',
    '[class*="ai-message" i]',
    '[role="article"][data-author="assistant"], [role="article"][aria-label*="Copilot" i]',
    '[data-message-author-role="assistant"]'
  ]);
  for (const sel of ['.fai-CopilotMessage', '[data-testid="copilot-message-div"]', '[data-testid="copilot-message-reply-div"]', '.fai-CopilotMessage__content']) {
    assert.ok(selectors.includes(sel), sel);
  }
  // [data-testid="chatOutput"] はユーザー発話の要素（実測 2026-12）。回答セレクタに入れない。
  assert.ok(!selectors.includes('[data-testid="chatOutput"]'), 'chatOutput must not be an assistant selector');
  assert.ok(!bodySelectors.includes('[data-testid="chatOutput"]'), 'chatOutput must not be an assistant body selector');
  assert.deepEqual(bodySelectors, ['[data-testid="markdown-reply"]', '.fai-CopilotMessage__content']);
  assert.match(userScope, /chatQuestion/);
  assert.match(userScope, /\.fai-UserMessage/);
  ok('回答セレクタ: 既存の5つを先頭に残し、新しいM365要素をフォールバックに足す');
} catch (error) {
  fail('回答セレクタ: 既存の5つを先頭に残し、新しいM365要素をフォールバックに足す', error.stack);
}

try {
  // 外枠 .fai-CopilotMessage に一致したときは、アクションバーの文字を混ぜず中の本文（最後の中身付き）を読む。
  const body = fakeNode({ innerText: validAnswer, textContent: validAnswer, selectorIndex: 0, id: 'body', bodySelector: '[data-testid="markdown-reply"]' });
  const trailingBody = fakeNode({ innerText: '', textContent: '', selectorIndex: 0, id: 'empty-body', bodySelector: '[data-testid="markdown-reply"]' });
  const outer = fakeNode({ innerText: validAnswer + '\nコピー\n いいね', textContent: validAnswer + 'コピーいいね', selectorIndex: 5, id: 'outer', bodies: [body, trailingBody] });
  outer.contain(body); outer.contain(trailingBody);
  const { result } = runReader([outer, body, trailingBody]);
  assert.equal(result.text, validAnswer);
  assert.equal(result.selectorIndex, 6);
  assert.equal(result.bodySelector, '[data-testid="markdown-reply"]');
  assert.equal(result.skippedEmpty, 1);
  assert.equal(result.assistantDomKey, 'outer');

  // 本文要素がまだ空（生成開始直後）の外枠は、付随表示を回答と誤認せず飛ばす。
  const pendingBody = fakeNode({ selectorIndex: 0, id: 'pending-body', bodySelector: '[data-testid="markdown-reply"]' });
  const pending = fakeNode({ innerText: 'Copilot\nコピー', textContent: 'Copilotコピー', selectorIndex: 5, id: 'pending', bodies: [pendingBody] });
  pending.contain(pendingBody);
  const older = fakeNode({ innerText: 'OLD', textContent: 'OLD', selectorIndex: 0, id: 'older' });
  const r2 = runReader([older, pending, pendingBody]).result;
  assert.equal(r2.text, 'OLD');
  assert.equal(r2.skippedEmpty, 1);
  ok('外枠一致時は本文要素を優先し、空の本文の外枠は飛ばす');
} catch (error) {
  fail('外枠一致時は本文要素を優先し、空の本文の外枠は飛ばす', error.stack);
}

try {
  // 停止ボタンの判定（ページ内 kIsStopLabel）。完全一致では拾えなかった新しい文言を部分一致で拾い、
  // 共有・録音などの「停止」は拾わない。PowerShell 側の Test-KoseiStopButtonLabel と同じ規則。
  const isStop = vm.runInNewContext('(() => { const document = { querySelectorAll() { return []; } };\n' + prelude + '\n return kIsStopLabel; })()', { JSON });
  for (const label of ['Stop', 'Stop generating', 'Stop responding', '停止', '応答を停止', '生成を停止', '応答の生成を停止', '回答の生成を中止']) {
    assert.equal(isStop(label), true, label);
  }
  for (const label of ['', 'Send', '送信', 'Stop sharing', '共有を停止', '録音を停止', 'Stop recording', '音声入力を停止', 'Stopwatch', 'x'.repeat(61) + ' stop']) {
    assert.equal(isStop(label), false, label);
  }
  const psRule = client.match(/function Test-KoseiStopButtonLabel \{[\s\S]*?\n\}/)?.[0] || '';
  assert.ok(psRule.includes('共有|shar(?:e|ing)|録音|録画|record'), 'PowerShell 側も同じ除外規則');
  assert.match(psRule, /\\bstop\\b\|停止\|中止/);
  ok('停止ボタンは部分一致（Stop generating / 応答の生成を停止）で拾い、共有・録音の停止は除く');
} catch (error) {
  fail('停止ボタンは部分一致（Stop generating / 応答の生成を停止）で拾い、共有・録音の停止は除く', error.stack);
}

try {
  // 実行時 Alias の受け口は残すが、実装は CopilotClient 側1か所に委譲する。
  const runtimeFn = fixes.match(/function Get-KoseiLatestResponseTextRuntime \{[\s\S]*?\n\}/)?.[0] || '';
  assert.match(runtimeFn, /Get-Command -Name Get-KoseiLatestResponseText -CommandType Function/);
  assert.doesNotMatch(runtimeFn, /querySelectorAll/);
  ok('回答取得の実装は1か所（RuntimeReviewFixes は基準関数へ委譲するだけ）');
} catch (error) {
  fail('回答取得の実装は1か所（RuntimeReviewFixes は基準関数へ委譲するだけ）', error.stack);
}

try {
  assert.match(paths, /RuntimeHtmlPolicy\.ps1/);
  assert.match(paths, /RuntimeReviewFixes\.ps1/);
  assert.match(fixes, /Set-Alias -Name Get-KoseiLatestResponseText/);
  assert.match(fixes, /Set-Alias -Name Stop-KoseiJob/);
  assert.match(fixes, /Set-Alias -Name Get-KoseiJobState/);
  assert.match(fixes, /Set-Alias -Name Get-KoseiRecoverableJobState/);
  assert.match(fixes, /Set-Alias -Name Acknowledge-KoseiCancelledShutdownCheckpoint/);
  assert.match(fixes, /Get-KoseiJobStateRuntime[\s\S]*Complete-KoseiCancelledResultDiscardRuntime/);
  assert.match(fixes, /Get-KoseiRecoverableJobStateRuntime[\s\S]*Complete-KoseiCancelledResultDiscardRuntime/);
  assert.match(fixes, /AddSeconds\(30\)[\s\S]*Start-Sleep -Milliseconds 100/);
  assert.match(fixes, /shutdown_discard_approved/);
  assert.match(fixes, /result_retained' -Value \$false/);
  assert.match(fixes, /raw_answer' -Value ''/);
  assert.match(fixes, /中止済みジョブの再接続用結果を破棄しました/);
  ok('全runspaceへ回答取得修正と中止結果破棄契約を読み込む');
} catch (error) {
  fail('全runspaceへ回答取得修正と中止結果破棄契約を読み込む', error.stack);
}

try {
  assert.match(fixes, /cancel-review-ux\.js\?v=78/);
  assert.match(cancelUx, /校正を中止/);
  assert.match(cancelUx, /中止しています…/);
  assert.match(cancelUx, /api\\\/review\\\/cancel/);
  assert.match(cancelUx, /未取り込みの校正結果を破棄/);
  assert.match(cancelUx, /MutationObserver/);
  ok('中止操作を明示し、動的再描画後も案内を維持する');
} catch (error) {
  fail('中止操作を明示し、動的再描画後も案内を維持する', error.stack);
}

for (const result of results) {
  console.log(`  ${result.ok ? 'ok  ' : 'FAIL'} ${result.name}${result.ok ? '' : `\n       ${result.detail}`}`);
}
const failures = results.filter(result => !result.ok).length;
console.log(`\nTest-RuntimeReviewFixes: ${failures ? `FAIL (${failures})` : 'PASS'}`);
process.exit(failures ? 1 : 0);
