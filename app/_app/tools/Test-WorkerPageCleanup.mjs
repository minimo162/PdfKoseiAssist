import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const job = readFileSync(join(app, "src", "ReviewJob.ps1"), "utf8");
const measure = readFileSync(join(app, "tools", "Measure-Concurrency.ps1"), "utf8");

let bad = 0;
const t = (name, cond, detail) => {
  if (cond) console.log("  ok   " + name);
  else { bad++; console.error("  FAIL " + name); if (detail) console.error("       " + detail); }
};

// --- 3. 作る側を呼ぶ場所は、必ず閉じる側も呼ぶ ----------------------------
for (const [name, text] of [["ReviewJob.ps1", job], ["Measure-Concurrency.ps1", measure]]) {
  if (!/New-KoseiCopilotWorkerPages/.test(text)) continue;
  t(`${name} は作ったら閉じている`, /Close-KoseiCopilotWorkerPages/.test(text),
    "New-KoseiCopilotWorkerPages を呼ぶファイルは Close-KoseiCopilotWorkerPages も呼ぶこと");
}

// ジョブは中止・失敗・正常終了のどれでも後始末を通る必要がある。
// 並列ブロックの外（mode を決める前）と、致命エラーの catch の2箇所。
t("ReviewJob は後始末を2箇所（正常系と致命エラーの catch）で呼ぶ",
  (job.match(/Close-KoseiCopilotWorkerPages/g) || []).length >= 2);
t("ReviewJob は後始末のあと $workerPages を空にする（二重に閉じない）",
  /Close-KoseiCopilotWorkerPages[\s\S]{0,300}\$workerPages = \$null/.test(job));

if (bad) { console.error(`\nTest-WorkerPageCleanup: FAIL (${bad})`); process.exit(1); }
console.log("\nTest-WorkerPageCleanup: PASS");
