import { assessFindingEvidence, chooseSourceBackedFragment, chooseUniqueBlockFragment as chooseUniqueBlockFragmentPure, extractNumericLexemes, hasClaimedMissingStructureNumber, isContradictedMissingStructureFinding, isNoOpSuggestionFinding, isOverreachingLocalEditSuggestion, mapFindingPage, mapReturnedPageWithPacketMap, normalizeFindingQualityWarning, normalizeQuarterNotation, normalizeSuggestionIntegrityFinding, sanitizeSuggestionByNumericIntegrity, suggestionChangesNumericOrDateTokens } from "../js/finding-quality.mjs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { REPORT2_LAYOUT_FIXTURES, normalizeReport2Locator } from "./report2-layout-fixture.mjs";

let failures = 0;
const t = (name, condition) => { if (condition) console.log(`  ok   ${name}`); else { failures++; console.error(`  FAIL ${name}`); } };
const chooseUniqueBlockFragment = (normalized, blockRanges, needle, options = {}) =>
  chooseUniqueBlockFragmentPure(normalized, blockRanges, needle, { ...options, locationAidOnly: true });
t("cross-block fragment helperはlocationAidOnly指定なしでfail closed", chooseUniqueBlockFragmentPure(
  "revenue\u0000999999consolidated",
  [{ start: 0, end: 7 }, { start: 8, end: 25 }],
  "revenue999999consolidated",
) === null);
t("raw quote数値字句は符号・括弧・桁区切りを保持しpage labelを除外", (() => {
  const normalize = value => String(value || "").normalize("NFKC").replace(/\s+/g, "");
  const values = extractNumericLexemes("△37,812 (1,234.50) − 5, P.26", normalize).map(token => token.value);
  return values.includes("△37,812")
    && values.includes("(1,234.50)")
    && values.includes("−5")
    && !values.includes("26");
})());

const allowed = new Set([7, 8, 9]);
t("対象ページの絶対番号を保持", mapFindingPage(8, allowed, 200) === 8);
t("小数ページを丸めず拒否", mapFindingPage(7.4, allowed, 200) === null);
t("packet相対番号を対象ページへ偽装しない", mapFindingPage(2, allowed, 200) === null);
t("欠損・0・NaN・範囲外を拒否", [null, 0, "N/A", 999].every(value => mapFindingPage(value, allowed, 200) === null));

const packetMap = [
  { outputPage: 1, role: "FRONT_MATTER", sourceKind: "packet", sourcePage: null },
  { outputPage: 2, role: "FRONT_MATTER", sourceKind: "packet", sourcePage: null },
  { outputPage: 14, role: "TARGET_CONTEXT", sourceKind: "target", sourcePage: 12 },
  { outputPage: 15, role: "TARGET_CHECK", sourceKind: "target", sourcePage: 13 },
  { outputPage: 16, role: "TARGET_CHECK", sourceKind: "target", sourcePage: 14 },
  { outputPage: 17, role: "REF1_CANDIDATE", sourceKind: "reference:ref1", sourcePage: 1 },
];
t("確認用PDF P.15をTARGET_CHECK元P.13へ補正", (() => {
  const r = mapReturnedPageWithPacketMap(15, new Set([13, 14]), 27, packetMap);
  return r.page === 13 && r.mappedFrom === 15 && r.role === "TARGET_CHECK";
})());
t("有効な対象元ページはpacket mapより直値を優先", mapReturnedPageWithPacketMap(
  14, new Set([13, 14]), 27, packetMap).page === 14
);
t("TARGET_CONTEXT/REF_CANDIDATEへは補正しない", (() => {
  const context = mapReturnedPageWithPacketMap(14, new Set([13]), 27, packetMap);
  const reference = mapReturnedPageWithPacketMap(17, new Set([13]), 27, packetMap);
  const frontMatter = mapReturnedPageWithPacketMap(2, new Set([13]), 27, packetMap);
  return context.page === null && context.nonActionable === true
    && reference.page === null && reference.nonActionable === true
    && frontMatter.page === null && frontMatter.nonActionable === true;
})());
t("known non-TARGET packet page is fail-closed even when quote exists on TARGET", (() => {
  const context = mapReturnedPageWithPacketMap(14, new Set([13]), 27, packetMap);
  const reference = mapReturnedPageWithPacketMap(17, new Set([13]), 27, packetMap);
  const frontMatter = mapReturnedPageWithPacketMap(1, new Set([13]), 27, packetMap);
  return [context, reference, frontMatter].every(result => result.page === null && result.nonActionable);
})());
t("allowed source page wins an output-page role collision", (() => {
  const collision = mapReturnedPageWithPacketMap(14, new Set([14]), 27, packetMap);
  return collision.page === 14 && collision.mappedFrom === null && !collision.nonActionable;
})());
t("unknown packet page remains a quote-resolver candidate", (() => {
  const unknown = mapReturnedPageWithPacketMap(27, new Set([13]), 27, packetMap);
  return unknown.page === 27 && unknown.source === "raw-candidate" && !unknown.nonActionable;
})());

const makeCharBoxes = (source, ranges, lineYs, { height = 10 } = {}) => {
  const boxes = Array.from({ length: String(source || "").length }, () => null);
  for (const [index, range] of ranges.entries()) {
    const y = Number(lineYs[index]);
    for (let offset = range.start; offset < range.end; offset++) {
      boxes[offset] = { x: (offset - range.start) * 6, y, w: 6, h: height };
    }
  }
  return boxes;
};

const crossBlockQuote = "BalanceatMarch31,143,459137,45066,601,924,9502026";
const crossBlockSource = `headingBalanceatMarch31,143,459\u0000targetvalues137,45066,601,924,9502026`;
const crossBlockSeparator = crossBlockSource.indexOf("\u0000");
const crossBlockRanges = [
  { start: 0, end: crossBlockSeparator },
  { start: crossBlockSeparator + 1, end: crossBlockSource.length },
];
const crossBlockAnchor = chooseUniqueBlockFragment(crossBlockSource, crossBlockRanges, crossBlockQuote, {
  charBoxes: makeCharBoxes(crossBlockSource, crossBlockRanges, [100, 100]),
});
t("blockをまたぐF0017型quoteから十分長い一意anchorを選ぶ", Boolean(crossBlockAnchor)
  && crossBlockAnchor.length >= 16
  && crossBlockSource.slice(crossBlockAnchor.start, crossBlockAnchor.start + crossBlockAnchor.length) === crossBlockAnchor.fragment);
t("geometryなしの独立label/numeric blockはfail closed", chooseUniqueBlockFragment(
  "revenue\u0000headcount999999consolidated",
  (() => { const source = "revenue\u0000headcount999999consolidated"; const separator = source.indexOf("\u0000"); return [{ start: 0, end: separator }, { start: separator + 1, end: source.length }]; })(),
  "revenue999999consolidated",
  { minLength: 16 },
) === null);
t("隣接別行の同scope・同数値はgeometryでfail closed", (() => {
  const source = "revenue\u0000headcount999999consolidated";
  const ranges = [{ start: 0, end: 7 }, { start: 8, end: source.length }];
  return chooseUniqueBlockFragment(source, ranges, "revenue999999consolidated", {
    minLength: 16,
    charBoxes: makeCharBoxes(source, ranges, [100, 120]),
  }) === null;
})());
t("欠損/異常charBoxesはpartial anchorをfail closed", (() => {
  const source = "revenue\u0000999999999999";
  const ranges = [{ start: 0, end: 7 }, { start: 8, end: source.length }];
  const boxes = makeCharBoxes(source, ranges, [100, 100]);
  boxes[9] = null;
  return chooseUniqueBlockFragment(source, ranges, "revenue999999999999", {
    minLength: 16,
    charBoxes: boxes,
  }) === null;
})());
t("短いanchorはfail closed", chooseUniqueBlockFragment("abcabc\u0000abcabc", [
  { start: 0, end: 6 }, { start: 7, end: 13 },
], "abcabc", { minLength: 16 }) === null);
t("曖昧なanchorはfail closed", chooseUniqueBlockFragment("sharedcontext\u0000sharedcontext", [
  { start: 0, end: 13 }, { start: 14, end: 27 },
], "sharedcontext-plus-values", { minLength: 12 }) === null);
t("定型文だけのanchorは数値quoteの意味を満たさずfail closed", chooseUniqueBlockFragment(
  "longboilerplateexpectedmetricheadcount42\u0000longboilerplateexpectedmetricheadcount42",
  [{ start: 0, end: 38 }, { start: 39, end: 78 }],
  "longboilerplateexpectedmetricrevenue999999",
  { minLength: 16 },
) === null);
t("同じ単一数値でも別指標のanchorはfail closed", chooseUniqueBlockFragment(
  "longboilerplateexpectedmetricheadcount999999",
  [{ start: 0, end: 45 }],
  "longboilerplateexpectedmetricrevenue999999",
  { minLength: 16 },
) === null);
t("scope語だけでは主要labelの代わりにならない", [
  ["headcount999999consolidated", "revenue999999consolidated"],
  ["headcount999999forecast", "revenue999999forecast"],
  ["operatingincome999999fy2026", "netsales999999fy2026"],
].every(([source, quote]) => chooseUniqueBlockFragment(source, [{ start: 0, end: source.length }], quote, { minLength: 16 }) === null));
t("同一measureでもquoteのscope語が本文に無ければfail closed", chooseUniqueBlockFragment(
  "revenue999999forecast",
  [{ start: 0, end: 21 }],
  "revenue999999consolidated",
  { minLength: 16 },
) === null);
t("labelが重複するnumeric rowはfail closed", chooseUniqueBlockFragment(
  "revenue999999\u0000revenue888888",
  [{ start: 0, end: 13 }, { start: 14, end: 27 }],
  "revenue999999more",
  { minLength: 16 },
) === null);
t("labelとnumericが遠いblockならfail closed", chooseUniqueBlockFragment(
  "revenue\u0000x\u0000x\u0000x\u0000999999",
  [{ start: 0, end: 7 }, { start: 8, end: 9 }, { start: 10, end: 11 }, { start: 12, end: 13 }, { start: 14, end: 20 }],
  "revenue999999",
  { minLength: 16 },
) === null);
t("数値を含む短い一意table fragmentは許可", Boolean(chooseUniqueBlockFragment(
  "revenue423000\u0000headcount42",
  [{ start: 0, end: 13 }, { start: 14, end: 25 }],
  "revenue423000andmore",
  { minLength: 16 },
)));

const perfSource = Array.from({ length: 80 }, (_, index) => `block${index} ` + "x".repeat(590)).join("\u0000");
const perfRanges = [];
let perfOffset = 0;
for (let index = 0; index < 80; index++) {
  const end = perfOffset + 596;
  perfRanges.push({ start: perfOffset, end });
  perfOffset = end + 1;
}
const perfStarted = performance.now();
const perfResult = chooseUniqueBlockFragment(perfSource, perfRanges, "missingmetric999999".repeat(8), { minLength: 16 });
const perfElapsed = performance.now() - perfStarted;
t(`600字×80block no-matchは候補budget内で高速（${perfElapsed.toFixed(2)}ms）`, perfResult === null && perfElapsed < 50);

for (const fixture of REPORT2_LAYOUT_FIXTURES) {
  let source = "";
  const ranges = [];
  for (const block of fixture.blocks) {
    if (source) source += "\u0000";
    const start = source.length;
    source += normalizeReport2Locator(block);
    ranges.push({ start, end: source.length });
  }
  const quote = normalizeReport2Locator(fixture.quote);
  const anchor = chooseUniqueBlockFragment(source, ranges, quote, {
    minLength: 16,
    charBoxes: makeCharBoxes(source, ranges, fixture.blockLineY),
  });
  const mapped = mapReturnedPageWithPacketMap(fixture.packetPage, new Set([fixture.sourcePage]), 27, [
    { outputPage: fixture.packetPage, role: "TARGET_CHECK", sourceKind: "target", sourcePage: fixture.sourcePage },
  ]);
  t(`${fixture.id}:location aid専用helperは全文をblock連結せずanchorを返す`, Boolean(anchor)
    && anchor.length >= 16
    && anchor.tokenKind === "number"
    && anchor.evidence?.numericHit
    && anchor.labelAnchor?.tokenKind === "major-label"
    && anchor.labelAnchor.blockIndex !== anchor.blockIndex
    && !source.includes(quote)
    && source.slice(anchor.start, anchor.start + anchor.length) === anchor.fragment
    && ranges.some(range => anchor.blockStart === range.start)
    && mapped.page === fixture.sourcePage
    && mapped.mappedFrom === fixture.packetPage);
}

t("reading confidence 0.74を除外", assessFindingEvidence({ readingConfidence: 0.74, evidenceQuality: "clear" }).excludedReason === "low-reading-confidence");
t("reading confidence 0.75を許可", assessFindingEvidence({ readingConfidence: 0.75, evidenceQuality: "clear" }).excludedReason === "");
t("unclearを除外", assessFindingEvidence({ readingConfidence: 1, evidenceQuality: "unclear" }).excludedReason === "low-evidence");
t("範囲外・NaNを除外", [-1, 1.01, NaN].every(value => assessFindingEvidence({ readingConfidence: value, evidenceQuality: "clear" }).excludedReason === "invalid-confidence"));
t("文字列0.8を正規化", assessFindingEvidence({ readingConfidence: "0.8", evidenceQuality: "clear" }).readingConfidence === 0.8);
t("欠損は互換のため通常表示しつつ要確認", (() => { const r=assessFindingEvidence({}); return !r.excludedReason && r.needsHumanReview; })());
t("欠損根拠warningは具体的な照合・再作成アクションを示す", (() => {
  const warning = assessFindingEvidence({}).warning;
  return warning.includes("原文の数値・日付・固有名詞を照合")
    && warning.includes("修正案を作り直してください")
    && !warning.includes("人による確認が必要");
})());
t("旧欠損根拠warningを表示前の具体的アクションへ正規化", (() => {
  const warning = normalizeFindingQualityWarning("前置き。根拠の確信度が欠けているため、人による確認が必要です。後置き。");
  return warning.includes("前置き。")
    && warning.includes("原文の数値・日付・固有名詞を照合")
    && warning.includes("後置き。")
    && !warning.includes("人による確認が必要");
})());
t("旧整合性warningは簡潔な監査説明へ一度だけ正規化", (() => {
  const warning = normalizeFindingQualityWarning("前置き。Copilotが生成した元の修正案は、数値・日付・固有名詞を変更していたため破棄しました。現在表示しているのは置き換え文ではなく、安全な再生成を依頼する「やること」です。後置き。");
  const audit = "自動作成された案は原文と一致しない内容を含んでいたため、表示していません。";
  return warning.includes("前置き。") && warning.includes("後置き。")
    && warning.split(audit).length === 2
    && !warning.includes("Copilot") && !warning.includes("破棄済み");
})());
t("overall confidenceだけ欠損でも要確認", assessFindingEvidence({ readingConfidence: 0.9, evidenceQuality: "clear" }).needsHumanReview);
t("自動取込は欠損evidenceを除外", assessFindingEvidence({ readingConfidence: 0.9, evidenceQuality: "clear", requireComplete: true }).excludedReason === "missing-evidence");
t("無効な案は安全なやることへ置き換え、監査情報を保持", (() => {
  const sanitized = sanitizeSuggestionByNumericIntegrity({
    quote: "The value is 70 billion yen",
    suggestion: "The value is 7 billion yen.",
    category: "grammar",
  });
  const normalized = normalizeSuggestionIntegrityFinding({
    quote: "The value is 70 billion yen",
    suggestion: "The value is 7 billion yen.",
    category: "grammar",
  });
  return sanitized.needsRegeneration
    && sanitized.suggestion.includes("原文の数値・日付・固有名詞を変えず")
    && !sanitized.suggestion.includes("Copilot")
    && normalized.suggestion === sanitized.suggestion
    && normalized.suggestion_original === "The value is 7 billion yen."
    && normalized.suggestion_integrity === "numeric-token-change"
    && normalized.qualityWarning === "自動作成された案は原文と一致しない内容を含んでいたため、表示していません。";
})());

const duplicatedLabelSource = `Total non-current liabilities 940,927 869,273
Total non-current liabilities 1,924,950 1,937,617`;
t("復元済み数値候補をワイルドカードより優先", chooseSourceBackedFragment(
  "Total non-current liabilities ⟦#AAA⟧ ⟦#BBB⟧",
  ["Total non-current liabilities 1,924,950 1,937,617"],
  duplicatedLabelSource
) === "Total non-current liabilities 1,924,950 1,937,617");
t("復元候補なしで複数行に当たるmasked quoteはfail-closed", chooseSourceBackedFragment(
  "Total non-current liabilities ⟦#AAA⟧ ⟦#BBB⟧", [], duplicatedLabelSource
) === "");
t("一意のmasked quoteだけは本文から復元", chooseSourceBackedFragment(
  "Net assets ⟦#AAA⟧", [], "Net assets 19,179"
) === "net assets 19,179");
t("15と15.0の候補が同じ位置に重なるときは長い本文一致を選ぶ", chooseSourceBackedFragment(
  "Rate ⟦#AAA⟧", ["Rate 15", "Rate 15.0"], "Rate 15.0"
) === "Rate 15.0");

const missingOne = {
  issueSummary: "追加情報の項番が1を欠き、2と3から始まっている",
  reason: "項番1が見当たらない",
  quote: "- Overview of the Subordinated Loan",
};
t("同じ見出し本文の項番1が実在すれば欠番指摘を反証", isContradictedMissingStructureFinding(
  missingOne, "Additional Information\n1. Overview of the Subordinated Loan\n2. Details"
));
t("別見出しの項番1だけでは欠番指摘を反証しない", !isContradictedMissingStructureFinding(
  missingOne, "1. Overview of Consolidated Results\n2. Details of Early Repayment"
));
t("実際に項番1が無い場合は指摘を残す", !isContradictedMissingStructureFinding(
  missingOne, "2. Details of Early Repayment\n3. Impact on Financial Results"
));
const mazdaMissingOne = {
  issueSummary: "追加情報の項番が1を欠き、2から開始している",
  reason: "P.12では先行項目が「- Overview of the Subordinated Loan」と無番号で記載されている",
  quote: "2. Details of Early Repayment of Existing Subordinated Loan",
};
t("Mazda実測: reason中の見出し本文を使い別ページの項番1で反証", isContradictedMissingStructureFinding(
  mazdaMissingOne,
  "1. Overview of the Subordinated Loan\n2. Details of Early Repayment of Existing Subordinated Loan"
));
t("欠番主張を事前に判別できる", hasClaimedMissingStructureNumber(mazdaMissingOne));

const references = [
  { id:"r1", fileName:"ref-a.pdf", totalPages:3, doc:{} },
  { id:"r2", fileName:"ref-b.pdf", totalPages:2, doc:{} },
];
const targetDoc = {}, referenceDoc1 = {}, referenceDoc2 = {};
const refHits = new Map([
  ["reference:r1|verified reference quote|2", 1],
  ["reference:r1|duplicate reference quote|1", 1],
  ["reference:r1|duplicate reference quote|2", 1],
]);
const locateMock = async (page, quote, source) => ({
  matchCount: refHits.get(`${source?.key || "target"}|${String(quote).toLowerCase()}|${page}`) || (source ? 0 : 1),
});
const normalizeLocator = value => String(value || "").trim().toLowerCase();
const productionStrictNormalize = value => normalizeLocator(value).replace(/\s+/g, "");
const productionProfiles = [
  { key: "strict", label: "通常照合", normalize: productionStrictNormalize, loose: false },
  { key: "dashless", label: "ハイフン差吸収", normalize: value => productionStrictNormalize(value).replace(/-/g, ""), loose: true },
  { key: "punct-loose", label: "句読点差吸収", normalize: value => productionStrictNormalize(value).replace(/[!\"#$%&'()*+,./:;<=>?@[\\\]^_`{|}~]/g, ""), loose: true },
];
const productionFindMatches = (haystack, needle, limit = 3) => {
  const hits = [];
  let at = String(haystack || "").indexOf(String(needle || ""));
  while (at >= 0 && hits.length < limit) { hits.push(at); at = String(haystack || "").indexOf(String(needle || ""), at + 1); }
  return hits;
};
const splitAnchorSource = "revenue\u00001234567890dollar";
const splitAnchorSeparator = splitAnchorSource.indexOf("\u0000");
const splitAnchorRanges = [
  { start: 0, end: splitAnchorSeparator },
  { start: splitAnchorSeparator + 1, end: splitAnchorSource.length },
];
const splitAnchorQuote = "revenue1234567890dollar";
const splitAnchorAtY = (numericY) => chooseUniqueBlockFragmentPure(
  splitAnchorSource,
  splitAnchorRanges,
  splitAnchorQuote,
  { mode: "split-anchor", charBoxes: makeCharBoxes(splitAnchorSource, splitAnchorRanges, [100, numericY]) },
);
const splitAnchorDuplicateSource = "revenue\u00001234567890dollar\u00001234567890yenxxx";
const splitAnchorDuplicateFirst = splitAnchorDuplicateSource.indexOf("\u0000");
const splitAnchorDuplicateSecond = splitAnchorDuplicateSource.indexOf("\u0000", splitAnchorDuplicateFirst + 1);
const splitAnchorDuplicateRanges = [
  { start: 0, end: splitAnchorDuplicateFirst },
  { start: splitAnchorDuplicateFirst + 1, end: splitAnchorDuplicateSecond },
  { start: splitAnchorDuplicateSecond + 1, end: splitAnchorDuplicateSource.length },
];
const splitAnchorDuplicateBoxes = Array.from({ length: splitAnchorDuplicateSource.length }, (_, index) => (
  splitAnchorDuplicateSource[index] === "\u0000" ? null : { x: 0, y: 100, w: 1, h: 10 }
));
t("split-anchorのnumeric segmentは完全なtoken範囲だけを返す", (() => {
  const located = splitAnchorAtY(100);
  return located?.highlightMode === "split-anchor"
    && located.fragment === "1234567890"
    && located.length === 10
    && located.anchorGeometry?.overlapRatio === 1;
})());
// #130: numericLexemeBoundary の文字クラスに `−-（` の範囲が入っていたため、かな・CJK
// 全体が「符号」扱いになり、日本語ラベル直後の数字は split-anchor に束縛できなかった。
t("#130 日本語ラベル直後の数字もsplit-anchorへ束縛できる", (() => {
  const source = "revenue 売上高1234567890dollar";
  const separator = source.indexOf(" ");
  const ranges = [
    { start: 0, end: separator },
    { start: separator + 1, end: source.length },
  ];
  const located = chooseUniqueBlockFragmentPure(
    source,
    ranges,
    "revenue売上高1234567890dollar",
    { mode: "split-anchor", charBoxes: makeCharBoxes(source, ranges, [100, 100]) },
  );
  return located?.highlightMode === "split-anchor" && located.fragment === "1234567890";
})());
t("split-anchorはページ内でnumeric token自体が重複する反例を拒否", chooseUniqueBlockFragmentPure(
  splitAnchorDuplicateSource,
  splitAnchorDuplicateRanges,
  splitAnchorQuote,
  { mode: "split-anchor", charBoxes: splitAnchorDuplicateBoxes },
) === null);
t("raw quoteの数値allowlistは隣接セルから架空tokenを合成しない", (() => {
  const rawQuote = "revenue 143,459 137,450";
  const normalizedQuote = normalizeReport2Locator(rawQuote);
  const separator = "revenue".length;
  const source = `revenue\u0000143,459137,450`;
  const ranges = [
    { start: 0, end: separator },
    { start: separator + 1, end: source.length },
  ];
  const numericTokens = extractNumericLexemes(rawQuote, normalizeReport2Locator);
  const located = chooseUniqueBlockFragmentPure(
    source,
    ranges,
    normalizedQuote,
    { mode: "split-anchor", charBoxes: makeCharBoxes(source, ranges, [100, 100]), numericTokens },
  );
  return located === null || !/459137/.test(String(located.fragment || ""));
})());
t("split-anchorは同一行のgeometryを許可", Boolean(splitAnchorAtY(100)));
t("split-anchorは高さ10でY差8（overlap 20%）を拒否", splitAnchorAtY(108) === null);
t("split-anchorは高さ10でY差9（overlap 10%）を拒否", splitAnchorAtY(109) === null);
// PDFの実テキスト順（実測: 表のセル配置で数値と単位語がセル境界を跨いで入れ替わる）。
const sharesBlockText = "averagenumberofsharesoutstandingduringtheperiod(thousandsof630,263630,626shares)";
const sharesQuoteModelOrder = "Average number of shares outstanding during the period (Thousands of shares) 630,263 630,626";
const importEvidenceCases = [
  { name:"verified", finding:{ page:1, quote:"valid target quote", category:"mistranslation",
      referenceQuote:"verified reference quote", referenceFile:"ref-a.pdf", referencePages:[2] }, accepted:true },
  { name:"missing quote", finding:{ page:1, quote:"valid target quote", category:"mistranslation",
      referenceQuote:"", referenceFile:"ref-a.pdf", referencePages:[2] }, accepted:false },
  { name:"unknown file", finding:{ page:1, quote:"valid target quote", category:"mistranslation",
      referenceQuote:"verified reference quote", referenceFile:"unknown.pdf", referencePages:[2] }, accepted:false },
  { name:"empty page is uniquely corrected", finding:{ page:1, quote:"valid target quote", category:"mistranslation",
      referenceQuote:"verified reference quote", referenceFile:"ref-a.pdf", referencePages:[] }, accepted:true, corrected:2 },
  { name:"multiple-page match", finding:{ page:1, quote:"valid target quote", category:"mistranslation",
      referenceQuote:"duplicate reference quote", referenceFile:"ref-a.pdf", referencePages:[] }, accepted:false },
  { name:"F0082 row-number-only REF quote", finding:{ page:1, quote:"Operating income 4 1,861", category:"number_mismatch",
      issueScope:"translation_consistency", referenceQuote:"営業利益 4", referenceFile:"ref-a.pdf", referencePages:[2] }, accepted:false },
];
// --- 誤指摘（no-op / 行またぎ削除 / 非文ブロックの文法）の回帰 ---
t("四半期表記 Q1 / 1Q / 第1四半期 を同値化",
  normalizeQuarterNotation("Q1") === "q1"
  && normalizeQuarterNotation("1Q") === "q1"
  && normalizeQuarterNotation("第1四半期") === "q1"
  && normalizeQuarterNotation("Q3") !== normalizeQuarterNotation("1Q"));
t("修正案が原文と同一な指摘をno-opとして判定（実測 #4 / #9）",
  isNoOpSuggestionFinding({
    quote: "CX-50 and Large models maintained volume",
    suggestion: "CX-50 and Large models maintained volume",
  })
  && isNoOpSuggestionFinding({
    quote: "(3) Term 60 years (callable after 5 years, subject to certain conditions)",
    suggestion: "(3) Term 60 years (callable after 5 years, subject to certain conditions)",
  }));
t("原文に既にある語だけを指示する「やること」もno-op（実測 #5）",
  isNoOpSuggestionFinding({
    quote: "Mazda6e Q1: (232) k yen/unit.",
    suggestion: "比較資料に基づき、車種名を「Mazda6e」、対象四半期を「1Q」に修正する。",
    suggestionKind: "action",
  }));
t("実際に文面が変わる指摘はno-opにしない",
  !isNoOpSuggestionFinding({ quote: "Foreign Currency Transaction adj.", suggestion: "Foreign Currency Translation Adjustment" })
  && !isNoOpSuggestionFinding({ quote: "Venue: Hiroshima HQ MAZDA MIRAI BASE", suggestion: "Venue: In-house Studio, Hiroshima HQ, MAZDA MIRAI BASE" })
  && !isNoOpSuggestionFinding({ quote: "Revenue was 100 oku.", suggestion: "「Revenue」を「Sales」に統一する。", suggestionKind: "action" }));

// --- #130: no-op 判定は空白正規化のみ。大小文字・全角半角・丸数字の差は修正 ---
t("#130 大小文字だけの修正はno-opにしない",
  !isNoOpSuggestionFinding({ quote: "in japan and", suggestion: "in Japan and", category: "typo" }));
t("#130 全角半角だけの修正はno-opにしない",
  !isNoOpSuggestionFinding({ quote: "２０２４年３月期", suggestion: "2024年3月期" })
  && !isNoOpSuggestionFinding({ quote: "①", suggestion: "1" }));
t("#130 空白差だけの修正案は従来どおりno-op（ws-only経路へ委ねる）",
  isNoOpSuggestionFinding({ quote: "abc def", suggestion: "abc  def" }));
t("#130 削除指示は対象語が原文にあってもno-opにしない（fail-open）",
  !isNoOpSuggestionFinding({ quote: "the foreign foreign policy", suggestion: "重複している「foreign」を削除してください", suggestion_kind: "action" })
  && !isNoOpSuggestionFinding({ quote: "売上をを計上", suggestion: "「を」を削除してください" }));
t("#130 挿入・追記指示は1文字が部分一致してもno-opにしない",
  !isNoOpSuggestionFinding({ quote: "2024年の制度改正", suggestion: "「2024年」の後に「度」を追記してください" }));
t("#130 語として既に存在する統一指示だけをno-opにする（四半期は同値化）",
  isNoOpSuggestionFinding({ quote: "第1四半期の売上", suggestion: "「第1四半期」を「Q1」に統一してください" })
  && !isNoOpSuggestionFinding({ quote: "Q10 results", suggestion: "「Q1」に修正してください", suggestionKind: "action" })
  && !isNoOpSuggestionFinding({ quote: "in japan and", suggestion: "「Japan」に修正してください", suggestionKind: "action" }));

// --- #130: 提案の数値整合チェック（5桁以上・△▲符号） ---
t("#130 5桁以上の数値変更を日付判定が食わない",
  suggestionChangesNumericOrDateTokens({ quote: "Total 12345 units", suggestion: "Total 12346 units", category: "typo" })
  && suggestionChangesNumericOrDateTokens({ quote: "1.2345", suggestion: "9.2345", category: "typo" })
  && !suggestionChangesNumericOrDateTokens({ quote: "FY2024 results", suggestion: "FY2024 result", category: "typo" }));
t("#130 △/▲の符号除去は数値変更、▲→-は同値",
  suggestionChangesNumericOrDateTokens({ quote: "△1,234", suggestion: "1,234", category: "typo" })
  && !suggestionChangesNumericOrDateTokens({ quote: "▲1,234", suggestion: "-1,234", category: "typo" }));

// --- #130: 項番欠落の主張は全角数字・「項番3が欠落」語順・全角括弧見出しでも反証できる ---
t("#130 全角の項番主張を全角括弧見出しで反証",
  hasClaimedMissingStructureNumber({ issueSummary: "項番３が欠落しています" })
  && isContradictedMissingStructureFinding(
    { issueSummary: "項番３が欠落しています", quote: "（２）売上高の推移について説明する", reason: "" },
    "（３）売上高の推移について説明する\n(4) foo",
  ));

{
  // 局所編集契約そのもの（純関数）。
  const over = suggestion => isOverreachingLocalEditSuggestion({
    category: "grammar",
    quote: "We do not see a clear path to winning growth story for the future is needed.",
    suggestion,
  });
  t("文の分割・再構成は局所編集の範囲外",
    over("We do not see a clear path to winning. A growth story for the future is needed."));
  t("1語の活用修正は局所編集として通す",
    !isOverreachingLocalEditSuggestion({ category: "grammar",
      quote: "Cases of theft is increasing", suggestion: "Cases of theft are increasing" }));
  t("重複語の削除は局所編集として通す",
    !isOverreachingLocalEditSuggestion({ category: "typo",
      quote: "foreign foreign exchange", suggestion: "foreign exchange" }));
  t("綴り修正は局所編集として通す",
    !isOverreachingLocalEditSuggestion({ category: "typo",
      quote: "weighed average cost", suggestion: "weighted average cost" }));
  t("数値・翻訳カテゴリはこの契約の対象外",
    !isOverreachingLocalEditSuggestion({ category: "mistranslation",
      quote: "Accounts Receivable", suggestion: "Trade and other receivables held for sale" }));
}

console.log(`\nTest-FindingQuality: ${failures ? `FAIL (${failures})` : "PASS"}`);
process.exit(failures ? 1 : 0);
