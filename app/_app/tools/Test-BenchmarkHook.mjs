// Test-BenchmarkHook.mjs — 自動実行の入口が実ブラウザで動くことを確認する。
//
//   node tools/Test-BenchmarkHook.mjs
//
// Run-Benchmark.ps1 は CDP 越しに window.__koseiBenchmark を呼ぶ。名前の対応は
// Test-BenchmarkDriver.mjs で見ているが、**実際に PDF を読み込めるか**は
// 実ブラウザで動かさないと分からない。ここが壊れていると、実機で40分走らせた末に
// 「校正対象を読み込めません」で止まる。
//
// 確認するのは自動実行の準備部分だけで、Copilot への送信は行わない
// （サーバーと Copilot が要るため）。
//
// playwright が無い環境では SKIP して終了する。

import { checkReportBrowser } from "./report-browser-check.mjs";
import { existsSync, readFileSync } from "node:fs";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const appDir = join(here, "..");
const TARGET = "docs/benchmarks/fixtures/aoi-long_en_TARGET.pdf";
const REF = "docs/benchmarks/fixtures/aoi-long_ja_REF.pdf";
// ページ数は gold から読む。ここに数字を直書きすると、フィクスチャを増補したときに
// 「実機で40分走らせる直前の配線確認」が古い数字で落ちる。
const PORT = 8791;
const version = readFileSync(join(appDir, "VERSION"), "utf8").trim();
const gold = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..",
  "docs", "benchmarks", "fixtures", "gold-long.json"), "utf8"));
const T_PAGES = gold.target_pages, R_PAGES = gold.ref_pages;

for (const f of [TARGET, REF]) {
  if (!existsSync(join(appDir, f))) {
    console.log(`SKIP: ${f} がありません（node docs/benchmarks/fixtures/build-long-fixture.mjs で生成）`);
    process.exit(0);
  }
}

async function loadChromium() {
  try { return (await import("playwright")).chromium; } catch {}
  const dir = process.env.PDF_KOSEI_PLAYWRIGHT_DIR;
  if (dir) {
    try { return (await import(pathToFileURL(join(dir, "playwright", "index.mjs")).href)).chromium; } catch {}
  }
  try {
    const root = execSync("npm root -g", { encoding: "utf8" }).trim();
    const m = await import(join(root, "playwright", "index.js"));
    return m.chromium || m.default?.chromium || null;
  } catch { return null; }
}
const chromium = await loadChromium();
if (!chromium) { console.log("SKIP: playwright が見つかりません"); process.exit(0); }

const server = spawn(process.execPath, ["-e", `
  const http=require("http"),fs=require("fs"),path=require("path");
  const types={".html":"text/html",".css":"text/css",".mjs":"text/javascript",".js":"text/javascript",".pdf":"application/pdf",".json":"application/json"};
  http.createServer((req,res)=>{
    const J=(o,c=200)=>{res.writeHead(c,{"content-type":"application/json"});res.end(JSON.stringify(o));};
    if(req.url==="/__health")return J({app:"pdf-kosei-assist",version:${JSON.stringify(version)}});
    if(req.url==="/api/ready-state")return J({state:"ready"});
    if(req.url==="/api/review/recoverable")return J({recoverable:false});
    if(req.url.startsWith("/__"))return J({ok:true});
    if(req.url.startsWith("/api/"))return J({error:"stub"},500);
    const p=path.join(${JSON.stringify(appDir)}, decodeURIComponent(req.url.split("?")[0]));
    fs.readFile(p,(e,b)=>{ if(e){res.writeHead(404);res.end();return;}
      res.writeHead(200,{"content-type":types[path.extname(p)]||"application/octet-stream"});res.end(b); });
  }).listen(${PORT});
`], { stdio: "ignore" });

let failures = 0;
const t = (name, cond, detail) => {
  if (!cond) { failures++; console.error(`  FAIL ${name}`); if (detail !== undefined) console.error(`       ${detail}`); }
  else console.log(`  ok   ${name}`);
};

try {
  await new Promise(r => setTimeout(r, 700));
  let browser;
  try { browser = await chromium.launch(); }
  catch { browser = await chromium.launch({ channel: "msedge" }); }
  try {
    const page = await browser.newPage();
    // 紙面の描画役。登録していない PDF には 404 を返し、登録後は白い紙に線を引いた画像を返す。
    const drawn = { sessions: new Set(), pages: new Map(), early: 0, broken: false };
    const paper = await (async () => {
      const maker = await browser.newPage();
      const list = await maker.evaluate(() => ["image/jpeg", "image/png"].map(type => {
        const canvas = Object.assign(document.createElement("canvas"), { width: 1200, height: 1697 }), pen = canvas.getContext("2d");
        pen.fillStyle = "#fff"; pen.fillRect(0, 0, 1200, 1697); pen.fillStyle = "#222"; for (let y = 120; y < 1500; y += 60) pen.fillRect(120, y, 960, 14);
        return canvas.toDataURL(type, 0.8).split(",")[1];
      }));
      await maker.close();
      return { jpeg: Buffer.from(list[0], "base64"), png: Buffer.from(list[1], "base64") };
    })();
    await page.route("**/api/pdf/session", route => {
      const sha = route.request().headers()["x-pdf-sha256"];
      drawn.sessions.add(sha);
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, sha256: sha }) });
    });
    await page.route("**/api/pdf/render", route => {
      const ask = route.request().postDataJSON();
      if (drawn.broken) return route.fulfill({ status: 500, contentType: "application/json", body: '{"error":"stub"}' });
      if (!drawn.sessions.has(ask.sha256)) { drawn.early++; return route.fulfill({ status: 404, contentType: "application/json", body: '{"ok":false,"code":"pdf_session_not_found"}' }); }
      if (ask.format === "jpeg" && ask.destinationWidth === 1600) drawn.pages.set(ask.sha256, (drawn.pages.get(ask.sha256) || new Set()).add(ask.pageNumber));
      return route.fulfill({ status: 200, contentType: "image/" + ask.format, body: paper[ask.format] });
    });
    const outside = [];
    page.on("request", request => { if (/pdfjs|pdflib/i.test(request.url())) outside.push(request.url()); });
    const pageErrors = [];
    page.on("pageerror", e => pageErrors.push(String(e.message).slice(0, 160)));

    await page.goto(`http://127.0.0.1:${PORT}/index.html`, { waitUntil: "load" });
    await page.waitForFunction(() => Boolean(window.__koseiBenchmark), null, { timeout: 20000 });
    t("入口が現れる", true);

    // 開始に失敗したとき、理由が status() に出るか。
    // 実測: proofread10 が「開始を確認できませんでした」だけで止まった。startAutoReview は
    // 失敗を自前の catch で処理するので呼び出し側の Promise は正常終了し、silent な早期
    // return（PDF未読込・ページ範囲不正）に至っては例外にすらならない。理由が拾えないと
    // 40分の実測が「画面を見てください」で終わる。
    {
      await page.evaluate(() => window.__koseiBenchmark.startProofread());
      const s = await page.evaluate(() => window.__koseiBenchmark.status());
      t("PDF未読込で開始したら理由が last_error に出る", Boolean(s.last_error), JSON.stringify(s.last_error));
      t("開始できなかったので running は false のまま", s.running === false);
      await page.evaluate(() => window.__koseiBenchmark.reset());
      t("reset() で開始失敗の理由が消える（前のrunの理由を引きずらない）",
        (await page.evaluate(() => window.__koseiBenchmark.status())).last_error === "");
    }

    // Run-Benchmark.ps1 が呼ぶのと同じ順序・同じ引数で叩く
    const target = await page.evaluate(p => window.__koseiBenchmark.loadTarget(p), `/${TARGET}`);
    t(`校正対象PDFをURLから読み込める（${T_PAGES}ページ）`, target.total_pages === T_PAGES, JSON.stringify(target));

    const ref = await page.evaluate(p => window.__koseiBenchmark.loadReference(p), `/${REF}`);
    t(`比較資料PDFをURLから読み込める（${R_PAGES}ページ）`, ref.reference_total_pages === R_PAGES, JSON.stringify(ref));

    // sourceContext の実ページ根拠は製品と同じ extractTextLayerText() から
    // 読む必要がある。静的な入口名チェックだけでなく、比較資料を読み込んだ
    // 実ブラウザで read-only hook が非空本文を返すことを確認する。
    const referencePageText = await page.evaluate(() => window.__koseiBenchmark.referencePageText(0, 1));
    t("referencePageText() が比較資料の実抽出本文を返す",
      typeof referencePageText === "string" && referencePageText.trim().length > 0,
      String(referencePageText || "").slice(0, 160));

    // 「全範囲を自動校正」は現在のページ範囲を分割するので、全ページ選択が効いていないと
    // 先頭10ページだけを測ってしまう。ここが静かに壊れると結果が丸ごと嘘になる。
    const all = await page.evaluate(() => window.__koseiBenchmark.selectAllPages());
    const allStatus = await page.evaluate(() => window.__koseiBenchmark.status());
    t(`全${T_PAGES}ページが校正対象になる`, all.target_pages === T_PAGES, JSON.stringify(all));
    t("全範囲選択直後に候補範囲エラーが出ない", allStatus.last_error === "", JSON.stringify(allStatus));

    const status = await page.evaluate(() => window.__koseiBenchmark.status());
    t("status がポーリングに必要な項目を返す",
      status.running === false && status.total_pages === T_PAGES && status.reference_total_pages === R_PAGES &&
      typeof status.card === "string" && typeof status.last_error === "string", JSON.stringify(status));
    // パケット作成中はカードが動かない。細かい進捗が別に取れないと無音と区別できない。
    t("status が detail（細かい進捗）も返す", typeof status.detail === "string", JSON.stringify(status.detail));

    const report = await page.evaluate(() => window.__koseiBenchmark.report());
    t("report が指摘.json と同じ形を返す",
      Array.isArray(report.findings) && typeof report.count === "number" && "file_name" in report,
      Object.keys(report).join(","));
    t("読み込み直後の指摘は0件（前のrunが混ざっていない）", report.count === 0);

    await page.waitForFunction(() => /^\d+\.\d+/.test(window.__koseiAutomation.version));
    t("互換エイリアスは同じオブジェクト", await page.evaluate(() => window.__koseiAutomation === window.__koseiBenchmark));
    const beforeDetection = await page.evaluate(() => window.__koseiAutomation.report().file_name);
    const language = await page.evaluate(p => window.__koseiAutomation.detectLanguage(p), `/${REF}`);
    t("別PDF全体から日本語判定", language.language === "日本語" && language.pages === R_PAGES && language.sample_chars > 0, JSON.stringify(language));
    t("言語判定が読み込み済みの対象を変えない", await page.evaluate(() => window.__koseiAutomation.report().file_name) === beforeDetection);
    const autoRange = await page.evaluate(() => window.__koseiAutomation.autoReferenceRange());
    t("比較資料の範囲を自動入力できる", Boolean(autoRange.reference_range));
    let uploaded = null;
    await page.route('**/api/drop/*/report', async route => {
      uploaded = route.request().postDataBuffer();
      await route.fulfill({status:200, contentType:'application/json', body:'{"ok":true}'});
    });
    const exported = await page.evaluate(() => window.__koseiAutomation.exportReportZip('/api/drop/0123456789abcdef0123456789abcdef/report'));
    t("指摘0件でも実ZIPを生成してアップロード", exported.ok && exported.findings === 0 && uploaded?.readUInt32LE(0) === 0x04034b50 && uploaded.length === exported.bytes, JSON.stringify(exported));

    t(`対象${T_PAGES}ページと比較資料${R_PAGES}ページの紙面を、すべて入れる`,
      JSON.stringify([...drawn.pages.values()].map(set => set.size)) === JSON.stringify([T_PAGES, R_PAGES]) && drawn.early === 2, JSON.stringify([[...drawn.pages.values()].map(set => set.size), drawn.early]));
    await checkReportBrowser(browser, uploaded);
    drawn.broken = true; uploaded = null;
    const refused = await page.evaluate(() => window.__koseiAutomation.exportReportZip('/api/drop/0123456789abcdef0123456789abcdef/report').then(() => "", error => error.message));
    t("紙面を描けないときは、欠けたレポートを保存せずに理由を返す", /1ページの紙面を画像にできませんでした/.test(refused) && uploaded === null, refused);
    drawn.broken = false;

    // 実際に開始できるか。Run-Benchmark.ps1 は status().running が true になることで
    // 開始を確認するので、ここが false のままだと「開始を確認できませんでした」で落ちる。
    // 実測で proofread10 がこれを踏んだ。全ページだと重いので範囲を10ページに絞る。
    {
      const narrowed = await page.evaluate(() => window.__koseiBenchmark.setPageRange("1-10"));
      t("10ページに絞れる", narrowed.target_pages === 10, JSON.stringify(narrowed));

      await page.evaluate(() => window.__koseiBenchmark.startProofread());
      const running = await page.waitForFunction(
        () => window.__koseiBenchmark.status().running === true, null, { timeout: 10000 }
      ).then(() => true).catch(() => false);
      t("startProofread() で実行中になる（Run-Benchmark はこれで開始を確認する）", running,
        JSON.stringify(await page.evaluate(() => window.__koseiBenchmark.status())));

      // ここにはサーバーが無いのでジョブ投入は必ず失敗する。その理由が拾えるところまで見る。
      const surfaced = await page.waitForFunction(
        () => { const s = window.__koseiBenchmark.status(); return s.running === false && Boolean(s.last_error); },
        null, { timeout: 240000 }
      ).then(() => true).catch(() => false);
      t("投入に失敗したら理由が last_error に出る（無言で終わらない）", surfaced,
        JSON.stringify(await page.evaluate(() => window.__koseiBenchmark.status())));
    }

    // 2本目の構成をこの同じページで走らせる。読み込み直すとサーバーが止まるので、
    // reset() → 再ロードで前の run が混ざらないことを確認する。
    const reset = await page.evaluate(() => window.__koseiBenchmark.reset());
    t("reset() が通る", reset === true);
    const target2 = await page.evaluate(p => window.__koseiBenchmark.loadTarget(p), `/${TARGET}`);
    const ref2 = await page.evaluate(p => window.__koseiBenchmark.loadReference(p), `/${REF}`);
    t("初期化のあと読み込み直せる（2本目の構成が走る）",
      target2.total_pages === T_PAGES && ref2.reference_total_pages === R_PAGES);
    const status2 = await page.evaluate(() => window.__koseiBenchmark.status());
    t("比較資料が二重に積まれていない", status2.reference_total_pages === R_PAGES, JSON.stringify(status2));
    const report2 = await page.evaluate(() => window.__koseiBenchmark.report());
    t("前の run の指摘が残っていない", report2.count === 0 && report2.findings.length === 0);
    t("パケット状態も初期化される", (await page.evaluate(() => window.__koseiBenchmark.packets())).length === 0);

    // proofread10 と同じ順序（全ページ選択 → 開始）で開始できるか。
    // 上の10ページ版と違い、ここは全パケット分の範囲を持ったまま開始する。
    // パケット作成は重いので、開始が確認できた時点で打ち切る（この後ブラウザを閉じる）。
    {
      await page.evaluate(() => window.__koseiBenchmark.selectAllPages());
      await page.evaluate(() => window.__koseiBenchmark.startProofread());
      const running = await page.waitForFunction(
        () => { const s = window.__koseiBenchmark.status(); return s.running === true || Boolean(s.last_error); },
        null, { timeout: 10000 }
      ).then(() => true).catch(() => false);
      const s = await page.evaluate(() => window.__koseiBenchmark.status());
      t(`全${T_PAGES}ページでも開始できる（proofread10 と同じ順序）`,
        running && s.running === true && !s.last_error, JSON.stringify(s));
    }

    t("外部の PDF 部品を読みに行かない", outside.length === 0, outside.join(" / "));
    t("ページ内で例外が出ていない", pageErrors.length === 0, pageErrors.join(" / "));
  } finally {
    await browser.close();
  }
} finally {
  server.kill();
}

if (failures) { console.error(`\nTest-BenchmarkHook: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-BenchmarkHook: PASS");
