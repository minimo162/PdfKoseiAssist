import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const fixes = readFileSync(join(ROOT, 'src', 'RuntimeReviewFixes.ps1'), 'utf8');
const paths = readFileSync(join(ROOT, 'src', 'Paths.ps1'), 'utf8');
const cancelUx = readFileSync(join(ROOT, 'js', 'cancel-review-ux.js'), 'utf8');

const results = [];
const ok = name => results.push({ ok: true, name });
const fail = (name, detail) => results.push({ ok: false, name, detail });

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
