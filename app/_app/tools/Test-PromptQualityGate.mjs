// Copilot側で誤候補を最終回答へ入れず、代わりの有効候補を再探索する指示を固定する。
// 後段フィルターだけを強くすると、候補枠を誤指摘が消費して画面だけが空になるため、
// 初回プロンプトと全追撃プロンプトの両方に同じ立証責任が必要。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = file => readFileSync(join(here, "..", file), "utf8");
const reviewJob = read("src/ReviewJob.ps1");
let failures = 0;
const test = (name, condition) => {
  if (condition) console.log("  ok   " + name);
  else { failures++; console.error("  FAIL " + name); }
};
test("ReviewJobの全追撃プロンプトも同じ誤候補ガードと高確信再走査を含む",
  /英語校正の正確性ゲート:[\s\S]*「こちらの方が自然」[\s\S]*KPI名・表ラベル・定義語・安定したハウススタイル[\s\S]*same-entity/.test(reviewJob)
  && /style\/idiomだけの候補[\s\S]*まだ確認していないページ・注記・見出し・表・脚注を再走査/.test(reviewJob)
  && /exact spelling corruption[\s\S]*broken parallel verb structure[\s\S]*impossible copula\/subject-complement grammar[\s\S]*repeated defective sentence[\s\S]*defined-term number\/case contradiction[\s\S]*duplicated or semantically wrong neighboring table row labels/.test(reviewJob));
test("数値の符号・単位・欠落ダッシュを正規化してから判定する",
  /括弧の負数.*△100\.7.*▲100\.7/.test(reviewJob)
  && /\(100\)oku.*\(100\) oku.*△100億円/.test(reviewJob)
  && /formatting、terminology、number_mismatch のいずれにも含めない/.test(reviewJob)
  && /million\/billion\/100 millions of yen.*百万円\/億円\/十億円/.test(reviewJob)
  && /ダッシュ（－\/—\/-）を欠落値と誤読せず/.test(reviewJob)
  && /正規化後に値が同じなら報告しない/.test(reviewJob));
test("日英PDFの目次ページ番号を直接比較せず同一PDF内で立証する",
  /TARGET と REFERENCE はページ割りが異なり得ます/.test(reviewJob)
  && /目次や相互参照の末尾ページ番号を両PDF間で直接比較せず/.test(reviewJob)
  && /同じPDF内の目次と実際の見出しページを照合して立証/.test(reviewJob));
test("観点追撃とgap追撃も共通ゲートを使う",
  (reviewJob.match(/\$qualityGate = Get-KoseiCandidateValidationRules -HasRef \$HasRef/g) || []).length === 2
  && (reviewJob.match(/^\$qualityGate$/gm) || []).length === 2);
test("追撃も不合格候補を数えず代替候補を探す",
  /候補数ではなく、次の検証に合格した件数だけを成果/.test(reviewJob)
  && /その候補を件数に数えないでください。その後、まだ見ていないページ・注記・見出し・表・脚注から別の候補を探してください/.test(reviewJob));
test("追撃もREF有無で翻訳根拠をfail-closedにする",
  /翻訳整合・誤訳は、REFを実際に開き、reference_file、reference_pages、reference_quoteをすべて埋め/.test(reviewJob)
  && /REFはありません。翻訳整合・誤訳・訳抜けを推測せず/.test(reviewJob));
if (failures) {
  console.error(`\nTest-PromptQualityGate: FAIL (${failures})`);
  process.exit(1);
}
console.log("\nTest-PromptQualityGate: PASS");
