// Regression coverage for issue #155: user input and automatic detection must
// not silently change what gets proofread.
//
//   node tools/Test-Issue155Regression.mjs
import { detectDocumentLanguage } from "../js/review-settings.mjs";
import { detectNumberOfAgreementCandidate } from "../js/structural-checks.mjs";

const failures = [];
const check = (name, condition, detail = "") => {
  if (condition) console.log(`  ok   ${name}`);
  else { console.error(`  FAIL ${name} ${detail}`); failures.push(name); }
};

// --- 2. English PDFs with a bullet or a long-vowel mark ---
{
  const en = "Consolidated results for the fiscal year. Net sales increased by 5.2% year on year to 1,285.7 billion yen. ".repeat(12);
  check("行頭の「・」が1個ある英文は英語", detectDocumentLanguage(`・${en}`) === "英語");
  check("「ー」を含む英文は英語", detectDocumentLanguage("Net sales 2025ー2026 were higher than expected in all segments of the Group.") === "英語");
  check("カタカナの社名が少しだけある英文は英語", detectDocumentLanguage(`${en}トヨタ自動車`) === "英語");
  check("日本語の本文は従来どおり日本語", detectDocumentLanguage("売上高は前年同期比5.2%増の1兆2,857億円となりました。") === "日本語");
  check("略語の多い日本語の表も日本語", detectDocumentLanguage("売上高 営業利益 経常利益 IFRS EBITDA ROE ROIC の推移について") === "日本語");
}

// --- 3. compound subjects with "the number of" ---
{
  for (const sentence of [
    "Net sales and the number of units sold were both higher than in the previous fiscal year.",
    "The number of shares issued and the number of treasury shares were as follows.",
    "The number of employees and the average number of temporary employees are shown in parentheses.",
  ]) check(`複合主語に単数形を提案しない: ${sentence}`, !detectNumberOfAgreementCandidate(sentence, 1));
  for (const sentence of [
    "The results are final and the number of items are ten.",
    "The number of employees were 1,200 at year end.",
  ]) check(`単独の主語は従来どおり指摘する: ${sentence}`, !!detectNumberOfAgreementCandidate(sentence, 1));
}

if (failures.length) {
  console.error(`\nTest-Issue155Regression: FAIL (${failures.length})`);
  process.exit(1);
}
console.log("\nTest-Issue155Regression: PASS");
