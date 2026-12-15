import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const run = code => execFileSync('powershell.exe', ['-NoProfile','-Command', "$ErrorActionPreference='Stop';"+code],{cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8'}).trim();
const output=run([
  '. ./src/Settings.ps1','. ./src/CopilotClient.ps1',
  '$settings=Get-KoseiDefaultSettings',
  "foreach ($model in '','Second','Limited, Second') { $settings.copilot_model=$model; New-KoseiBridgeRequest $settings test @() KOSEI_END session | ConvertTo-Json -Depth 8 -Compress }"
].join(';'));
const [auto, single, multiple]=output.split(/\r?\n/).map(line=>JSON.parse(line));
assert.equal(auto.modelCandidates, undefined);
assert.deepEqual(single.modelCandidates,['Second']);
assert.deepEqual(multiple.modelCandidates,['Limited','Second']);
assert.equal(multiple.fallbackOnLimit,true);
console.log('PASS model options');
