// 以前は配信時の差し替え（RuntimeReviewFixes.ps1）で直していた中止・再接続の挙動が、本体に入っていることを確かめる。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = name => readFileSync(join(root, 'src', name), 'utf8').replace(/\r\n/g, '\n');
const [job, server, client, paths] = ['ReviewJob.ps1', 'Server.ps1', 'CopilotClient.ps1', 'Paths.ps1'].map(read);
const fn = (source, name) => {
  const start = source.indexOf(`\nfunction ${name} {`);
  assert(start >= 0, `${name} がありません`);
  assert.equal(source.indexOf(`\nfunction ${name} {`, start + 1), -1, `${name} が2つ定義されています`);
  return source.slice(start, source.indexOf('\n}\n', start) + 3);
};
let failures = 0;
const check = (name, run) => { try { run(); console.log('  ok   ' + name); } catch (error) { failures++; console.error('  FAIL ' + name + '\n       ' + error.message); } };

check('実行時の差し替えを読み込まない', () => {
  for (const source of [job, server, client, paths]) assert.doesNotMatch(source, /RuntimeReviewFixes|RuntimeHtmlPolicy|cancel-review-ux/);
});
check('中止は結果を残さない要求として記録する', () => {
  const stop = fn(job, 'Stop-KoseiJob');
  assert.match(stop, /'cancel_requested' -Value \$true/);
  assert.match(stop, /'cancel_discard_requested' -Value \$true/);
  assert.match(stop, /Write-KoseiJobJournal/);
});
check('中止が確定した結果は、checkpoint の後にだけ破棄する', () => {
  const discard = fn(job, 'Complete-KoseiCancelledResultDiscard');
  assert(discard.indexOf('Test-KoseiRecoveryCheckpointReady') < discard.indexOf('Remove-KoseiRetainedJobArtifacts'));
  assert.match(discard, /if \(\$otherActive\.Count\) \{ return \$false \}/);
  assert.match(discard, /'result_retained' -Value \$false/);
  assert.match(discard, /'raw_answer' -Value ''/);
  assert.match(discard, /'shutdown_discard_approved' -Value \$true/);
});
check('中止した結果を再接続の候補に出さない', () => {
  const find = fn(job, 'Get-KoseiRecoverableJobState');
  assert(find.indexOf('Complete-KoseiCancelledResultDiscard') < find.indexOf('Select-KoseiRecoverableJobState'));
});
check('終了時は中止の確定を最大30秒待ち、同じ chain だけを破棄する', () => {
  const ack = fn(server, 'Acknowledge-KoseiCancelledShutdownCheckpoint');
  assert.match(ack, /\$TimeoutSeconds = 30/);
  assert.match(ack, /Start-Sleep -Milliseconds 100/);
  assert.match(ack, /\$ChainId\.ToLowerInvariant\(\) -ne \$stateChain\) \{ return \$false \}/);
});

console.log(`\nTest-RuntimeReviewFixes: ${failures ? `FAIL (${failures})` : 'PASS'}`);
process.exit(failures ? 1 : 0);
