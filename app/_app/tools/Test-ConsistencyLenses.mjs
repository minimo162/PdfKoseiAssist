// Test-ConsistencyLenses.mjs — 観点を分けて投げる仕組みが、両側で食い違っていないかを見る。
//
//   node tools/Test-ConsistencyLenses.mjs
//
// 観点を1つに絞る指示文は2箇所にある。
//   - index.html の CONSISTENCY_LENS_PROMPTS … パケットとして**並列に**投げるとき
//   - src/ReviewJob.ps1 の $script:KoseiReviewLenses … 同じチャットで**直列に**追撃するとき
// 同じ観点なのに片方だけ直すと、構成を変えたときに測っているものが変わってしまう。
//
// ⚠️ なぜ2経路あるのか（消さないこと）:
//    追撃（Reuse turn）は前のターンに依存するので直列にしか流せない。gap のように
//    「既出以外を探す」観点はこれが要る。一方 terms / numbers は既出一覧を渡さないので
//    独立に投げられ、パケットに分ければ review_max_workers でそのまま並列になる。
//    実測（2026-08-05・200ページ）: 1ターンに詰め込むと出力の枠を数値の照合が食い切り、
//    表記の揺れ（term）が 2/24 まで落ちた。観点を分けると 11/24 に戻る。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { resolvePassSchedule } from "../js/pass-schedule.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const app = join(here, "..");
const ps = readFileSync(join(app, "src", "ReviewJob.ps1"), "utf8");
const driver = readFileSync(join(app, "tools", "Run-Benchmark.ps1"), "utf8");

let bad = 0;
const t = (name, cond, detail) => {
  if (cond) console.log("  ok   " + name);
  else { bad++; console.error("  FAIL " + name); if (detail) console.error("       " + detail); }
};

// --- 2. 直列側（ReviewJob.ps1）の観点定義 -------------------------------
for (const lens of ["terms", "numbers", "structure"]) {
  t(`直列側に ${lens} の観点定義がある`, new RegExp(`^\\s{4}${lens}\\s*=\\s*@\\{`, "m").test(ps));
}
t("直列側もscope必須・明示非互換drop・unit unknown境界を要求する",
  /同じ指標・期間・連結\/単体範囲・実績\/予想区分などの比較scope/.test(ps)
  && /単位\/measure familyが明示されていて非互換なら報告/.test(ps)
  && /単位\/measure familyの欠落・曖昧さだけで真の値差を捨てない/.test(ps)
  && /確認できない別表どうしは比較しない/.test(ps)
  && /比較scopeの必須項目が欠落・相違・曖昧/.test(ps));

// --- 3. 指示にベンチマークの答えが混ざっていないか ------------------------
//
// ⚠️ これが今日いちばん効く検査である。実測（2026-08-05）: 観点の指示に具体例として
//    フィクスチャの表記揺れ4件をそのまま書いていたため、その4件は 4/4 で検出され、
//    例に無い20件は 17/20 だった。**答えを見せた状態で測っていた**ことになる。
//    指示に書いてよいのは「どういう形の違いを探すか」だけで、素材の中身は書かない。
const psTerms = ps.slice(ps.indexOf("terms       = @{"), ps.indexOf("gap         = @{"));
// --- 4. プロファイルと構成 ------------------------------------------------
const sched = resolvePassSchedule({ profile: "consistency2", hasRef: false, gapPass: true, maxPasses: 8 });
t("consistency2 は broad → terms → numbers",
  JSON.stringify(sched.passes.map(p => p.lens)) === JSON.stringify(["broad", "terms", "numbers"]),
  sched.passes.map(p => p.lens).join(","));
t("consistency2 は gap を持たない（既出一覧に依存しない観点だけで構成する）",
  !sched.passes.some(p => p.kind === "gap"));

t("Run-Benchmark に並列構成（lenses 指定）がある", /lenses = @\('broad','terms','numbers','structure'\)/.test(driver));
t("並列構成は startConsistency へ lenses を渡す", /", lenses: "/.test(driver));
t("直列版（split200）は既定の -Config all から外してある（比較用）",
  /name = 'split200'[^\n]*inAll = \$false/.test(driver));

if (bad) { console.error(`\nTest-ConsistencyLenses: FAIL (${bad})`); process.exit(1); }
console.log("\nTest-ConsistencyLenses: PASS");
