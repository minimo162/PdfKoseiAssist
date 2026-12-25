// Test-DedupeFindings.mjs — serial-planner.mjs の mergeFindings を検証する。
//
//   node tools/Test-DedupeFindings.mjs
//
// 全体を通した確認と、範囲ごとの精読は、同じ箇所を2回読む。Copilot は同じ誤りを別の言い回し・別カテゴリで返すので、
// 文言の完全一致では重複が落ちない。実測で二重になった組をそのまま入力にして、1件にまとまることと、
// 同じ文の中の別々の誤りを消さないことを確かめる。

import { mergeFindings } from "../js/serial-planner.mjs";

const mergeAll = items => mergeFindings([[], items.map(item => ({ id: JSON.stringify([item.page, item.quote, item.category, item.suggestion, item.issueSummary]), source: "ai", severity: "medium", reason: "", suggestion_kind: "action", ...item, issue_summary: item.issueSummary || "" }))]);

let failures = 0;
const t = (name, cond) => { if (!cond) { failures++; console.error(`  FAIL ${name}`); } else console.log(`  ok   ${name}`); };

// --- 実測で二重化した組（SEC_001 と SEC_002 が同じ誤りを別表現で返した） ---
const observed = [
  { page: 23, category: "structure", quote: "Profit per share (Yen)3 128.20 147.24",
    issueSummary: "1株当たり利益の脚注番号が3となり対応脚注が存在しない", suggestion: "脚注番号を2に修正する。", reason: "" },
  { page: 23, category: "structure", quote: "Profit per share (Yen)3 128.20 147.24",
    issueSummary: "1株当たり利益の脚注番号が原文および対応脚注と不一致", suggestion: "脚注番号「3」を「2」に修正する。", reason: "" },
  { page: 24, category: "structure", quote: "Record date March 31, 2025",
    issueSummary: "基準日が2025年", suggestion: "March 31, 2025をMarch 31, 2026に修正する。", reason: "" },
  { page: 24, category: "structure", quote: "Record date March 31, 2025",
    issueSummary: "基準日が2025年", suggestion: "「Record date March 31, 2026」に修正する。", reason: "" },
  // どの値と比べたかの説明が違う組
  { page: 25, category: "number_mismatch", quote: "The number of employees ... was 3,241, an increase of 74",
    issueSummary: "従業員数3,241がP.4の3,214と不一致", suggestion: "3,241を3,214に修正する。", reason: "" },
  { page: 25, category: "number_mismatch", quote: "The number of employees ... was 3,241, an increase of 74",
    issueSummary: "従業員数が原文の3,214人ではない", suggestion: "従業員数を「3,214」に修正する。", reason: "" },
];
const merged = mergeAll(observed);
t("重ね合わせ区間の二重検出が1件ずつに束ねられる (6→3)", merged.length === 3);
t("比べた相手の説明が違っても同一箇所として束ねる", merged.filter(f => f.page === 25).length === 1);
t("別案を捨てずに reason へ残す", /同じ箇所の別の指摘/.test(String(merged.find(f => f.page === 23)?.reason || "")));

// --- 脚注記号の有無だけが違う組（2回目の実測で残った重複） ---
const footnote = [
  { page: 23, category: "structure", quote: "Profit per share (Yen)3 128.20 147.24",
    issueSummary: "脚注番号が3で脚注2と不一致", suggestion: "脚注番号3を2に修正する。", reason: "" },
  { page: 23, category: "structure", quote: "Profit per share (Yen)*3 128.20 147.24",
    issueSummary: "脚注番号がREFと不一致", suggestion: "脚注番号をREFに合わせて「2」に修正する。", reason: "" },
  { page: 23, category: "structure", quote: "*2 Diluted profit per share is not presented because there are no dilutive shares.",
    issueSummary: "株式報酬の但し書きが訳抜け", suggestion: "但し書きを追記する。", reason: "" },
  { page: 23, category: "structure", quote: "2 Diluted profit per share is not presented because there are no dilutive shares.",
    issueSummary: "株式報酬を含めない旨が訳抜け", suggestion: "脚注2に対応英文を追加する。", reason: "" },
];
t("脚注記号(*)の有無だけの差は同一箇所とみなす (4→2)", mergeAll(footnote).length === 2);

// --- 引用の切り取り幅が違うだけの組（3回目の実測で5組出た） ---
const partial = [
  { page: 3, category: "structure",
    quote: "The Company was established in Osaka Prefecture in March 1935 for the purpose of manufacturing and selling precision components.",
    issueSummary: "設立年が1935", suggestion: "March 1935をMarch 1953に修正する。", reason: "" },
  { page: 3, category: "structure",
    quote: "The Company was established in Osaka Prefecture in March 1935 for the purpose of manufacturing",
    issueSummary: "会社設立年が1935", suggestion: "March 1935をMarch 1953に修正する。", reason: "" },
  { page: 11, category: "structure", quote: "The effect is minor.",
    issueSummary: "当該影響が曖昧", suggestion: "何の影響かを明示する。", reason: "" },
  { page: 11, category: "structure",
    quote: "In addition, no serious quality problems occurred in the current consolidated fiscal year. The effect is minor.",
    issueSummary: "影響の対象が不明瞭", suggestion: "影響の対象を明示する。", reason: "" },
  { page: 16, category: "accounting_inconsistency",
    quote: "Shareholders' equity at the end of the current consolidated fiscal year was 247,510 million yen",
    issueSummary: "自己資本と株主資本の混同", suggestion: "適切な用語へ修正する。", reason: "" },
  { page: 16, category: "accounting_inconsistency",
    quote: "Shareholders' equity at the end of the current consolidated fiscal year was 247,510 million yen, an increase of 18,610 million yen from the end of the previous consolidated fiscal year.",
    issueSummary: "247,510がBSの239,300と不一致", suggestion: "equity attributable to owners of parent へ修正する。", reason: "" },
];
t("一方が他方を含む引用は同一箇所とみなす (6→3)", mergeAll(partial).length === 3);
t("包含で束ねても別案は残す",
  /同じ箇所の別の指摘/.test(String(mergeAll(partial).find(f => f.page === 16)?.reason || "")));

// --- ごく短い引用は包含で巻き込まない（無関係な文にも含まれてしまうため） ---
const shortQuote = [
  { page: 40, category: "numbers", quote: "the Group", suggestion: "s1", reason: "" },
  { page: 40, category: "grammar", quote: "the Group has posted the briefing materials on its website", suggestion: "s2", reason: "" },
];
t("11文字以下の引用は包含判定に使わない", mergeAll(shortQuote).length === 2);

// --- ただし数値や句読点は潰さない（それ自体が指摘対象になりうる） ---
const punctuation = [
  { page: 30, category: "numbers", quote: "1234", suggestion: "桁区切りを入れる", reason: "" },
  { page: 30, category: "numbers", quote: "1,234", suggestion: "別の誤り", reason: "" },
];
t("句読点・桁区切りの違いは別の指摘として残す", mergeAll(punctuation).length === 2);

// --- 完全に同一の指摘は黙って落とす（reason を汚さない） ---
const same = [
  { page: 5, category: "x", quote: "abc", suggestion: "fix", reason: "r" },
  { page: 5, category: "x", quote: "ABC", suggestion: "FIX", reason: "r" },   // 正規化で一致
];
const sameOut = mergeAll(same);
t("正規化して同一の指摘は1件に", sameOut.length === 1);
t("同一なら reason に別案を足さない", !/同じ箇所の別の指摘/.test(String(sameOut[0].reason || "")));

// --- 別の箇所は束ねない ---
const distinct = [
  { page: 7, category: "a", quote: "alpha", suggestion: "s1", reason: "" },
  { page: 7, category: "a", quote: "beta", suggestion: "s2", reason: "" },
  { page: 8, category: "a", quote: "alpha", suggestion: "s3", reason: "" },
];
t("quote が違えば残す / ページが違えば残す", mergeAll(distinct).length === 3);

// --- quote が無い指摘は箇所を特定できないので従来どおりの扱い ---
const noQuote = [
  { page: 9, category: "a", quote: "", suggestion: "s1", reason: "r1" },
  { page: 9, category: "a", quote: "", suggestion: "s2", reason: "r2" },   // 別の指摘。潰してはいけない
  { page: 9, category: "a", quote: "", suggestion: "s1", reason: "r1" },   // 完全重複
];
t("quote なしは全項目一致のときだけ重複扱い", mergeAll(noQuote).length === 2);

// 順番を変えても、何度まとめ直しても件数は変わらない。
t("逆順でも同じ件数", mergeAll([...observed].reverse()).length === merged.length);
{
  let repeated = mergeAll(observed);
  for (let round = 0; round < 12; round++) repeated = mergeFindings([[], repeated, mergeAll(observed)]);
  t("12回まとめ直しても件数と注記が増えない", repeated.length === 3 && repeated.every(f => (f.reason.match(/同じ箇所の別の指摘/g) || []).length <= 1));
}

// Independent corrections in one sentence must not be demoted to alternatives.
{
  const quote = 'The compny report a proft.';
  const make = () => [
    {page:4, suggestion_kind:'replacement', category:'typo', quote, suggestion:'The company report a proft.', reason:'Company spelling', confidence:0.9},
    {page:4, suggestion_kind:'replacement', category:'grammar', quote, suggestion:'The compny reports a proft.', reason:'Subject agreement', confidence:0.9},
    {page:4, suggestion_kind:'replacement', category:'typo', quote, suggestion:'The compny report a profit.', reason:'Profit spelling', confidence:0.9},
  ];
  for (const order of [[0,1,2],[2,1,0],[1,0,2]]) {
    const input=make();
    const result=mergeAll(order.map(i=>input[i]));
    t('同じ文の独立した3修正を残す '+order.join(','), result.length===3);
    t('再取込しても独立修正の件数を維持 '+order.join(','), mergeAll([...result,...make()]).length===3);
  }
  const same=make()[0];
  t('同じ置換の重複は1件',mergeAll([same,{...same,reason:'Other wording'}]).length===1);
  t('別ページは同じ置換でも残す',mergeAll([same,{...same,page:5}]).length===2);
  t('同じ区間の競合置換は別案として統合',mergeAll([same,{...same,suggestion:'The corporation report a proft.'}]).length===1);
  t('全体を書き直す曖昧な案で独立修正と推測しない',mergeAll([same,{...same,suggestion:'文全体を自然に直してください。'}]).length===1);
  t('重なるか決められない直しは、両方残す',mergeAll([
    {page:1,suggestion_kind:'replacement',quote:'aaaa BBB',suggestion:'aaaaa BBB'},
    {page:1,suggestion_kind:'replacement',quote:'aaaa BBB',suggestion:'aaaa BBC'},
  ]).length===2);
}
if (failures) { console.error(`\nTest-DedupeFindings: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-DedupeFindings: PASS");
