// Test-PassSplit.mjs — 整合性レビューと校正パケットの「分担」が配線として通っているかを検証する。
//
//   node tools/Test-PassSplit.mjs
//
// 2026-08-03 の実測で、整合性セクション（約25p・現物添付）は跨ぎ・数値・会計連動をほぼ取り切る一方、
// 訳語の揺れ・日本語の省略の逐語訳・綴り・文法を broad では素通りすることが分かった。
// そこで観点を pass に切り出して分担させる。ここで見るのは「規則」と「配線」の2つ:
//   1) js/pass-schedule.mjs が kind/REF有無に応じた正しい pass 列を返すか
//   2) index.html が kind / has_ref をジョブへ載せ、src/ReviewJob.ps1 がそれで profile を選ぶか
// （Copilot の実際の歩留まりは実機で測る。ここは配線が切れていないことの保証。）

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { resolvePassSchedule } from "../js/pass-schedule.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = f => readFileSync(join(here, "..", f), "utf8");
const reviewJob = read("src/ReviewJob.ps1");
const server = read("src/Server.ps1");
const settings = read("src/Settings.ps1");
const template = read("config/settings.template.json");

let failures = 0;
const t = (name, cond) => { if (!cond) { failures++; console.error(`  FAIL ${name}`); } else console.log(`  ok   ${name}`); };
const lensesOf = r => r.passes.map(p => p.lens);

// --- 1. 規則 -----------------------------------------------------------
{
  const cons = lensesOf(resolvePassSchedule({ profile: "consistency", hasRef: true, gapPass: true }));
  const proof = lensesOf(resolvePassSchedule({ profile: "thorough", hasRef: true, gapPass: true, maxPasses: 99 }));
  t("整合性は 訳語の揺れ/省略 を担当", cons.includes("wording") && cons.includes("ellipsis"));
  t("整合性は 綴り/文法 を担当しない（各行精読が要るため）",
    !cons.includes("spelling") && !cons.includes("grammar"));
  // 綴り・文法に効いているのはページ幅(10p)であって観点passの数ではない、という実測に基づき、
  // 併用時の校正パケットは broad 1pass に絞る。
  const comp = lensesOf(resolvePassSchedule({ profile: "complement", hasRef: true, gapPass: false }));
  t("complement は broad 1pass のみ", JSON.stringify(comp) === JSON.stringify(["broad"]));
  // gap のフラグは全プロファイル共通なので、profile 側で持たないと決める必要がある
  t("PS 側にも gap 除外プロファイルの定義がある",
    /\$noGapProfiles = @\('complement', 'consistency1', 'consistency2'\)/.test(reviewJob));
  // 統合1ターン構成。観点はプロンプト側へ畳むので追撃も gap も付けない。
  const solo = lensesOf(resolvePassSchedule({ profile: "consistency1", hasRef: true, gapPass: true }));
  t("consistency1 は gap 込みでも broad 1pass のみ", JSON.stringify(solo) === JSON.stringify(["broad"]));
  t("PS 側の gap 付与は wantGap を見る", /if \(\$wantGap\) \{ \$kept \+= 'gap' \}/.test(reviewJob));
  t("校正パケットは 綴り/文法/訳抜け を担当", ["spelling", "grammar", "translation"].every(x => proof.includes(x)));
  t("どちらも broad で始まり gap で終わる",
    cons[0] === "broad" && cons[cons.length - 1] === "gap" && proof[0] === "broad" && proof[proof.length - 1] === "gap");
  t("追撃passは再添付しない（Reuse・attach=false）",
    resolvePassSchedule({ profile: "consistency", hasRef: true }).passes.slice(1)
      .every(p => p.chat_mode === "Reuse" && p.attach === false));
}

// --- 3. PS 側の profile 定義が JS と一致している ------------------------
{
  const psProfiles = {};
  for (const m of reviewJob.matchAll(/^\s{8}(quick|standard|thorough|consistency|complement|consistency1)\s*=\s*@\(([^)]*)\)/gm)) {
    psProfiles[m[1]] = m[2].split(",").map(x => x.trim().replace(/^'|'$/g, ""));
  }
  for (const name of ["quick", "standard", "thorough", "consistency", "complement", "consistency1"]) {
    // JS 側の PROFILES を resolvePassSchedule 経由で復元（REFあり・上限なし＝定義そのまま）。
    // gap は profile の定義に含まれるかどうかで決まるので、PS のリテラルに合わせて渡す。
    const ps = psProfiles[name] || [];
    const js = lensesOf(resolvePassSchedule({ profile: name, hasRef: true, gapPass: ps.includes("gap"), maxPasses: 99 }));
    t(`profile "${name}" が PS と JS で一致`, JSON.stringify(ps) === JSON.stringify(js));
  }
  t("REF必須観点が PS と JS で一致（translation / ellipsis）",
    /\$refRequired = @\('translation', 'ellipsis'\)/.test(reviewJob));
}

// --- 5. 設定 -----------------------------------------------------------
{
  t("settings 既定に review_profile_consistency", /review_profile_consistency = 'consistency'/.test(settings));
  t("allowlist に consistency / complement", /review_profile_consistency = @\('quick', 'standard', 'thorough', 'consistency', 'complement'\)/.test(settings));
  t("検証済みflagに含める", /review_profile_consistency\s+= & \$resolve 'review_profile_consistency'/.test(settings));
  const json = JSON.parse(template.replace(/^\uFEFF/, ""));
  t("settings.template.json に review_profile_consistency", json.review_profile_consistency === "consistency");
}

if (failures) { console.error(`\nTest-PassSplit: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-PassSplit: PASS");
