// Regression coverage for issue #151: import filters must not move genuine
// findings to the excluded side.
//
//   node tools/Test-Issue151Regression.mjs
import { isNoOpSuggestionFinding } from "../js/finding-quality.mjs";
import { scopeOrCategoryRequiresReferenceEvidence } from "../js/auto-import-evidence.mjs";
const failures = [];
const check = (name, condition) => {
  if (condition) console.log(`  ok   ${name}`);
  else { console.error(`  FAIL ${name}`); failures.push(name); }
};

// --- 1. no-op: review instructions quote text that is already in the quote ---
check("「値」のどちらが正しいか確認する指示はno-opにしない", !isNoOpSuggestionFinding({
  quote: "Total current assets 3,860",
  suggestion: "「3,860」と内訳合計のどちらが正しいか確認してください。",
}));
check("伏字のまま判定される確認指示もno-opにしない", !isNoOpSuggestionFinding({
  quote: "Total current assets ⟦#ABC⟧",
  suggestion: "「⟦#ABC⟧」と内訳合計（⟦#DEF⟧）のどちらが正しいか確認してください。",
}));
check("見直し指示はno-opにしない", !isNoOpSuggestionFinding({
  quote: "Net sales increased 5.2%",
  suggestion: "「increased」の訳を原文に合わせて見直してください。",
}));
check("原文にあるAを別のBへ統一する指示はno-opにしない", !isNoOpSuggestionFinding({
  quote: "Revenue rose, while Net sales in Q2 fell",
  suggestion: "「Revenue」を「Net sales」に統一してください。",
}));
check("入れ替え指示はno-opにしない", !isNoOpSuggestionFinding({
  quote: "Q1 results were weaker than Q2 results",
  suggestion: "「Q1」を「Q2」に、「Q2」を「Q1」に修正してください。",
}));
check("四半期表記だけが違う統一指示は従来どおりno-op", isNoOpSuggestionFinding({
  quote: "第1四半期の売上",
  suggestion: "「第1四半期」を「Q1」に統一してください",
}));
check("既にある語へ直す指示は従来どおりno-op", isNoOpSuggestionFinding({
  quote: "Net sales for Q1 were",
  suggestion: "「Q1」に修正してください。",
}));

const typo = { category: "typo", issueScope: "english_proofreading", quote: "will recieve the dividend", suggestion: "will receive the dividend" };
check("モデルが consistency と申告した文書内整合はREF証拠を要求しない",
  !scopeOrCategoryRequiresReferenceEvidence({ issueScope: "translation_consistency", modelIssueScope: "consistency", category: "number_mismatch" }));
check("consistency 申告でも誤訳・翻訳整合カテゴリはREF証拠を要求する",
  scopeOrCategoryRequiresReferenceEvidence({ issueScope: "translation_consistency", modelIssueScope: "consistency", category: "mistranslation" })
  && scopeOrCategoryRequiresReferenceEvidence({ issueScope: "translation_consistency", modelIssueScope: "consistency", category: "translation_consistency" }));
check("モデルが translation_consistency と申告した指摘は従来どおりREF証拠を要求する",
  scopeOrCategoryRequiresReferenceEvidence({ issueScope: "translation_consistency", modelIssueScope: "translation_consistency", category: "number_mismatch" }));

if (failures.length) {
  console.error(`\nTest-Issue151Regression: FAIL (${failures.length})`);
  process.exit(1);
}
console.log("\nTest-Issue151Regression: PASS");
