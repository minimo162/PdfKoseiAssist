// AI の指摘を一覧へ出す前の検算。人がすぐ分かる誤指摘（同じ値どうしの「不一致」、PDFの文字抽出で消えたハイフン）を落とす。
// 規則は、実際の決算短信で出た誤指摘と、落としてはいけない本物の指摘の両方で固定してある（tools/Test-SelfCheck.mjs ほか）。

export function normalizeHyphenationComparisonText(value) {
  // 畳むのは空白とハイフンだけ。小数点・桁区切り・括弧（負数）は数値の意味を持つので残し、
  // 数字の直前の負号は符号として残す（125%⇔12.5%、1,234⇔(1,234)、−5.2%⇔5.2% を同一視しない, #151）。
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(^|[^\p{L}\p{N}])[\-‐‑‒–—−](?=\d)/gu, "$1~")
    .replace(/[\s\u00a0\u00ad\-‐‑‒–—−]/g, "")
    .replace(/["'“”‘’]/g, "");
}
/**
 * 「ハイフン・空白の有無だけ」の表記ゆれ指摘か。
 *
 * ⚠️ **PDFのテキスト層にハイフンが入っていないことがある。**
 *    実測（マツダ 決算短信 2026-05-12・2026-08-08）: 画面には Short-term と出ているのに、
 *    pdfjs が返す文字列は `Shortterm`。`available-for-sale` は `availableforsale`、
 *    `CX-5` は同じ文書内で `CX 5` と `CX‑5`（U+2011）が混在していた。
 *    生の pdfjs 出力の時点でこうなっているので、こちらの再構成の問題ではない。
 *
 *    その結果、**抽出した文字の上でだけ表記が割れて見える**。モデルは正しく
 *    「割れている」と報告するが、利用者がPDFを開けばハイフンは揃って見える。
 *    実測55件中6件がこれだった。「PDFを見れば合っているのに間違った指摘が出る」
 *    のは、道具としていちばん信用を落とす壊れ方である。
 *
 * ⚠️ **こちらはハイフンの有無を確かめられない。** 確かめられないことは報告しない。
 *    消さずに「体裁」として畳む（検算が誤ることもあるため。§34 と同じ扱い）。
 *
 * 判定: 理由文が挙げている表記が、ハイフンと空白を取り除くと同じになるか。
 *    「Noncontrolling」⇔「Non controlling」 → noncontrolling  → 該当
 *    「Shortterm」⇔「short term」           → shortterm       → 該当
 *    「収益」⇔「売上」                       → 別語            → 該当しない
 */
function citedFormsInReason(text) {
  return [...String(text || "").matchAll(/[「『]([^」』]{2,60})[」』]/g)]
    .map(m => m[1].trim()).filter(Boolean);
}
export function isHyphenSpaceOnlyVariantClaim(f) {
  const body = [f?.reason, f?.issueSummary].map(v => String(v || "")).join(" ");
  // ハイフンや空白の話だと言っていないものは対象外（別の理由で同じ形が並ぶことがある）
  // 「連結」は会計用語（連結売上高など）として理由文の大半に現れるため、語の連結を
  // 述べる「連結され/連結して」だけを手がかりにする（#151）。
  if (!/(ハイフン|hyphen|空白|スペース|space|連結され|連結して|つなが|分かれ)/i.test(body)) return false;
  const forms = [...new Set(citedFormsInReason(body))];
  if (forms.length < 2) return false;
  const entries = forms.map(form => ({ form, key: normalizeHyphenationComparisonText(form) }))
    .filter(entry => entry.key.length >= 3);
  // 後方一致は「Mazda EZ‑60 ⇔ EZ 60」のような空白区切りの接頭語の有無だけを許す。
  // non-current ⇔ current、1,234,567 ⇔ 234,567 のように語の途中から一致するものは別語（#151）。
  const trailingWordKeys = form => {
    const words = String(form).trim().split(/[\s\u00a0\u3000]+/).filter(Boolean);
    return words.slice(1).map((_, i) => normalizeHyphenationComparisonText(words.slice(i + 1).join(" ")));
  };
  const same = (a, b) => {
    if (a.key === b.key) return true;
    const [longer, shorter] = a.key.length > b.key.length ? [a, b] : [b, a];
    return trailingWordKeys(longer.form).includes(shorter.key);
  };
  for (let i = 0; i < entries.length; i++)
    for (let j = i + 1; j < entries.length; j++)
      if (same(entries[i], entries[j])) return true;
  return false;
}
export function isLikelyLineEndHyphenFalsePositive(f) {
  const quote = String(f?.quote || "");
  const suggestion = String(f?.suggestion || "");
  if (!quote || !suggestion) return false;
  const qNorm = normalizeHyphenationComparisonText(quote);
  const sNorm = normalizeHyphenationComparisonText(suggestion);
  if (!qNorm || !sNorm || qNorm !== sNorm || quote === suggestion) return false;
  const text = [f.issueSummary, f.reason, f.category, f.suggestion, f.quote]
    .map(v => String(v || "").toLowerCase())
    .join(" ");
  const mentionsHyphenation = /(ハイフン|hyphen|改行|折り返し|行末|line\s*break|line-end|line end|linebreak|連結され|連結して|つなが|スペース|space|joined|concat|compound|複合語|固有名詞|地名|proper noun)/i.test(text);
  const knownFalsePattern = /(north\s+rhine\s*westphalia|north\s+rhinewestphalia|rhinewestphalia|plando|plando-check-act|availableforsale|available-forsale)/i.test(text);
  return mentionsHyphenation || knownFalsePattern;
}

/**
 * 数値を守る関門（finding-quality.mjs）が危ない案と差し替えた、作り直しを頼む内部向けの定型文を、画面とレポートへ出さない。
 * 安全な修正案は無いので空にし、案が無い理由だけを利用者の言葉で添える。
 */
const INTERNAL_SUGGESTION = /修正(?:した)?案を(?:作り直|再生成|再作成)して|安全な再生成を依頼/;
export const HIDDEN_SUGGESTION_NOTE = "（自動の修正案は、原文の数値・日付と合わなかったため表示していません。）";
export function withoutInternalSuggestion(finding) {
  if (!INTERNAL_SUGGESTION.test(String(finding?.suggestion || ""))) return finding;
  const reason = String(finding.reason || "");
  return { ...finding, suggestion: "", suggestion_kind: "", needs_human_review: true, reason: reason.includes(HIDDEN_SUGGESTION_NOTE) ? reason : reason + HIDDEN_SUGGESTION_NOTE };
}

/** 修正案は、そのまま貼れる文か、人がすることか。文末が日本語なら、英文へは貼れない。 */
export function suggestionKind(s) {
  const t = String(s || "").trim();
  if (!t) return "";
  return /[ぁ-んァ-ヶー一-龯][。．、）」』\s]*$/.test(t) ? "action" : "replacement";
}

const SCALE_WORDS = [
  [/^\s*(?:兆|trillion)/i, 12], [/^\s*(?:億|oku)/i, 8], [/^\s*(?:百万|million)/i, 6],
  [/^\s*(?:万)/i, 4], [/^\s*(?:千|thousand)/i, 3],
];
// ⚠️ **ページ番号を数値として数えてはいけない。** 「P.1では55.64だが、P.19では55.64」
//    の 1 と 19 が混ざるせいで、**同じ値どうしの矛盾を見逃していた**
//    （実測 2026-08-08・マツダ短信で4件。捕まえたのは1件だけだった）。
const stripPageRefs = (t) => String(t || "")
  .replace(/P\s*[.．]\s*\d{1,4}/g, " ")                 // P.19
  // ⚠️ 年度も落とす。FY2026 の 2026 が値として数えられ、
  //    ページ番号を落としてもまだ見逃していた（実測 2026-08-08）。
  .replace(/FY\s*\d{2,4}/gi, " ")                    // FY2026
  // ⚠️ 会計期・日付も、年だけ落とすと生き残った月日が値として数えられる。
  //    「2026年3月期」から「2026年」だけ削ると「3月期」の 3 が残り、
  //    35,086 vs 35,086 の同値検出が Set サイズ2に化けて素通りしていた
  //    （実測 2026-08-18・利用者の実レポートでP.15/P.10の同値誤指摘を検出できず）。
  //    year+month(+day) を先に丸ごと落としてから、単独の年・月日パターンを落とす。
  .replace(/\d{4}年\d{1,2}月\d{1,2}日/g, " ")           // 2026年3月31日
  .replace(/\d{4}年\d{1,2}月期?/g, " ")                 // 2026年3月期 / 2026年3月
  .replace(/第\s*\d+\s*四半期/g, " ")                   // 第1四半期
  .replace(/\d{1,2}月\d{1,2}日/g, " ")                  // 3月31日
  .replace(/\d{1,2}月期/g, " ")                         // 3月期
  .replace(/\d{4}年/g, " ")                         // 2026年（上のどれにも当たらなかった残り）
  .replace(/(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*\d{4}/gi, " ");   // March 31, 2026
// 数字の直後にある単位語・%記号を見て「指数」と「%接尾辞」をまとめて判定する。
// sameNumbers と extractSignedNumberTokens が別々に同じ判定を持つと、
// 片方だけ直し忘れて食い違う（%対応で実際に踏みかけた）ので1か所にまとめる。
const numericSuffixAfter = (src, endIndex) => {
  const after = src.slice(endIndex, endIndex + 8);
  let exp = 0;
  for (const [wre, e] of SCALE_WORDS) { if (wre.test(after)) { exp = e; break; } }
  // ⚠️ % は SCALE_WORDS と同じ「数字の直後」ルールで見る。`12.5%` と `12.5` は
  //    比率と実数で意味が違うので同一トークンにしてはいけない。
  //    ここを緩めると「12.5%と書くべきところを12.5と書いた」という
  //    本物の誤りを握りつぶす。
  const pct = /^\s*[%％]/.test(after) ? "p" : "";
  return { exp, pct };
};
export const sameNumbers = (text) => {
  const src = stripPageRefs(text);
  const out = [];
  const re = /([0-9][0-9,]*(?:\.[0-9]+)?)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const { exp, pct } = numericSuffixAfter(src, m.index + m[0].length);
    const base = m[1].replace(/,/g, "").replace(/\.0+$/, "");
    out.push(base + "e" + exp + pct);
  }
  if (out.length < 2) return false;
  return new Set(out).size === 1;
};
/**
 * 修正案は **貼れる置き換え文** か、**人がやること** か。
 *
 * 実測（2026-08-08・4本のrun・修正案235件）:
 *   整合性モードの69件は **貼れる英文が0件** だった。
 *     「3,860と3,680のどちらが正しいか確認する」
 *   これは不具合ではない。どちらが正かはモデルには決められないからである。
 *   問題は、決められないものを `原文 → 修正案` の対で並べ、
 *   **英文PDFに貼れるかのように見せている表示側** にある。
 *   日本語の指示文をそのまま英文に貼る事故が起きる。
 *   校正モード94件では58件が貼れる英文なので、対の表示はそちらでは正しい。
 *
 * 見分け方は **末尾が日本語かどうか** だけ。英文書類に貼る文が日本語で終わることはない。
 *   ⚠️ 「日本語が混じっているか」で見てはいけない。
 *      `The annual maintenance cost ... is 48百万 thousand yen.` は
 *      誤りをそのまま含んだ **置き換え文** であって指示文ではない。
 *      実測235件中、この規則が取り違えたものは無い。
 */
/**
 * 桁だけ違って、実は同じ量を並べていないか。
 *
 * 実測 2026-08-08（マツダ短信）: 「P.5では Net sales 4,918.2、P.1の 4,918,172 と
 * すべて異なる」。**同じ額を十億円と百万円で書いているだけ**で、食い違いではない。
 * 3件あった。
 *
 * ⚠️ 桁列が**同じ**ものはここで拾わない。`48` と `48百万` は
 *    「48千円 vs 48百万円」という**本物の誤り**で、単位まで見る sameNumbers の担当。
 *    ここは「桁列が違うのに、丸めると一致する」ものだけを見る。
 * ⚠️ 落とさない。印を付けるだけ。丸めの一致は偶然も起こる。
 */
/**
 * quote と reference_quote の数値列そのものを比べる。
 *
 * 実測 2026-08-18（利用者の実レポート）: reason に数値が書かれず
 * 「対象原文と比較資料で数値が一致していません」としか言わない number_mismatch が、
 * quote/reference_quote を見ると数値列は完全に一致していた（表側の桁ズレ誤指摘）。
 * reason 側の sameNumbers では拾えないので、quote と reference_quote 自体を
 * 独立に検算する。
 *
 *   - `Average number of shares ... 630,263 630,626` vs
 *     `普通株式の期中平均株式数 (千株) 630,263 630,626` → 一致 → suspect
 *   - `Gain on sales of investment securities 235` vs
 *     `投資有価証券売却益 － 235` → 「－」はゼロを表す全角ダッシュで、数字とは
 *     空白1つを挟んで離れたセルにいる。△▲と違ってダッシュ類は「数字に直接
 *     隣接する場合だけ符号」というルールなので、空白を挟むこの「－」は符号として
 *     拾わない → 235 のみ一致 → suspect
 *
 * 英語版の負数表記 `(37,812)` と日本語版の `△37,812` は同じ値なので、
 * 符号を正規化してから比較する（そうしないと本物の慣行差を不一致と誤判定する）。
 *   - `Dividends paid (37,812) (37,812)` vs `剰余金の配当 △37,812 △37,812` → 一致 → suspect
 *   - `(37,812)` vs `△37,813` は符号を揃えても値が違うので不一致のまま残す。
 *
 * ⚠️ 単位語は数字の直後にあるものだけ見る（sameNumbers と同じ規則）。
 *    `48` と `48百万` は指数が 0 と 6 で食い違うので一致にしない。
 *    ここを緩めると「48千円 vs 48百万円」という本物の誤りを握りつぶす。
 * 列（出現順）が完全一致する場合だけ suspect にする。片方にだけ余分な数値がある場合は
 * 抑制しない（保守的に）。
 */
export const extractSignedNumberTokens = (text) => {
  // 全角数字・全角カンマ・全角括弧などを先にASCII相当へ寄せる。実測 2026-08-18:
  // 全角数字「１，２３４」は下の正規表現が \d（ASCII限定）のため素通りしてしまい
  // 拾えなかった。NFKCは （）→() ／ － → - ／ ０-９ → 0-9 のように見た目が同じ文字を
  // 統一するだけなので、符号の設計判断（△▲は数字との間に空白1つまで許容／
  // ダッシュ類「－-−」は数字に直接隣接する場合だけ符号）には影響しない
  // （△▲はNFKCでも変化しない全角記号であり、ダッシュ類は正規化後も
  //  「直接隣接のみ」という判定ロジック自体を通すため）。
  const src = String(text || "").normalize("NFKC");
  // 符号は △▲ だけ数字との間に空白1つまで許容する。実測 2026-08-18:
  // 「△ 37,812」のように全角三角と数字の間に空白が入る書式があり、これを
  // 拾わないと本物の符号違いを見逃す。一方、全角ダッシュ「－」・半角ハイフン
  // 「-」・マイナス記号「−」は「投資有価証券売却益 － 235」のようにゼロを
  // 表す独立したセルとして数字と離れて置かれることがあるため、空白を挟んだ
  // 「－ 235」を負符号と解釈してはいけない。そのためダッシュ類は数字に
  // 直接隣接する場合だけ符号として扱う（△▲とは空白許容ルールをあえて分けている）。
  const re = /(?:[△▲]\s?|[＋+－\-−])?[（(]?\d[\d,]*(?:\.\d+)?[）)]?/g;
  const out = [];
  let m;
  while ((m = re.exec(src)) !== null) {
    const raw = m[0];
    const signNegative = /^[△▲]\s?[（(]?\d/.test(raw) || /^[－\-−][（(]?\d/.test(raw);
    const positive = /^[＋+][（(]?\d/.test(raw);
    // 括弧は「閉じ括弧の位置」まで見て初めて負数と判定する。
    // 開き括弧の有無だけで判定すると、実際には数字の直後で閉じていない
    // 「(」（脚注番号・箇条書きの断片など）まで負数にしてしまう。
    let parenNegative = false;
    if (/^[（(]/.test(raw)) {
      if (/[）)]$/.test(raw)) {
        parenNegative = true; // 例: (37,812) — トークン内で閉じている
      } else {
        // 例: (1,234 million) — 単位語をはさんで少し先に閉じ括弧がある。
        // 次の数字・改行に達する前に閉じ括弧が現れるかだけを、単位語1つ分
        // 程度の短い範囲で見る（無関係な "(" を巻き込まないため）。
        // `(千株)` のように括弧の中に数字が無い単位注記は、そもそも
        // `\d` がここで一致しないのでこの分岐に入らない。
        const tail = src.slice(m.index + raw.length, m.index + raw.length + 12);
        const cut = tail.search(/[0-9\n]/);
        const window = cut === -1 ? tail : tail.slice(0, cut);
        parenNegative = /[）)]/.test(window);
      }
      // ⚠️ 脚注・箇条書き番号 `(1)` を負数と誤認しない設計判断。実測 2026-08-18:
      //    `注(1) の値は 500` が `["-1e0","500e0"]` になってしまい、`(1)` という
      //    識別子を負数扱いしていた。桁区切り・小数点を含まない1〜2桁の括弧内数字は
      //    脚注番号や箇条書き番号である可能性が高いため負数と見なさない。
      //    ただし本物の1桁の負数 `(5)` （例: 前期比の減少数）もあり得るため、
      //    見た目だけでは本当は判別できない。numericColumnsMatch は列数の完全一致を
      //    要求する厳しい条件なので、ここで負数と見なす／見なさないを取り違えた実害は
      //    小さい。取り違えたときに「本物の誤りを見逃す」側（誤って符号を負数と解釈し、
      //    自己点検が誤ってsuspect抑制してしまう側）より、「見逃さない」側
      //    （抑制しない＝負数と見なさない）に倒すほうが安全なので、桁区切り・
      //    小数点の無い1〜2桁はここで負数判定から除外する。
      if (parenNegative) {
        const innerDigits = raw.replace(/[^0-9]/g, "");
        if (innerDigits.length <= 2 && !/[,.]/.test(raw)) parenNegative = false;
      }
    }
    const negative = signNegative || parenNegative;
    const digits = raw.replace(/[^0-9.]/g, "");
    if (!digits) continue;
    const { exp, pct } = numericSuffixAfter(src, m.index + raw.length);
    const base = digits.replace(/\.0+$/, "");
    out.push((negative && !positive ? "-" : "") + base + "e" + exp + pct);
  }
  return out;
};
export const numericColumnsMatch = (quote, referenceQuote) => {
  const a = extractSignedNumberTokens(quote);
  const b = extractSignedNumberTokens(referenceQuote);
  if (!a.length || !b.length || a.length !== b.length) return false;
  return a.every((v, i) => v === b[i]);
};
