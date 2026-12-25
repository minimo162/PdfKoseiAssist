// Regression coverage for issue #154: packet import and range validation must
// not fail on page numbers and response shapes that the run itself tolerates.
//
//   node tools/Test-Issue154Regression.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
const reviewJob = readFileSync(join(here, "..", "src", "ReviewJob.ps1"), "utf8");
const copilotClient = readFileSync(join(here, "..", "src", "CopilotClient.ps1"), "utf8");
const failures = [];
const check = (name, condition, detail = "") => {
  if (condition) console.log(`  ok   ${name}`);
  else { console.error(`  FAIL ${name} ${detail}`); failures.push(name); }
};

// --- 2. a split-and-merged packet with no findings still has a no-findings reason ---
{
  const merge = reviewJob.slice(reviewJob.indexOf("$mergedSummaries"), reviewJob.indexOf("$mergedSummaries") + 4000);
  check("分割マージ結果に no_findings_reason を入れる", /\$merged=\[ordered\]@\{[^\n]*no_findings_reason=/.test(merge));
  check("分割マージで null の指摘・ページ要約を除く", /\$null -ne \$_/.test(merge));
}

// --- 3. schema check tolerates the page-summary shapes Copilot actually returns ---
{
  check("ページ要約のページ番号を共通関数で読む", /function Get-KoseiSummaryPageValues/.test(copilotClient)
    && (copilotClient.match(/Get-KoseiSummaryPageValues /g) || []).length >= 2);
}

if (failures.length) {
  console.error(`\nTest-Issue154Regression: FAIL (${failures.length})`);
  process.exit(1);
}
console.log("\nTest-Issue154Regression: PASS");
