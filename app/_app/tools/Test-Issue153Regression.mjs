// Regression coverage for issue #153: wrong content must not be displayed
// (suggestion scale, recovery masking, instruction replacement, report reason,
// page correction).
//
//   node tools/Test-Issue153Regression.mjs
import { Masker, unmaskFragment, maskSidecarByRole } from "../js/number-mask.mjs";
import { normalizeSuggestionIntegrityFinding } from "../js/finding-quality.mjs";
const failures = [];
const check = (name, condition, detail = "") => {
  if (condition) console.log(`  ok   ${name}`);
  else { console.error(`  FAIL ${name} ${detail}`); failures.push(name); }
};
const symbols = text => text.match(/⟦#[A-Z]{3}⟧/g) || [];

// --- 1. suggestions are restored with the scale word next to the placeholder ---
{
  const sidecar = "===== PDF P.1 / TARGET_CHECK / 元PDF P.1 / en.pdf =====\n"
    + "(Millions of yen)\nNet sales 386,012\nOperating income 51,201\n"
    + "Net sales were ¥386.0 billion and operating income was ¥52.1 billion.\n"
    + "===== PDF P.1 / REF1_CANDIDATE / 元PDF P.1 / ja.pdf =====\n"
    + "（単位：百万円）\n売上高 386,012\n営業利益 51,201\n売上高は3,860億円、営業利益は512億円となりました。\n";
  const masker = new Masker(2026);
  const lines = maskSidecarByRole(sidecar, masker).split("\n");
  const quote = lines.find(line => line.startsWith("Net sales were"));
  const reference = lines.find(line => line.startsWith("売上高は"));
  const [, wrong] = symbols(quote);
  const [, right] = symbols(reference);
  const restored = unmaskFragment(quote.replace(wrong, right), masker, "en");
  check("修正案の金額を billion の桁で復元する", restored === "Net sales were ¥386.0 billion and operating income was ¥51.2 billion.", restored);
  const ja = unmaskFragment(`営業利益は${right}円です。`, masker, "ja");
  check("日本語の「円」の前は桁の語を含む表記で復元する", ja === "営業利益は512億円です。", ja);
  check("桁の語が無い位置は従来どおり最初の表記", unmaskFragment(`Operating income ${right}`, masker, "en") === "Operating income 51,201");
}
{
  const sidecar = "===== PDF P.1 / TARGET_CHECK / 元PDF P.1 / en.pdf =====\n"
    + "Net sales were ¥1,285.7 billion, up 16.9% year on year.\n"
    + "===== PDF P.5 / TARGET_CHECK / 元PDF P.5 / en.pdf =====\nNet sales amounted to 1,285,760 million yen.\n"
    + "===== PDF P.5 / REF1_CANDIDATE / 元PDF P.5 / ja.pdf =====\n売上高は1,285,706百万円となりました。\n";
  const masker = new Masker(2026);
  const lines = maskSidecarByRole(sidecar, masker).split("\n");
  const quote = lines[3], reference = lines[5];
  const suggestion = quote.replace(symbols(quote)[0], symbols(reference)[0]);
  const restored = unmaskFragment(suggestion, masker, "en");
  check("million の前は百万円単位の正確な値で復元する", restored === "Net sales amounted to 1,285,706 million yen.", restored);
}

// --- 3. Japanese instructions and note/name corrections are not replaced ---
{
  const quote = "The Group had 3,241 employees as of March 31, 2026.";
  for (const [category, suggestion, q] of [
    ["translation_consistency", "従業員数を原文どおり3,214名に揃えてください。", quote],
    ["mistranslation", "従業員数を日本語版の3,214名に合わせてください。", quote],
    ["prose_inconsistency", "3,241名と3,214名のどちらが正しいかご確認ください。", quote],
    ["translation_consistency", "従業員数を3,214名に修正すべきです。", quote],
    ["note_mismatch", "Profit per share (Yen)*2", "Profit per share (Yen)*3"],
    ["name_mismatch", "CX-30", "CX-3"],
  ]) {
    const out = normalizeSuggestionIntegrityFinding({ quote: q, referenceQuote: "", category, suggestion });
    check(`修正案を定型文に置き換えない（${category}: ${suggestion}）`, out.suggestion === suggestion, out.suggestion);
  }
  const english = normalizeSuggestionIntegrityFinding({ quote, referenceQuote: "", category: "grammar",
    suggestion: "The Group had 3,999 employees as of March 31, 2026." });
  check("原文に無い数値へ変える英文の置き換えは従来どおり作り直しを求める", english.suggestion !== "The Group had 3,999 employees as of March 31, 2026.");
}

if (failures.length) {
  console.error(`\nTest-Issue153Regression: FAIL (${failures.length})`);
  process.exit(1);
}
console.log("\nTest-Issue153Regression: PASS");
