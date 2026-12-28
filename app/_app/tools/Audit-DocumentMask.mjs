// Audit-DocumentMask.mjs — 実物のPDFで、製品のマスカーが何を伏せ損ねるかを見る。
//
//   node tools/Audit-DocumentMask.mjs docs/benchmarks/real/shionogi_160th_en.pdf
//   node tools/Audit-DocumentMask.mjs <pdf> --lang ja      … 日本語文書として通す
//   node tools/Audit-DocumentMask.mjs <pdf> --show 40      … 事例の表示件数
//
// なぜ要るか（2026-08-05 実測）:
//   合成フィクスチャ（docs/benchmarks/fixtures/）は「日英で数値を必ず揃える」ように
//   作ってあるので素直すぎる。実物の有価証券報告書（167p）で整合性レビューを回したら、
//   1本目のセクションで
//     「数値を伏せきれませんでした（43件: partial-mask@452913, unmasked-number@28613 …）」
//   となり、verify() が設計どおり**送信を中止**した。つまり実物では**1指摘も出ない**。
//   Test-FixtureTextLayer.mjs は同じ検査をフィクスチャに対してやるが、
//   実物は gold が無いので通せない。この道具は gold を要求せず、
//   **伏せ損ねの現物を前後の文脈つきで並べる**ことだけをする。
//
// 出力は「型ごとの件数」と「実例」。仕様（docs/plan/NUMBER_MASKING_SPEC.md）に
// 規則を足すときは、必ずここに出た現物を根拠にすること。
//
// 製品と同じモジュールをヘッドレスブラウザで実行する。

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, basename, resolve } from "node:path";
import {
  runHeadlessPdfPage, sha256File, sha256Text, writeJsonAtomic,
  NATIVE_PDF_SCHEMA, NATIVE_PDF_VERSION, TEXT_RECONSTRUCTION_VERSION, EXTRACT_TEXT_SEPARATOR,
} from "./pdfjs-headless-runner.mjs";
import { Masker, maskSidecarByRole, verify } from "../js/number-mask.mjs";
import { reconstructTextContentByVisualLines, reconstructTextContentDetailed, marginaliaSignatureKeys, marginaliaScanPageNumbers, collectRepeatedMarginaliaSignatures, applyRepeatedMarginaliaSignatures, serializeLayoutBlocksForPrompt, LAYOUT_TEXT_RECONSTRUCTION_VERSION } from "../js/pdf-text-reconstruct.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");

const argv = process.argv.slice(2);
const pdfArg = argv.find(a => !a.startsWith("--"));
const lang = (argv[argv.indexOf("--lang") + 1] && argv.includes("--lang")) ? argv[argv.indexOf("--lang") + 1] : "en";
const show = argv.includes("--show") ? Number(argv[argv.indexOf("--show") + 1]) || 20 : 20;
if (!pdfArg) {
  console.error("usage: node tools/Audit-DocumentMask.mjs <pdf> [--lang en|ja] [--show N]");
  process.exit(2);
}
const pdfPath = resolve(pdfArg);
if (!existsSync(pdfPath)) { console.error(`ありません: ${pdfPath}`); process.exit(2); }

const itemPages = argv.includes("--dump-items") ? String(argv[argv.indexOf("--dump-items") + 1] || "").split(",").map(Number).filter(Boolean) : [];
const PAGE = `<!doctype html><meta charset="utf-8"><script type="module">
const send = (path, t) => fetch(path, { method: "POST", headers: { "content-type":"application/json" }, body: JSON.stringify(t) });
const post = t => send("/result", t);
const progress = t => send("/progress", t);
try {
  const { openNativePdfDocument } = await import("/app/js/native-pdf.mjs");
  const { normalizeCjkVariants } = await import("/app/js/doc-loaders.mjs");
  const sharedReconstruct = ${reconstructTextContentByVisualLines.toString()};
  const sharedDetailedReconstruct = ${reconstructTextContentDetailed.toString()};
  const marginaliaSignatureKeys = ${marginaliaSignatureKeys.toString()};
  const marginaliaScanPageNumbers = ${marginaliaScanPageNumbers.toString()};
  const collectRepeatedMarginaliaSignatures = ${collectRepeatedMarginaliaSignatures.toString()};
  const applyRepeatedMarginaliaSignatures = ${applyRepeatedMarginaliaSignatures.toString()};
  const sharedSerializeLayoutBlocksForPrompt = ${serializeLayoutBlocksForPrompt.toString()};
  // ⚠️ **製品と同じ再構成を使うこと。** 実測（2026-08-06）: pdfjs の hasEOL で改行していたら、
  //    アプリが実際に送っているテキストと**行の切れ方が違い**、この道具の数字が製品の挙動と
  //    対応しなくなっていた（p4 の単位が、製品では「Millions」/ 数値行 /「of Yen」と
  //    離れて並ぶのに、この道具では隣り合って見えていた）。
  //    以下は index.html の reconstructTextContentByVisualLines と同じ処理。
  //    ⚠️ ここはテンプレート文字列の中。バッククォートを書くと文字列がそこで閉じる。
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const reconstruct = (content) => {
    const items = (content.items || []).map(item => {
      const str = String(item?.str || "");
      if (!str) return null;
      const t = Array.isArray(item?.transform) ? item.transform : [];
      // 空白itemは捨てない（製品の reconstructTextContentByVisualLines と同じ理由）。
      return { str, x: num(t[4], 0), y: num(t[5], 0), isSpace: !str.trim(),
        width: Math.max(0, num(item?.width, 0)),
        height: Math.max(1, num(item?.height, Math.abs(num(t[3], 10)) || 10)) };
    }).filter(Boolean);
    if (!items.length) return "";
    const hs = items.map(i => i.height).filter(h => h > 0).sort((a, b) => a - b);
    const mh = hs.length ? hs[Math.floor(hs.length / 2)] : 10;
    const yTol = Math.max(2.5, Math.min(8, mh * 0.45));
    const lines = [];
    for (const item of items.sort((a, b) => (b.y - a.y) || (a.x - b.x))) {
      let line = lines.find(l => Math.abs(l.y - item.y) <= yTol);
      if (!line) { line = { y: item.y, items: [] }; lines.push(line); }
      line.items.push(item);
    }
    lines.sort((a, b) => b.y - a.y);
    const out = [];
    for (const line of lines) {
      const parts = line.items.sort((a, b) => a.x - b.x);
      let text = "", prevRight = null, prevHeight = mh;
      // 擬似ボールドの重ね打ちを落とす（製品と同じ）。文字位置の推定はしない。
      // 複製は必ず「すでに描いた範囲へ深く食い込む」ので、それで見分ける。
      const OVERPRINT_SLACK = 1;
      let inkRight = null;
      let pendingSpace = false;   // 捨てた複製の中に空白があった
      for (const part of parts) {
        if (part.isSpace) {
          // ⚠️ ここはテンプレート文字列の中。\s と書かないと \s に解決されず、
          //    「sで終わる語」の後だけ空白が落ちる（is / in-process で踏んだ）。
          if (text && !text.endsWith(" ")) text += " ";
          prevRight = part.x + Math.max(part.width, 0);
          continue;
        }
        if (inkRight !== null && part.x < inkRight - OVERPRINT_SLACK) {
          if (part.str.indexOf(' ') >= 0) pendingSpace = true;
          continue;
        }
        inkRight = part.x + Math.max(part.width, 0);
        const str = part.str;
        if (pendingSpace && text && !text.endsWith(' ')) text += ' ';
        pendingSpace = false;
        const gap = prevRight === null ? 0 : part.x - prevRight;
        const threshold = Math.max(2.5, Math.min(14, prevHeight * 0.35));
        if (text && gap > threshold && !/\\s$/.test(text) && !/^\\s/.test(str)) text += " ";
        text += str;
        prevRight = part.x + Math.max(part.width, 0);
        prevHeight = part.height || prevHeight;
      }
      const normalized = text.replace(/[ \\t]+/g, " ").trimEnd();
      if (normalized.trim()) out.push(normalized);
    }
    return out.join("\\n").trim();
  };
  const doc = await openNativePdfDocument(await (await fetch("/input.pdf")).arrayBuffer());
  const layouts = [];
  const itemDumps = {};
  const layoutSummaries = {};
  const wantItems = ${JSON.stringify(itemPages)};
  const batchSize = 8;
  for (let first = 1; first <= doc.numPages; first += batchSize) {
    const numbers = Array.from({length:Math.min(batchSize, doc.numPages-first+1)}, (_,i)=>first+i);
    const extracted = await Promise.all(numbers.map(async p => {
      const page = await doc.getPage(p);
      const c = await page.getTextContent({ includeMarkedContent: false });
      if (page.extractionWarning) throw Error(page.extractionWarning);
      for (const item of c.items) item.str = normalizeCjkVariants(item.str);
      const viewport = page.getViewport({ scale:1 });
      const layout = sharedDetailedReconstruct(c, { page:{ width:viewport.width, height:viewport.height, rotation:viewport.rotation || 0 } });
      const items = wantItems.includes(p) ? (c.items || []).map(function (it) {
        const t = it.transform || [];
        return { str: it.str, x: t[4], y: t[5], w: it.width, h: it.height, eol: !!it.hasEOL };
      }) : null;
      page.cleanup();
      return {p,items,layout};
    }));
    for (const row of extracted) {
      layouts[row.p-1] = row.layout;
      if (row.items) itemDumps[row.p] = row.items;
    }
    await progress({ phase:"extract", file:"input.pdf", done:Math.min(first+batchSize-1,doc.numPages), total:doc.numPages });
  }
  const marginaliaSample=marginaliaScanPageNumbers(layouts.length,512).map(page=>layouts[page-1]).filter(Boolean);
  const repeatedMarginalia=collectRepeatedMarginaliaSignatures(marginaliaSample);
  applyRepeatedMarginaliaSignatures(layouts,repeatedMarginalia);
  const canonicalPages=layouts.map(layout=>layout.text);
  const pages=layouts.map(layout=>sharedSerializeLayoutBlocksForPrompt(layout));
  for(let p=1;p<=layouts.length;p++){
    const layout=layouts[p-1];
    layoutSummaries[p]={warnings:layout.warnings,stats:layout.stats,blocks:layout.blocks.map(b=>({id:b.id,pane:b.pane,column:b.column,role:b.role,confidence:b.confidence,bbox:b.bbox,textSample:b.text.slice(0,120)}))};
  }
  await post({ pages, canonicalPages, itemDumps, layoutSummaries, engineVersion:${JSON.stringify(NATIVE_PDF_VERSION)}, reconstructionVersion:${JSON.stringify(LAYOUT_TEXT_RECONSTRUCTION_VERSION)} });
} catch (e) { await post({ error: String(e && e.stack || e) }); }
<\/script>`;
let data;
try {
  data = await runHeadlessPdfPage({ appDir, html:PAGE, routes:{"/input.pdf":pdfPath}, tempPrefix:"kosei-maskaudit-", batchLabel:"文書マスク監査" });
} catch (error) { console.error("抽出に失敗: " + error.message); process.exit(1); }
if (String(data.engineVersion) !== NATIVE_PDF_VERSION) {
  throw new Error(`Native PDF version mismatch: expected ${NATIVE_PDF_VERSION}, got ${data.engineVersion || "(missing)"}`);
}
if (String(data.reconstructionVersion) !== LAYOUT_TEXT_RECONSTRUCTION_VERSION) {
  throw new Error(`text reconstruction version mismatch: expected ${LAYOUT_TEXT_RECONSTRUCTION_VERSION}, got ${data.reconstructionVersion || "(missing)"}`);
}
if (argv.includes("--save-extract")) {
  const savePath = resolve(argv[argv.indexOf("--save-extract") + 1]);
  writeJsonAtomic(savePath, {
    schema:NATIVE_PDF_SCHEMA, source:pdfPath, sourceSha256:sha256File(pdfPath),
    engineVersion:data.engineVersion, reconstructionVersion:data.reconstructionVersion,
    textSha256:sha256Text(data.pages.join(EXTRACT_TEXT_SEPARATOR)), pages:data.pages, canonicalPages:data.canonicalPages || [], itemDumps:data.itemDumps || {}, layoutSummaries:data.layoutSummaries || {},
  });
  console.log(`抽出テキストを保存: ${savePath}`);
}

// --- 製品と同じ経路でマスクし、伏せ損ねを拾う ---------------------------
// 整合性レビューは文書全体を1セクションにするので、ここも全ページを1つの
// サイドカーに畳んで通す（パケットの切り方でマスクの成否が変わらないことの確認でもある）。
const role = lang === "ja" ? "REF1_CANDIDATE" : "TARGET_CHECK";
const sidecar = data.pages.map((t, i) =>
  `===== PDF P.${i + 1} / ${role} / x =====\n${t}\n`).join("");
const masked = maskSidecarByRole(sidecar, new Masker(1));
const v = verify(masked);

// 記号の位置 → その時点のページ番号（見出しを数えて割り当てる）
const pageAt = (() => {
  const marks = [];
  for (const m of masked.matchAll(/^===== PDF P\.(\d+) \//gm)) marks.push({ at: m.index, page: Number(m[1]) });
  return (i) => { let p = 0; for (const m of marks) { if (m.at > i) break; p = m.page; } return p; };
})();

// --dump-page N … そのページの**マスク前**の抽出テキストを出す。
// 伏せ損ねの現物を仕様に書くとき、マスク後だけ見ていると元の姿が分からない。
if (argv.includes("--dump-page")) {
  const n = Number(argv[argv.indexOf("--dump-page") + 1]);
  console.log(`--- p${n} の抽出テキスト（マスク前）---`);
  console.log((data.pages[n - 1] || "(無し)").split("\n").map((l, i) => `${String(i + 1).padStart(3)}| ${l}`).join("\n"));
  process.exit(0);
}

// --symbol-count "3,860|3,680" … その数字表記に付いた記号が、文書全体で何回出るかを数える。
//
// ⚠️ なぜ要るか（2026-08-07）: ラウンド2の numbers は「**1回しか出てこない記号だけを残す**」
//    という入口である。植えた値の記号が他所でも使われていると、入口で捨てられて
//    候補にすらならない。「モデルが見つけられない」と「そもそも探されていない」は
//    別の話なので、指示を触る前にここで数えること。
// --symbol-stats … 記号の総数・異なり数・「1回しか出てこない記号」の数を出す。
//
// ⚠️ ラウンド2の numbers は 1回だけの記号を候補にする。その候補が何百もあるなら、
//    見つからないのは指示の書き方ではなく**候補が多すぎる**という話になる。
if (argv.includes("--symbol-stats")) {
  const counts = new Map();
  for (const m of masked.matchAll(/⟦#[A-Z]{3}⟧/g)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  let total = 0, once = 0;
  for (const [, n] of counts) { total += n; if (n === 1) once++; }
  console.log("記号の総出現数: " + total);
  console.log("異なり記号数  : " + counts.size);
  console.log("1回だけの記号 : " + once + "（" + Math.round(once / counts.size * 100) + "%）");
  const hist = new Map();
  for (const [, n] of counts) hist.set(n, (hist.get(n) || 0) + 1);
  console.log("出現回数の分布: " + [...hist.entries()].sort((a, b) => a[0] - b[0]).slice(0, 8)
    .map(([n, c]) => n + "回:" + c).join(" / "));
  process.exit(0);
}

if (argv.includes("--symbol-count")) {
  const wanted = String(argv[argv.indexOf("--symbol-count") + 1] || "")
    .split("|").map(x => x.trim()).filter(Boolean);
  if (!wanted.length) { console.error('usage: --symbol-count "3,860|3,680"'); process.exit(2); }
  const counts = new Map();
  for (const m of masked.matchAll(/⟦#[A-Z]{3}⟧/g)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  const NL = String.fromCharCode(10);
  for (const value of wanted) {
    let found = null;
    for (let i = 0; i < data.pages.length; i++) {
      const lines = String(data.pages[i] || "").split(NL);
      const li = lines.findIndex(l => l.includes(value));
      if (li < 0) continue;
      const before = lines[li];
      // 同じ行はマスク後にも残る（数値だけが記号に変わる）ので、値の直前の文字列で引く。
      const head = before.slice(Math.max(0, before.indexOf(value) - 20), before.indexOf(value));
      const at = head ? masked.indexOf(head) : -1;
      const near = at >= 0 ? masked.slice(at, at + 60) : "";
      const sym = (near.match(/⟦#[A-Z]{3}⟧/) || [])[0] || "(記号を特定できず)";
      found = { page: i + 1, sym, count: counts.get(sym) || 0, line: before.trim().slice(0, 90) };
      break;
    }
    if (!found) { console.log("  " + value + ": 文書に見つかりません"); continue; }
    console.log("  " + value + ": p" + found.page + " -> " + found.sym + " / 文書全体で " + found.count + " 回");
    console.log("      " + found.line);
  }
  process.exit(0);
}

// --dump-items N … そのページの**生のtext item**（座標つき）を出す。
// 「空白が落ちているのは抽出の組み直しのせいか、PDFに元から空白が無いのか」を切り分ける。
if (argv.includes("--dump-items")) {
  for (const [page, items] of Object.entries(data.itemDumps || {})) {
    console.log("===== p" + page + " の生item（" + items.length + "個）=====");
    let prevRight = null;
    for (const it of items) {
      const gap = prevRight === null ? null : (it.x - prevRight);
      console.log([
        JSON.stringify(it.str),
        "x=" + Number(it.x).toFixed(1),
        "w=" + Number(it.w).toFixed(1),
        "h=" + Number(it.h).toFixed(1),
        gap === null ? "" : "隙間=" + gap.toFixed(2),
        it.eol ? "EOL" : "",
      ].join(" "));
      prevRight = it.x + Math.max(Number(it.w) || 0, 0);
    }
  }
  process.exit(0);
}

// --dump-all … 全ページの抽出テキスト（マスク前）をページ見出しつきで出す。
// 抽出の忠実さを原文と突き合わせて測るときに使う。
if (argv.includes("--dump-all")) {
  for (let i = 0; i < data.pages.length; i++) {
    console.log("===== p" + (i + 1) + " =====");
    console.log(String(data.pages[i] || ""));
  }
  process.exit(0);
}

// --gold <json> … 埋めた誤りの引用が、抽出テキストに実在し一意かを確かめる。
//
// ⚠️ 合成フィクスチャ用の関門（Test-FixtureTextLayer.mjs）は実物には使えない
//    （HTMLの素材が無い）。実物に誤りを埋めたら、**送る前にここで確かめる**こと。
//    引用が抽出テキストに無ければ、モデルが見つけられなくて当然になる。
//    一意でなければ、どのページの指摘なのか採点できない。
if (argv.includes("--gold")) {
  const goldPath = resolve(argv[argv.indexOf("--gold") + 1]);
  const gold = JSON.parse(readFileSync(goldPath, "utf8"));
  const planted = gold.packets[0].planted;
  const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[\s　]/g, "");
  const all = norm(data.pages.join("\n"));
  const countOf = (q) => { let n = 0, i = 0; for (;;) { const k = all.indexOf(q, i); if (k < 0) break; n++; i = k + 1; } return n; };
  let bad = 0;
  // ⚠️ 一意性を課すのは**主たる箇所（quote）だけ**。
  //    アンカー（alt）は実物では繰り返し出るのが当然で、むしろ繰り返すからアンカーになる
  //    （`ViiV Healthcare Ltd.` は12回出る）。合成フィクスチャは日英を作り分けているので
  //    アンカーも一意にできたが、実物にその条件を持ち込むと埋められる誤りが激減する。
  //    アンカーは「そのページに在る」ことだけ確かめる。
  for (const g of planted) {
    const checks = [["", g.page, g.quote, true], ...(g.alt || []).map(a => ["(alt)", a.page, a.quote, false])];
    for (const [what, page, quote, unique] of checks) {
      if (!quote) continue;
      const onPage = norm(data.pages[page - 1] || "").includes(norm(quote));
      if (!onPage) { bad++; console.error(`  FAIL ${g.id}${what}: p${page} の抽出テキストに引用が無い → ${quote}`); continue; }
      if (!unique) { console.log(`  ok   ${g.id}${what}: p${page} に実在（アンカーなので一意性は問わない）`); continue; }
      const times = countOf(norm(quote));
      if (times !== 1) { bad++; console.error(`  FAIL ${g.id}${what}: 引用が文書全体で ${times} 回出る（一意でないと採点できない） → ${quote}`); }
      else console.log(`  ok   ${g.id}${what}: p${page} に一意で実在`);
    }
  }
  console.log(bad ? `\ngold の照合: FAIL (${bad})` : `\ngold の照合: PASS（${planted.length}件）`);
  if (bad) process.exit(1);
}

console.log(`文書: ${basename(pdfPath)} / ${data.pages.length}ページ / lang=${lang}`);
console.log(`マスク後の判定: ${v.ok ? "OK（送信できる）" : `NG（送信は中止される）— 伏せ損ね ${v.leaks.length}件`}`);

// --- 単位（スケール語）がどこに置かれているか -----------------------------
// 行単位の継承（js/number-mask.mjs の LINE_UNIT_PATTERNS）が届くのは「同じ行」だけ。
// 実物で単位がキャプション行にしか無いなら、その表の裸のセルは実量がずれる。
// 規則を足す前に、まず**実際にどちらが多いのか**を数える。
if (argv.includes("--units")) {
  const SCALE = /[(（]\s*(?:in\s+)?(?:100\s+millions?|trillions?|billions?|millions?|thousands?)\s+of\s+(?:yen|shares|units|vehicles|U\.S\. dollars)\s*[)）]|[(（]\s*(?:単位\s*[:：]\s*)?(?:兆円|億円|百\s*万円|千(?:円|株|台))(?:\s*[／/]\s*(?:兆円|億円|百\s*万円|千(?:円|株|台)))?\s*[)）]/i;
  const NUMBERISH = /\d[\d,]{2,}/;
  let sameLine = 0, captionOnly = 0;
  const samples = [];
  for (let p = 0; p < data.pages.length; p++) {
    const lines = data.pages[p].split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (!SCALE.test(lines[i])) continue;
      const withNum = NUMBERISH.test(lines[i]);
      // 直後3行に数字が並ぶなら「キャプションだけに単位がある表」
      const following = lines.slice(i + 1, i + 4).filter(l => NUMBERISH.test(l)).length;
      if (withNum) sameLine++;
      else if (following) { captionOnly++; if (samples.length < 8) samples.push(`p${p + 1}: ${lines[i].trim().slice(0, 70)} → 次行: ${(lines[i + 1] || "").trim().slice(0, 60)}`); }
    }
  }
  console.log(`\n単位（スケール語）の置き方:`);
  console.log(`  同じ行に数字もある（行継承が効く）      : ${sameLine}`);
  console.log(`  単位だけの行で、数字は次行以降（届かない）: ${captionOnly}`);
  for (const s of samples) console.log(`    ${s}`);
}

// --- 同じ金額に別の記号が付いていないか（「幻の不一致」の元） -----------------
//
// ⚠️ 実測（2026-08-06）: 実物で「P.35 の営業CFが P.4 と不一致」という指摘が5件出た。
//    原本を見ると **両方とも 195,460 で一致していた**。つまり誤検知である。
//    整合性レビューは記号どうしを突き合わせるので、同じ実量に別の記号が振られると
//    モデルには「別の値」に見える。§2.3 で6件の幻の不一致を作ったのと同じ型。
//    合成フィクスチャには Test-FixtureTextLayer.mjs の同名の検査があるが、
//    実物には gold が無いので通せない。ここで同じことを見る。
{
  const bySym = new Map();     // 数字の並び → 付いた記号の集合
  const masker2 = new Masker(1);
  const masked2 = maskSidecarByRole(sidecar, masker2);
  void masked2;
  for (const o of masker2.occurrences || []) {
    if ((o.namespace || "amount") !== "amount") continue;
    const d = String(o.raw).replace(/[^\d.,]/g, "");
    // ⚠️ 桁数で切り捨てると見えなくなる割れがある。実測（2026-08-06）: 4桁未満を除いていたため、
    //    **従業員数（3桁）の割れが1件も見えていなかった**。実際には誤検知が run あたり
    //    0.3件 → 1.8件に増えており、原因はそこだった。既定は3桁から見る。
    //    （3桁以下は同じ表記でも別物のことが多いので、雑音が増える。--min-digits で調整できる）
    const minDigits = argv.includes("--min-digits") ? Number(argv[argv.indexOf("--min-digits") + 1]) || 3 : 3;
    if (d.replace(/\D/g, "").length < minDigits) continue;
    if (!bySym.has(d)) bySym.set(d, new Set());
    bySym.get(d).add(o.symbol);
  }
  // 記号 → 実量。桁がいくつ違うかを出すと、割れが妥当かどうかを人が判断できる。
  //   桁差 0        … 同じ実量なのに記号が違う（ありえない。あれば実装の不具合）
  //   桁差 3 / 6    … 片方だけ単位（千・百万）が付いた疑い。**幻の不一致の元**
  //   それ以外      … もともと別の量（％と金額など）。正しい割れ
  const microOf = new Map();
  for (const occurrence of masker2.occurrences) microOf.set(occurrence.symbol, occurrence.micro);
  const digitsOf = (n) => (n === 0n ? 1 : String(n < 0n ? -n : n).length);
  const split = [...bySym.entries()].filter(([, s]) => s.size > 1)
    .map(([d, s]) => {
      const syms = [...s];
      const ds = syms.map(x => digitsOf(microOf.get(x) ?? 0n));
      return { d, syms, gap: Math.max(...ds) - Math.min(...ds) };
    });
  const suspiciousGap = gap => gap > 0 && gap <= 12;
  const scaleLike = split.filter(x => suspiciousGap(x.gap));
  console.log(`\n同じ数字表記に複数の記号が付いた組: ${split.length}件`
    + `（うち対応スケール範囲内の「単位解釈が割れた疑い」: **${scaleLike.length}件**）`);

  // 桁差 3/6/9 でも、**正しく割れている**ものが混ざる。
  //   [1,016] … 角括弧の臨時従業員数。金額表のページにあっても人数（NUMBER_MASKING_SPEC 4.2d）
  //   Number of employees Persons 2,129 … 単位列が人数
  // これを数えないと「75件」が改善余地の数に見えるが、実際は大半が正しい割れである。
  // 実測 2026-08-07: 75件のうち、**片側が角括弧か人数・株数の単位列**のものが大半だった。
  const lineOfSymbol = (sym) => {
    const i = masked2.indexOf(sym);
    if (i < 0) return "";
    const s = masked2.lastIndexOf("\n", i) + 1;
    const e = masked2.indexOf("\n", i);
    return masked2.slice(s, e < 0 ? masked2.length : e);
  };
  const BRACKETED = /[[〔]\s*⟦#[A-Z]{3}⟧\s*[\]〕]/;
  const COUNT_COLUMN = /\b(?:persons?|employees|shares?|times)\s+(?=[⟦(（△▲-])/i;
  const classified = scaleLike.map(x => {
    const lines = x.syms.map(lineOfSymbol);
    const benign = lines.some(l => BRACKETED.test(l) || COUNT_COLUMN.test(l));
    return { ...x, benign };
  });
  const benignCount = classified.filter(x => x.benign).length;
  console.log(`  うち片側が角括弧または人数・株数の単位列（＝正しい割れ）: ${benignCount}件`
    + ` / 残り **${scaleLike.length - benignCount}件** が要調査`);
  const showAll = argv.includes("--all");
  const list = showAll ? split : scaleLike;
  const limit = showAll ? list.length : 12;
  for (const x of list.slice(0, limit)) console.log(`  ${x.d} → ${x.syms.join(" ")}（桁差 ${x.gap}）`);
  if (list.length > limit) console.log(`  …ほか ${list.length - limit}件`);

  // --context で、割れた両側が**どう書かれているか**を出す。
  // 単位の書き方には文書ごとに流儀があり、現物を見ないと規則を書けない。
  if (argv.includes("--context")) {
    const at = (sym) => { const i = masked2.indexOf(sym); return i < 0 ? null : i; };
    const pageAt2 = (() => {
      const marks = [];
      for (const m of masked2.matchAll(/^===== PDF P\.(\d+) \//gm)) marks.push({ at: m.index, page: Number(m[1]) });
      return (i) => { let p = 0; for (const m of marks) { if (m.at > i) break; p = m.page; } return p; };
    })();
    const lineAt = (i) => {
      const s = masked2.lastIndexOf("\n", i) + 1;
      const e = masked2.indexOf("\n", i);
      return masked2.slice(s, e < 0 ? masked2.length : e).trim().slice(0, 110);
    };
    const n = Number(argv[argv.indexOf("--context") + 1]) || 10;
    console.log(`\n割れた両側の書かれ方（最大${n}件）:`);
    for (const x of scaleLike.slice(0, n)) {
      console.log(`  ── ${x.d}`);
      for (const sym of x.syms) {
        const i = at(sym);
        if (i === null) { console.log(`     ${sym}: 見つからず`); continue; }
        console.log(`     p${pageAt2(i)} ${sym} 桁${digitsOf(microOf.get(sym) ?? 0n)}: ${lineAt(i)}`);
      }
    }
  }
  if (argv.includes("--json")) {
    const jsonPath = resolve(argv[argv.indexOf("--json") + 1]);
    const symbolMatches = [...masked2.matchAll(/⟦#[A-Z]{3}⟧/g)];
    const occurrences = masker2.occurrences.map((o, i) => ({
      page: symbolMatches[i] ? pageAt(symbolMatches[i].index) : 0,
      symbol: o.symbol, raw: o.raw, micro: o.micro.toString(), chosenExp: o.chosenExp,
      family: o.family, source: o.source, namespace: o.namespace,
    }));
    const metadataIssues = occurrences.filter(x => x.namespace === "amount" && x.chosenExp
      && (!x.family || (x.source === "evidence" && !["money", "units", "shares", "count"].includes(x.family))));
    writeJsonAtomic(jsonPath, {
      source: pdfPath, lang, verification: v, occurrences,
      splits: split.map(x => ({ surface: x.d, symbols: x.syms, digitGap: x.gap, suspicious: suspiciousGap(x.gap) })),
      metadataIssues,
    });
    console.log(`監査JSONを保存: ${jsonPath}`);
  }
}

if (v.ok) process.exit(0);

const byWhy = new Map();
for (const l of v.leaks) byWhy.set(l.why, (byWhy.get(l.why) || 0) + 1);
console.log("\n型ごとの件数:");
for (const [why, n] of [...byWhy].sort((a, b) => b[1] - a[1])) console.log(`  ${why.padEnd(16)} ${n}`);

// 残った現物を「そのページのどこか」まで含めて出す。仕様に規則を足すときの根拠になる。
const ctx = (i, w = 60) => masked.slice(Math.max(0, i - w), i + w).replace(/\n/g, "⏎");
console.log(`\n実例（最大${show}件）:`);
const seen = new Set();
let n = 0;
for (const l of v.leaks) {
  if (n >= show) break;
  const c = ctx(l.index);
  const key = c.replace(/\d/g, "0");           // 同型の繰り返しは1つにまとめる
  if (seen.has(key)) continue;
  seen.add(key);
  n++;
  console.log(`  [${l.why}] p${pageAt(l.index)} @${l.index}`);
  console.log(`    …${c}…`);
}
console.log(`\n（同型をまとめて ${n}種類。全 ${v.leaks.length}件）`);
process.exit(1);
