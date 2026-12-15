import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const run = code => execFileSync('powershell.exe', ['-NoProfile','-Command', "$ErrorActionPreference='Stop';"+code],{cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8'}).trim();
const output=run([
  '. ./copilot-bridge/BridgeCdp.ps1',
  '$session=@{};$context=@{};$script:polls=0',
  "function Assert-BridgeActive { if ($script:polls -eq 2) { throw 'cancelled' } }",
  "function Invoke-BridgePage { $script:polls++; [pscustomobject]@{state='waiting';names=@()} }",
  'try { Select-BridgeModel Second } catch { $_.Exception.Message }; $script:polls'
].join(';'));
assert.deepEqual(output.split(/\r?\n/),['cancelled','2']);
console.log('PASS cancellation while waiting for model');
