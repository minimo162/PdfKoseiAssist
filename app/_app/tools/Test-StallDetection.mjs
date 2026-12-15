import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = f => readFileSync(join(here, "..", f), "utf8");
const client = read("src/CopilotClient.ps1");
const reviewJob = read("src/ReviewJob.ps1");
const settings = read("src/Settings.ps1");
const template = read("config/settings.template.json");

let failures = 0;
const t = (name, cond) => { if (!cond) { failures++; console.error(`  FAIL ${name}`); } else console.log(`  ok   ${name}`); };

t("既定値が Settings.ps1 にある", /response_stall_seconds = 180/.test(settings));
const json = JSON.parse(template.replace(/^﻿/, ""));
t("settings.template.json に response_stall_seconds", json.response_stall_seconds === 180);
t("停滞閾値 < タイムアウト（先に停滞で打ち切れる）", json.response_stall_seconds < json.request_timeout);

t("既定値が Settings.ps1 にある", /response_stable_accept_seconds = 45/.test(settings));
t("settings.template.json に response_stable_accept_seconds", json.response_stable_accept_seconds === 45);
// --- 打ち切り結果が呼び出し側へ届くか -----------------------------------
// 実測: SEC_003 が generation-stalled で打ち切られたのに、画面には「（timeout）」と出て
// answers に1ファイルも残らなかった。原因は CopilotClient が構造化結果を throw に
// 化けさせていたこと。例外になると ReviewJob の $recoverable（新規チャット再試行・
// 分割再試行）が一切効かず、rawJson も salvageText も失われる。
{
  const structured = (client.match(/\$structured = @\(([^)]*)\)/) || [])[1] || "";
  const names = [...structured.matchAll(/'([^']+)'/g)].map(m => m[1]);
  for (const need of ["incomplete-json", "copilot-refusal", "no-json-idle", "generation-stalled", "timeout"]) {
    t(`${need} は throw せず結果として返す`, names.includes(need));
  }
  t("想定外の completedBy は throw する（黙って握りつぶさない）",
    /\$structured -notcontains \[string\]\$wait\.completedBy[\s\S]{0,120}throw/.test(client));
  t("throw の文言は実際の completedBy を出す（timeout 固定にしない）",
    !/throw \("Copilot回答を取得できませんでした（timeout）/.test(client));

  // ReviewJob 側: 失敗時に診断を必ず残す
  t("失敗時に診断ファイルを書く", /\$wait\.ok -and -not \[string\]::IsNullOrWhiteSpace\(\[string\]\$wait\.rawJson\)/.test(reviewJob));
  t("失敗診断は Get-KoseiReviewJsonDiagnostics を通す", /\$failDiag=Get-KoseiReviewJsonDiagnostics/.test(reviewJob));
  t("generation-stalled は ReviewJob 側で回復対象", /\$recoverable=@\([^)]*'generation-stalled'/.test(reviewJob));
}

if (failures) { console.error(`\nTest-StallDetection: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-StallDetection: PASS");
