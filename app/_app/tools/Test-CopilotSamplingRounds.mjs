// Test-CopilotSamplingRounds.mjs — 校正の独立サンプル実験配線を確認する。
//
// 製品既定は独立2サンプル（baseline と reverse、#164）。benchmark の startProofread({ samples,
// strategies }) は同じ product path で1〜3サンプルを比較できる。これはモデル出力の
// 一致を保証する仕組みではない。各サンプルの回答を既存 importResponse /
// dedupeFindings へ通し、厳格な品質ゲートを保った deterministic union を測る。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = path => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const driver = read("tools/Run-Benchmark.ps1");
const server = read("src/Server.ps1");
const reviewJob = read("src/ReviewJob.ps1");
const numericContext = read("js/numeric-source-context.mjs");

let failures = 0;
const t = (name, condition, detail = "") => {
  if (condition) console.log(`  ok   ${name}`);
  else { failures++; console.error(`  FAIL ${name}${detail ? `: ${detail}` : ""}`); }
};

t("Serverは各ordinary packetの expected packet_id を保存する",
  /\$packetId = \[string\]\$p\.packet_id/.test(server)
  && /packet_id\s+=\s+\$packetId/.test(server));
const experiments = ["proofread10x2same", "proofread10x2reverse", "proofread10x3strategies"];
t("benchmark に3つの独立サンプル構成を定義",
  experiments.every(name => new RegExp(`name = '${name}'`).test(driver)));
t("benchmark は options を startProofread にJSONで渡す",
  /ConvertTo-Json @\(\$cfg\.strategies\) -Compress/.test(driver)
  && /startProofread\(" \+ \$proofreadOpts \+ "\)/.test(driver));
t("benchmark の標準校正は samples=1 を明示して基準値を測る",
  /name = 'proofread10'[^\n]*samples = 1[^\n]*strategies = @\('baseline'\)/.test(driver)
  && /cfg\.ContainsKey\('samples'\)/.test(driver)
  && /startProofread\(" \+ \$proofreadOpts \+ "\)/.test(driver));

if (failures) { console.error(`\nTest-CopilotSamplingRounds: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-CopilotSamplingRounds: PASS");
