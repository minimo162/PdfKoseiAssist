import { createCandidateLedger } from './candidate-ledger.mjs';
import { alignItems } from './reference-alignment.mjs';

// Deterministic candidate generation for layout-aware review.
// These checks produce review-pending candidates only; they do not accept or
// reject a translation without evidence from the user or a specialist pass.

const FINITE_VERB_PATTERN = /\b(?:am|are|is|was|were|be|been|being|do|does|did|has|have|had|can|could|may|might|must|shall|should|will|would|need|needs|include|includes|provide|provides|show|shows|represent|represents|remain|remains|make|makes|use|uses|contain|contains|calculate|calculates)\b/i;
// A regular past-tense verb (increased / decreased / recorded / amounted ...)
// is a finite predicate too. Without this, almost every financial paragraph
// was flagged as a possible fragment (#131). A participle used as an adjective
// ("the consolidated statements", "a translated phrase") is excluded when it
// directly follows a determiner or is directly followed by a content word;
// this only widens what counts as "has a predicate" and never adds a candidate.
const REGULAR_PAST_TENSE_PATTERN = /(?<!\b(?:a|an|the|this|these|those|its|their|our|his|her|any|each|all|such|non|more|most|as|of|and|or)\s+|[,-]\s*)\b[a-z]{2,}(?:ed|ied)\b(?=\s*(?:[.,;:!?)]|$|(?:by|to|in|from|at|on|for|with|as|the|a|an|its|their|our|and|or|that|which|than|of|into|over|under|during|due|approximately|about|significantly|slightly|mainly|primarily|also|not|no|up|down)\b|[\d¥$€£(]))/i;
// `the number of ...` takes a singular verb even when the following noun is
// plural. This is an evidence-only check and never auto-accepts a correction.
// The noun phrase directly before the verb must itself start with
// "the number of": "Changes in the number of shares outstanding are ..." has
// "changes" as the subject and must not fire (#131).
const NUMBER_OF_AGREEMENT_PATTERN = /(?:^|[,;:(]\s*|\b(?:and|but|while|although|because|that|which|where|when|if|as)\s+)the\s+(?:total\s+)?number\s+of\b([^,.;:!?]{1,260}?)\b(are|were)\b/i;
const SENTENCE_PATTERN = /[^.!?]+(?:[.!?]|$)/g;
export const DETERMINISTIC_GRAMMAR_VERSION = "deterministic-grammar-v1";

export function finiteVerbHeuristic(text) {
  const value = String(text || "");
  return FINITE_VERB_PATTERN.test(value) || REGULAR_PAST_TENSE_PATTERN.test(value);
}

function sentenceSegments(text) {
  return [...String(text || "").matchAll(SENTENCE_PATTERN)]
    .map(match => String(match[0] || "").trim())
    .filter(Boolean);
}

export function detectNumberOfAgreementCandidate(pageText, page) {
  for (const sentence of sentenceSegments(pageText)) {
    const match = sentence.match(NUMBER_OF_AGREEMENT_PATTERN);
    if (!match) continue;
    // Do not mistake a relative-clause verb ("the number of directors who are
    // members" / "the number of shares that are held") for the main predicate.
    // The deterministic candidate is only valid when the first are/were after
    // "number of" is not introduced by who/that/which.
    if (/\b(?:who|that|which|whose|where|when|is|was|has|had|does|will|can)\b/i.test(String(match[1] || ""))) continue;
    // #155: "the number of A and the number of B were" / "the number of A and the
    // average number of B are" は複合主語なので複数形が正しい。
    if (/\band\s+(?:the|its|their|our|his|her|a|an)\b/i.test(String(match[1] || ""))) continue;
    // "Net sales and the number of units sold were" のように and の前が名詞句だけなら
    // 複合主語。and の前に定形動詞がある（別の節の）ときだけ候補にする。
    if (/^and\s/i.test(match[0]) && !finiteVerbHeuristic(sentence.slice(0, match.index))) continue;
    const verb = String(match[2] || "").toLowerCase();
    const replacement = verb === "were" ? "was" : "is";
    return {
      page: Number(page) || null,
      area_hint: "本文",
      category: "grammar",
      issue_scope: "english_proofreading",
      issue_summary: "主語「the number of ...」と動詞の一致を確認",
      severity: "medium",
      quote: sentence,
      suggestion: (() => {
        const offset = Number(match.index || 0) + match[0].lastIndexOf(match[2]);
        return `${sentence.slice(0, offset)}${replacement}${sentence.slice(offset + match[2].length)}`;
      })(),
      reason: "ローカル決定的候補: 「the number of ...」の主語は単数のため、動詞を is/was にする必要がある可能性があります。自動採用せず利用者確認に回します。",
      confidence: 0.99,
      reading_confidence: 0.99,
      evidence_quality: "clear",
      needs_human_review: true,
      decision_state: "needs_review",
      deterministic_check: "subject-verb-agreement:number-of",
      detector_source: DETERMINISTIC_GRAMMAR_VERSION,
    };
  }
  return null;
}

export function buildDeterministicGrammarFindings(pageEntries = []) {
  const findings = [];
  for (const entry of Array.isArray(pageEntries) ? pageEntries : []) {
    const page = Number(entry?.page);
    if (!Number.isInteger(page) || page < 1) continue;
    const candidate = detectNumberOfAgreementCandidate(entry?.text, page);
    if (candidate) findings.push(candidate);
  }
  return findings;
}
export function detectFinitePredicateGap(block = {}) {
  const role = String(block.role || block.type || block.kind || "").toLowerCase();
  if (!["paragraph", "prose"].includes(role)) return null;
  if (block.isHeading || block.isCaption || block.isTableCell) return null;
  const text = String(block.text || "").trim();
  const tokenCount = Number(block.tokenCount ?? text.split(/\s+/).filter(Boolean).length);
  if (tokenCount < 8 || !/[.!?]$/.test(text) || finiteVerbHeuristic(text)) return null;
  return {
    kind: "possible_sentence_fragment",
    state: "review_pending",
    severity: "medium",
    evidence: { page: Number(block.page) || null, block_id: String(block.id || ""), quote: text },
  };
}

export function compareAlignedLists(targetList = {}, referenceList = {}, alignItems) {
  const align = typeof alignItems === "function"
    ? alignItems
    : (targetItems, referenceItems) => referenceItems.map((reference, index) => ({
      target: targetItems[index] || null,
      reference,
      score: targetItems[index] ? 1 : 0,
    }));
  const targetItems = Array.isArray(targetList.items) ? targetList.items : [];
  const referenceItems = Array.isArray(referenceList.items) ? referenceList.items : [];
  const rawPairs = align(targetItems, referenceItems) || [];
  const pairs = Array.isArray(rawPairs) ? rawPairs : (Array.isArray(rawPairs.edges) ? rawPairs.edges : []);
  // alignItems() returns AlignmentEdge records (target_id/reference_ids),
  // while older callers may still return { target, reference } pairs. Normalize
  // both forms so list/table omissions are not silently dropped here.
  return pairs.filter(pair => {
    const hasReference = pair.reference || (Array.isArray(pair.reference_ids) && pair.reference_ids.length);
    const unmatched = pair.relation === "unmatched_reference" || (!pair.target && !pair.target_id);
    return unmatched && hasReference;
  }).map(pair => ({
    kind: "translation_omission",
    state: "review_pending",
    severity: "high",
    evidence: {
      target: { page: Number(targetList.page) || null, block_id: String(targetList.id || "") },
      reference: {
        page: Number(pair.reference?.page ?? pair.reference?.reference_page ?? pair.reference_page) || null,
        block_id: String(pair.reference?.block_id || pair.reference?.id || pair.reference_ids?.[0] || ""),
        quote: String(pair.reference?.quote ?? pair.reference?.text ?? pair.evidence?.reference_quotes?.[0] ?? ""),
      },
      alignment_score: Number(pair.score ?? pair.alignment_score),
    },
  }));
}

export function collectStructuralCandidates({ blocks = [], listComparisons = [] } = {}) {
  const predicateGaps = (Array.isArray(blocks) ? blocks : [])
    .map(detectFinitePredicateGap)
    .filter(Boolean);
  const listGaps = (Array.isArray(listComparisons) ? listComparisons : [])
    .flatMap(comparison => compareAlignedLists(comparison.target, comparison.reference, comparison.alignItems));
  return [...predicateGaps, ...listGaps];
}

function roleOf(block = {}) {
  return String(block?.role || block?.type || block?.kind || "").toLowerCase();
}

function pageOf(block = {}) {
  const page = Number(block?.page);
  return Number.isFinite(page) ? page : null;
}

function itemList(block = {}) {
  if (Array.isArray(block?.items) && block.items.length) return block.items.map((item, index) => ({
    id: String(item?.id || item?.item_id || `${block.id || "B"}-I${index + 1}`),
    text: String(item?.text ?? item?.value ?? item ?? "").trim(),
    page: pageOf(item) ?? pageOf(block),
  })).filter(item => item.text);
  if (!["list", "list-item", "table", "table-row"].includes(roleOf(block))) return [];
  return String(block?.text || "").split(/\r?\n/).map((text, index) => ({
    id: `${block.id || "B"}-L${index + 1}`,
    text: text.trim(),
    page: pageOf(block),
  })).filter(item => item.text);
}

function structuralBlocks(model = {}) {
  return (Array.isArray(model?.blocks) ? model.blocks : []).filter(block =>
    ["list", "list-item", "table", "table-row", "footnote"].includes(roleOf(block))
  );
}

function samePageSupport(targetBlock, referenceBlock) {
  const targetPage = pageOf(targetBlock);
  const referencePage = pageOf(referenceBlock);
  if (targetPage === null || referencePage === null) return { ok: true, score: 0.65, relation: "unknown-page" };
  const distance = Math.abs(targetPage - referencePage);
  // Pagination and table wrapping can move a translated block to a nearby
  // page. Keep this bounded evidence; it never implies acceptance.
  if (distance === 0) return { ok: true, score: 1, relation: "same-page" };
  if (distance <= 3) return { ok: true, score: Math.max(0.55, 0.78 - distance * 0.08), relation: "cross-page" };
  return { ok: false, score: 0, relation: "unmatched" };
}

function blockPairs(targetBlocks, referenceBlocks) {
  const edges = alignItems(targetBlocks, referenceBlocks, { minScore: 0.45 }).edges;
  const pairs = [];
  const usedReferences = new Set();
  for (const edge of edges) {
    if (!edge.target_id || !Array.isArray(edge.reference_ids) || !edge.reference_ids.length) continue;
    const target = targetBlocks.find(block => String(block.id) === String(edge.target_id));
    const reference = referenceBlocks.find(block => String(block.id) === String(edge.reference_ids[0]));
    if (!target || !reference || roleOf(target) !== roleOf(reference)) continue;
    const pageSupport = samePageSupport(target, reference);
    if (!pageSupport.ok) continue;
    usedReferences.add(String(reference.id));
    pairs.push({ target, reference, score: Math.max(Number(edge.score) || 0, pageSupport.score), relation: pageSupport.relation });
  }
  // Cross-language translations often have no lexical overlap.  Same-page,
  // same-role structural order is a bounded fallback, never an acceptance.
  for (const reference of referenceBlocks) {
    if (usedReferences.has(String(reference.id))) continue;
    const target = targetBlocks.find(candidate =>
      roleOf(candidate) === roleOf(reference) &&
      !pairs.some(pair => pair.target === candidate) &&
      samePageSupport(candidate, reference).ok
    );
    if (!target) continue;
    const pageSupport = samePageSupport(target, reference);
    usedReferences.add(String(reference.id));
    pairs.push({ target, reference, score: Math.max(0.7, pageSupport.score), relation: pageSupport.relation });
  }
  return pairs;
}

function listDifferenceCandidates(targetModel = {}, referenceModel = {}) {
  const targetBlocks = structuralBlocks(targetModel);
  const referenceBlocks = structuralBlocks(referenceModel);
  const candidates = [];
  for (const pair of blockPairs(targetBlocks, referenceBlocks)) {
    if (pair.score < 0.65 || !["list", "list-item", "table", "table-row"].includes(roleOf(pair.target))) continue;
    const targetItems = itemList(pair.target);
    const referenceItems = itemList(pair.reference);
    if (!targetItems.length || !referenceItems.length) continue;
    const itemEdges = alignItems(targetItems, referenceItems, { minScore: 0.8 }).edges;
    const matchedReferenceIds = new Set(itemEdges
      .filter(item => item.relation !== "unmatched_reference")
      .flatMap(item => item.reference_ids || [])
      .map(String));
    const unmatchedReferenceItems = itemEdges
      .filter(item => item.relation === "unmatched_reference")
      .map(edge => referenceItems.find(item => edge.reference_ids?.includes(String(item.id))))
      .filter(Boolean);
    // Different languages may produce zero lexical item matches.  In that
    // case, only the count residue is a candidate; equal-length lists are not
    // treated as omissions merely because their text differs.
    const residue = matchedReferenceIds.size
      ? unmatchedReferenceItems
      : (referenceItems.length > targetItems.length ? referenceItems.slice(targetItems.length) : []);
    for (const referenceItem of residue) {
      candidates.push({
        kind: "translation_omission",
        state: "review_pending",
        severity: "high",
        source: "reference-alignment",
        evidence: {
          target: { page: pageOf(pair.target), block_id: String(pair.target.id || ""), quote: String(pair.target.text || "") },
          reference: { page: pageOf(pair.reference), block_id: String(referenceItem.id || pair.reference.id || ""), quote: referenceItem.text },
          relation: pair.relation === "cross-page" ? "cross-page" : "unmatched_reference",
          structural_role: roleOf(pair.target),
          alignment_score: pair.score,
        },
        reasons: ["reference list/table item has no same-page target counterpart"],
      });
    }
  }
  return candidates;
}

/**
 * Run local deterministic checks and return the durable ledger consumed by
 * the conditional review router. Optional layout models enable reference
 * alignment without changing the legacy paragraph/list checks.
 */
export function buildStructuralCandidateLedger({
  target = null,
  reference = null,
  blocks = [],
  listComparisons = [],
  createdAt = "",
} = {}) {
  const candidates = collectStructuralCandidates({ blocks, listComparisons });
  if (target && reference) {
    candidates.push(...listDifferenceCandidates(target, reference));
    const targetBlocks = Array.isArray(target.blocks) ? target.blocks : [];
    const referenceBlocks = Array.isArray(reference.blocks) ? reference.blocks : [];
    const edges = alignItems(targetBlocks, referenceBlocks, { minScore: 0.55 }).edges;
    for (const edge of edges.filter(item => item.relation === "unmatched_reference")) {
      const refBlock = referenceBlocks.find(block => String(block.id) === String(edge.reference_ids?.[0] || ""));
      if (!refBlock || roleOf(refBlock) !== "footnote") continue;
      const page = pageOf(refBlock);
      // A footnote may move after pagination. Only emit an omission when the
      // target has no footnote counterpart at all.
      const targetHasFootnote = targetBlocks.some(block => roleOf(block) === "footnote");
      if (targetHasFootnote) continue;
      candidates.push({
        kind: "translation_omission",
        state: "review_pending",
        severity: "high",
        source: "reference-alignment",
        evidence: {
          target: null,
          reference: { page, block_id: refBlock.id, quote: refBlock.text },
          relation: edge.relation,
          structural_role: "footnote",
          alignment_score: 0.7,
        },
        reasons: ["reference footnote has no same-page target counterpart"],
      });
    }
  }
  return createCandidateLedger(candidates, { createdAt });
}

// ---- 形式を問わない表記・番号の確認 ------------------------------------------------
// どの関数も { summary, quote, suggestion, kind, severity, confidence, reason } を返す。言い切れないものは返さない。

const BRACKET_FAMILIES = [["(（", ")）"], ["[［", "]］"], ["「", "」"], ["『", "』"], ["【", "】"], ["〔", "〕"], ["《", "》"], ["“", "”"]];

function bracketState(text, [opens, closes]) {
  // 位置を保ったまま URL と数値の半開区間だけを読み飛ばす。
  text = text.replace(/https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+|(?:\[\s*[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?\s*\)|\(\s*[+-]?\d+(?:\.\d+)?\s*,\s*[+-]?\d+(?:\.\d+)?\s*\])/gi,
    (s, i) => {
      if (!/^http/i.test(s)) return " ".repeat(s.length);
      // URL の末尾の句読点と、URL の中で対にならない閉じ括弧は、外側の文のもの。
      let end = s.length;
      for (;;) {
        const url = s.slice(0, end), last = url.at(-1), left = { ")": "(", "]": "[" }[last];
        if (left ? url.split(last).length > url.split(left).length : /[.,;:!?']/.test(last)) end--; else break;
      }
      return "x".repeat(end) + s.slice(end);
    });
  const open = [], stray = [];
  for (let i = 0; i < text.length; i++) {
    if (opens.includes(text[i])) open.push(i);
    else if (closes.includes(text[i])) {
      if (open.length) open.pop();
      // 「1)」「a)」「ア）」のような箇条書きの番号と、顔文字などの単独の閉じ括弧は対象にしない。
      else if (!/(?:^|[\s、。,;・])(?:[0-9０-９]{1,3}|[A-Za-zａ-ｚＡ-Ｚ]|[ivxIVX]{1,4}|[ア-ンあ-ん①-⑳※*注])$/.test(text.slice(0, i)) && /[^\s:;]$/.test(text.slice(0, i))) stray.push(i);
    }
  }
  return { open, stray };
}

export function findUnbalancedBrackets(text, { context = "" } = {}) {
  const source = String(text || ""), out = [];
  for (const family of BRACKET_FAMILIES) {
    const { open, stray } = bracketState(source, family);
    if (!open.length && !stray.length) continue;
    // 紙面の都合で段落が分かれただけのときは、ページ全体では対応が取れている。
    if (context) { const whole = bracketState(context, family); if (!whole.open.length && !whole.stray.length) continue; }
    const at = open[0] ?? stray[0], missing = open.length ? family[1] : family[0];
    const mark = source[at], partner = missing[family[open.length ? 0 : 1].indexOf(mark)] || missing[0];
    out.push({
      summary: open.length ? `括弧「${mark}」が閉じられていません` : `閉じ括弧「${mark}」に対応する開き括弧がありません`,
      quote: source.slice(Math.max(0, at - 30), at + 50).split("\n").find(line => line.includes(mark)) || source.slice(at, at + 40),
      suggestion: `「${partner}」を補うか、余分な「${mark}」を消す`, kind: "action", severity: "low", confidence: 0.85, reason: "同じ段落の中で、括弧の開きと閉じの数が合いません。",
    });
  }
  return out;
}

const REPEAT_ALLOWED = /^(?:had|that|very|bye|so|no|now|ha|blah|bora|pago|out|more|many|long|her|there)$/i;
export function findRepeatedWords(text) {
  const source = String(text || ""), out = [];
  const add = (index, length, fixed) => {
    const start = Math.max(0, source.lastIndexOf("\n", index) + 1, index - 30), next = source.indexOf("\n", index + length), end = Math.min(next < 0 ? source.length : next, index + length + 30);
    const quote = source.slice(start, end), raw = source.slice(index, index + length);
    if (out.some(item => item.quote === quote)) return;
    out.push({ summary: `同じ語が続いています（${raw}）`, quote, suggestion: source.slice(start, index) + fixed + source.slice(index + length, end), kind: "replacement", severity: "medium", confidence: 0.95, reason: "同じ語が続けて書かれています。消し忘れの可能性があります。" });
  };
  for (const m of source.matchAll(/\b([A-Za-z]{1,20})[ \n]+\1\b(?![-'’])/gi)) {
    const [first, second] = m[0].split(/\s+/);
    // Duran Duran のような固有名と、記号としての1文字は除く。
    if (/^in$/i.test(first) && /\b(?:log|sign|check|fill|opt|step|hand|turn|join|move|come|plug|drop|take|put|call|send|clock|walk)\s+$/i.test(source.slice(0, m.index))) continue;
    if (REPEAT_ALLOWED.test(first) || (/^[A-Z]/.test(second)) || (first.length === 1 && !/^a$/i.test(first)) || /[-'’]$/.test(source.slice(0, m.index))) continue;
    add(m.index, m[0].length, first);
  }
  for (const m of source.matchAll(/をを|(?:がが|にに|でで|(?<!も)のの)(?=[一-龠ァ-ヶ0-9０-９、])|(?:ました|します|である|という|について|において|により|として)(?=(ました|します|である|という|について|において|により|として))|、、|(?<!。)。。(?!。)/g)) {
    if (m[1]) { if (!source.startsWith(m[0], m.index + m[0].length)) continue; add(m.index, m[0].length * 2, m[0]); } else add(m.index, m[0].length, m[0].slice(0, m[0].length / 2));
  }
  return out;
}

const VARIANT_GROUPS = [
  ["打ち合わせ", "打合せ", "打合わせ", "打ち合せ"], ["問い合わせ", "問合せ", "問合わせ", "問い合せ"], ["見積もり", "見積り"], ["売り上げ", "売上げ"], ["引き渡し", "引渡し"], ["取り扱い", "取扱い"],
  ["お客様", "お客さま"], ["子ども", "子供"], ["ウェブサイト", "ウエブサイト", "Webサイト", "WEBサイト"], ["申し込み", "申込み"], ["受け付け", "受付け"], ["組み合わせ", "組合せ", "組み合せ"],
  ["organization", "organisation"], ["color", "colour"], ["center", "centre"], ["labor", "labour"], ["e-mail", "email"], ["program", "programme"], ["fulfill", "fulfil"], ["judgment", "judgement"], ["recognize", "recognise"], ["utilize", "utilise"], ["analyze", "analyse"],
];
const bodyText = unit => String(unit.checkText ?? unit.plainText ?? "");
const blockWith = (unit, needle) => (unit.blocks || []).find(block => !block.running && String(block.text || "").includes(needle)) || null;
function snippet(text, index, length) {
  const start = Math.max(0, text.lastIndexOf("\n", index) + 1, index - 16), next = text.indexOf("\n", index), end = Math.min(next < 0 ? text.length : next, index + length + 16);
  return text.slice(start, end).trim();
}
export function findSpellingVariants(units = []) {
  const contexts = new Map(), out = [];
  const record = (word, unit, index, length, context = "") => {
    if (unit.wrappedHyphens?.some(pair => pair.start < index + length && pair.end > index)) return;
    if (!contexts.has(context)) contexts.set(context, new Map());
    const uses = contexts.get(context);
    const entry = uses.get(word) || { count: 0, unit, index, length };
    entry.count++;
    uses.set(word, entry);
  };
  for (const unit of units) {
    const text = bodyText(unit);
    for (const m of text.matchAll(/[ァ-ヶー]{3,}/g)) record(m[0], unit, m.index, m[0].length,
      text.slice(m.index + m[0].length).match(/^(?:株式会社|有限会社|合同会社|社|銀行|大学|研究所|製作所)/)?.[0]);
    for (const group of VARIANT_GROUPS) for (const word of group) {
      const latin = /^[a-z-]+$/.test(word);
      for (const m of text.matchAll(latin ? new RegExp(`(?<![\\w@.-])${word}s?(?![\\w@-]|\\.[a-z])`, "gi") : new RegExp(word, "g"))) {
        let context = "";
        if (latin && /^[A-Z]/.test(m[0])) {
          const prefix = text.slice(0, m.index).match(/\b[A-Z][a-z]+[ \t]+$/)?.[0].trim();
          const suffix = text.slice(m.index + m[0].length).match(/^[ \t]+[A-Z][a-z]+\b/)?.[0].trim();
          // 主要語がすべて大文字始まりの行は見出し。固有名の証拠にしない。
          const line = text.slice(text.lastIndexOf("\n", m.index) + 1, (text.indexOf("\n", m.index) + 1 || text.length + 1) - 1);
          const heading = !/(?<![A-Za-z])[a-z][A-Za-z]{3,}/.test(line);
          if (!heading && (suffix || (prefix && !/^(The|A|An)$/.test(prefix)))) context = (prefix || "") + "|" + (suffix || "");
        }
        record(word, unit, m.index, m[0].length, context);
      }
    }
  }
  const report = (uses, words) => {
    const used = words.filter(word => uses.has(word)).sort((a, b) => uses.get(b).count - uses.get(a).count);
    if (used.length < 2) return;
    const [main, ...others] = used;
    for (const word of others) {
      const { unit, index, length, count } = uses.get(word), text = bodyText(unit);
      out.push({ unit, block: blockWith(unit, text.slice(index, index + length)), summary: `表記がそろっていません（「${main}」と「${word}」）`, quote: snippet(text, index, length), suggestion: `「${main}」か「${word}」のどちらかにそろえる`, kind: "action", severity: "low", confidence: 0.8, reason: `この文書では「${main}」が${uses.get(main).count}回、「${word}」が${count}回使われています。` });
    }
  };
  for (const uses of contexts.values()) {
    for (const group of VARIANT_GROUPS) report(uses, group);
    for (const word of [...uses.keys()]) if (/^[ァ-ヶー]+[^ー]$/.test(word) && word.length >= 3 && uses.has(`${word}ー`)) report(uses, [word, `${word}ー`]);
  }
  return out;
}

const KANJI_VALUE = { 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function numeralValue(text) {
  const value = String(text).normalize("NFKC");
  if (/^\d+$/.test(value)) return Number(value);
  let total = 0, digit = 0;
  for (const ch of value) {
    if (ch === "百" || ch === "十") { total += (digit || 1) * (ch === "百" ? 100 : 10); digit = 0; } else if (ch in KANJI_VALUE) digit = digit * 10 + KANJI_VALUE[ch]; else return NaN;
  }
  return total + digit;
}
const CAPTION_KINDS = [
  { name: "図表", pattern: "図表", foreign: false }, { name: "図", pattern: "(?<!地|線|織|海|星|系|絵|縮|略|意|(?<!場)合|指|企|構|天気|平面|断面|立面|側面|正面|設計|配置|位置|展開|構内|案内|全体|概念)図(?!表)", foreign: false }, { name: "表", pattern: "(?<![図別一代発公年月裏])表", foreign: false }, { name: "別紙", pattern: "別紙", foreign: false }, { name: "別表", pattern: "別表", foreign: false }, { name: "付録", pattern: "付録", foreign: false },
  { name: "Figure ", pattern: "\\b(?:Figure|Fig\\.)", foreign: true }, { name: "Table ", pattern: "\\bTable", foreign: true }, { name: "Appendix ", pattern: "\\bAppendix", foreign: true }, { name: "Exhibit ", pattern: "\\bExhibit", foreign: true }, { name: "Note ", pattern: "\\bNote", foreign: true }, { name: "注記", pattern: "注記", foreign: false },
];
/** 図表・別紙・条・注記の番号について、参照先が無いものと、番号の飛びを見つける。units は確認する範囲、allUnits は文書全体。 */
export function findNumberingIssues(units = [], allUnits = units) {
  const out = [], allowed = new Set(units), linesOf = unit => bodyText(unit).split("\n");
  const push = (unit, needle, item) => out.push({ unit, block: blockWith(unit, needle), kind: "action", confidence: 0.75, ...item });
  const gaps = (found, label, suffix = "") => {
    const numbers = [...found.keys()].sort((a, b) => a - b);
    // 1から続く番号の途中が1つか2つだけ抜けているときに限る。
    if (numbers.length < 3 || numbers[0] !== 1) return;
    const missing = [];
    for (let n = 1; n < numbers[numbers.length - 1]; n++) if (!found.has(n)) missing.push(n);
    if (!missing.length || missing.length > 2) return;
    for (const n of missing) {
      const next = found.get(numbers.find(value => value > n));
      if (allowed.has(next.unit)) push(next.unit, next.line, { summary: `${label}${n}${suffix}が見当たりません（番号が飛んでいます）`, quote: next.line.trim().slice(0, 120), suggestion: "番号が正しいか、抜けている項目がないか確かめる", severity: "low", reason: `${label}${n - 1}${suffix}の次が${label}${numbers.find(value => value > n)}${suffix}になっています。` });
    }
  };
  for (const kind of CAPTION_KINDS) {
    const caption = new RegExp(`^\\s*[（(【\\[<＜]?\\s*${kind.pattern}\\s*([0-9０-９]{1,2})(?![0-9０-９.．\\-－‐])\\s*(?:[:：.．、】\\])）>＞　\\s]|$)`, kind.foreign ? "i" : "");
    const found = new Map();
    for (const unit of allUnits) for (const line of linesOf(unit)) {
      const m = line.match(caption);
      if (!m || line.trim().length > 90 || /[。]$|(?:に示|を参照|のとおり|は、)/.test(line) || (kind.foreign && /^\s*\S+\s*\d+\s+(?:shows?|presents?|is|are|illustrates?|describes?)\b/i.test(line))) continue;
      const n = numeralValue(m[1]);
      if (!found.has(n)) found.set(n, { unit, line });
    }
    if (!found.size) continue;
    gaps(found, kind.name);
    const reported = new Set(), max = Math.max(...found.keys());
    if (!found.has(1) || found.size < Math.max(1, max - 2)) continue;
    const reference = new RegExp(`${kind.pattern}\\s*([0-9０-９]{1,2})(?![0-9０-９.．\\-－‐年月日%％])`, kind.foreign ? "g" : "g");
    for (const unit of units) for (const line of linesOf(unit)) for (const m of line.matchAll(reference)) {
      const n = numeralValue(m[1]);
      if (found.has(n) || reported.has(n) || n === 0 || /(?:同社|他社|資料|報告書|白書|規程|規則|契約書)の?$/.test(line.slice(0, m.index))) continue;
      reported.add(n);
      push(unit, m[0], { summary: `「${m[0].trim()}」が文書の中に見当たりません`, quote: snippet(line, m.index, m[0].length) || line.trim(), suggestion: "参照先の番号を確かめる", severity: "medium", reason: `本文で参照していますが、${kind.name.trim()}の見出しは${[...found.keys()].sort((a, b) => a - b).join("・")}だけです。` });
    }
  }
  // 条番号
  const articles = new Map(), numeral = "[0-9０-９〇一二三四五六七八九十百]{1,5}";
  for (const unit of allUnits) for (const line of linesOf(unit)) {
    const m = line.match(new RegExp(`^\\s*第\\s*(${numeral})\\s*条(?!の[0-9０-９〇一二三四五六七八九十])\\s*(?:[（(【　\\s]|$)`));
    if (m && !articles.has(numeralValue(m[1]))) articles.set(numeralValue(m[1]), { unit, line });
  }
  const text = allUnits.map(bodyText).join("\n");
  if (articles.size >= 3 && articles.has(1)) {
    if (!/第[^\n]{1,12}条(?:から|及び|[~〜～、・]|まで)[^\n]{0,20}削除/.test(text)) gaps(articles, "第", "条");
    const reported = new Set(), max = Math.max(...articles.keys());
    for (const unit of units) for (const line of linesOf(unit)) for (const m of line.matchAll(new RegExp(`第\\s*(${numeral})\\s*条`, "g"))) {
      const n = numeralValue(m[1]), before = line.slice(0, m.index);
      // 法令やほかの契約の条番号（会社法第362条、同法第3条、施行規則第5条）は対象外。
      if (articles.has(n) || reported.has(n) || !(n > 0) || n <= max || /(?:借地借家|法|令|則|規程|規約|規則|条例|契約|契約書|約款|定款|要領|同|」|』|[)）])\s*上?の?\s*$/.test(before) || /(?:法|令|則|規程|条例|約款)[^。]{0,30}$/.test(before)) continue;
      reported.add(n);
      push(unit, m[0], { summary: `「${m[0]}」が文書の中に見当たりません`, quote: snippet(line, m.index, m[0].length), suggestion: "参照先の条番号を確かめる", severity: "medium", reason: `この文書の条は第1条から第${max}条までです。` });
    }
  }
  // 「1.」「2.」の大見出し
  const headings = new Map();
  for (const unit of allUnits) for (const block of unit.blocks || []) {
    const m = !block.running && block.type === "heading" ? String(block.text).normalize("NFKC").match(/^(\d{1,2})\.\s*(?=\D)/) : null;
    if (m && !headings.has(Number(m[1]))) headings.set(Number(m[1]), { unit, line: block.text });
  }
  const largest = Math.max(0, ...headings.keys());
  if ([...Array(largest).keys()].every(i => headings.has(i + 1) || !new RegExp(`(?:^|\\n)\\s*${i + 1}\\s*[.．]`).test(text.normalize("NFKC")))) gaps(headings, "見出し ");
  return out;
}
