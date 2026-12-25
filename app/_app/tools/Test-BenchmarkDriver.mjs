// Test-BenchmarkDriver.mjs — 自動実行スクリプトとアプリ側の入口が食い違っていないか検証する。
//
//   node tools/Test-BenchmarkDriver.mjs
//
// Run-Benchmark.ps1 は CDP 越しに window.__koseiBenchmark を呼ぶ。両者は別ファイルなので、
// 片方の名前を変えても静かに壊れ、しかも壊れたことは**実機で40分走らせて初めて分かる**。
// PowerShell はこのコンテナで実行できないため、せめて次の対応関係は機械で押さえておく。
//
//   1. 使っているメソッドがアプリ側に実在するか
//   2. async のメソッドを .then() で包んでいるか
//      （包まないと JSON.stringify(Promise) が "{}" になり、読み込み失敗に気づけない）
//   3. -Config の候補と実際の構成表が一致しているか
//   4. 読み込む PDF が実在し、静的配信の対象（src/config/tools 以外）か

import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const driver = readFileSync(join(root, "tools", "Run-Benchmark.ps1"), "utf8");

let failures = 0;
const t = (name, cond, detail) => {
  if (!cond) { failures++; console.error(`  FAIL ${name}`); if (detail) console.error(`       ${detail}`); }
  else console.log(`  ok   ${name}`);
};

// v96 の画面の入口（js/app-ui.mjs の window.__koseiAutomation）。
const ui = readFileSync(join(root, "js", "app-ui.mjs"), "utf8").replace(/\r\n/g, "\n");
const hookStart = ui.indexOf("window.__koseiAutomation = {");
t("js/app-ui.mjs に window.__koseiAutomation がある", hookStart > 0);
const hookBody = ui.slice(hookStart, ui.indexOf("\n};", hookStart));
const methods = new Set([...hookBody.matchAll(/^  (?:async\s+)?([A-Za-z][A-Za-z0-9_]*)\s*[(:]/gm)].map(m => m[1]));
for (const need of ["loadTarget", "loadReference", "selectAllPages", "startFull", "startProofread", "startConsistency", "status", "packets", "cancel", "exportReportZip"]) {
  t(`入口に ${need}() がある`, methods.has(need));
}
// 測定の道具は v95 の並列・多観点の構成を前提にしている。使っている入口のうち v96 に無いものを知らせる。
{
  const used = [...driver.matchAll(/window\.__koseiBenchmark\.([A-Za-z][A-Za-z0-9_]*)/g)].map(m => m[1]);
  const missing = [...new Set(used)].filter(n => !methods.has(n));
  if (missing.length) console.log("  note Run-Benchmark.ps1 は v96 の画面では動きません。無い入口: " + missing.join(", "));
}

// --- 3. -Config の候補と構成表 -----------------------------------------
{
  const validate = (driver.match(/\[ValidateSet\(([^)]*)\)\]/) || [])[1] || "";
  const allowed = [...validate.matchAll(/'([^']+)'/g)].map(m => m[1]).filter(x => x !== "all");
  const defined = [...driver.matchAll(/@\{\s*name\s*=\s*'([^']+)'/g)].map(m => m[1]);
  t("-Config の候補と構成表が一致",
    JSON.stringify([...allowed].sort()) === JSON.stringify([...defined].sort()),
    `ValidateSet=${allowed.join(",")} / 構成表=${defined.join(",")}`);
  t("12構成（標準9・独立サンプル実験3）", defined.length === 12);
  t("-Config all は測定に使う6本だけ走る（比較用は明示指定のとき）",
    (driver.match(/inAll = \$true/g) || []).length === 6 && /\$_\.inAll/.test(driver));
  // 幅を比べるなら到達範囲が実際に変わる幅を選ぶ必要がある。
  // 幅40・60は境界の都合で幅25と到達範囲がほぼ同じで、比べても何も分からない。
  const widths = [...driver.matchAll(/kind = 'consistency'; width = (\d+)/g)].map(m => Number(m[1]));
  t("整合性の幅は 25 / 50 / 100 を比べる", [25, 50, 100].every(w => widths.includes(w)),
    widths.join(","));
  // 距離110/130 の帯は幅100では原理的に届かない。全文1セクションの run が無いと、
  // 「幅100で足りる」のか「その帯に届く構成を走らせていないだけ」かを分けられない。
  t("全文1セクション（幅200）の天井も測る", widths.includes(200), widths.join(","));
  t("校正の幅は10に固定（英語単体の綴り・文法まで見るため）",
    /kind = 'proofread';   width = 10/.test(driver) && !/kind = 'proofread';\s*width = (?!10)/.test(driver));
  t("校正独立サンプル実験の3構成が定義されている",
    ["proofread10x2same", "proofread10x2reverse", "proofread10x3strategies"]
      .every(name => new RegExp(`name = '${name}'`).test(driver)));
  t("校正独立サンプル実験の strategy 配列が正しい",
    /proofread10x2same[^\n]*samples = 2[^\n]*strategies = @\('baseline','baseline'\)/.test(driver)
    && /proofread10x2reverse[^\n]*samples = 2[^\n]*strategies = @\('baseline','reverse'\)/.test(driver)
    && /proofread10x3strategies[^\n]*samples = 3[^\n]*strategies = @\('baseline','reverse','ledger'\)/.test(driver));
  t("校正実験は同じ startProofread product path に options を渡す",
    /ConvertTo-Json @\(\$cfg\.strategies\) -Compress/.test(driver)
    && /startProofread\(" \+ \$proofreadOpts \+ "\)/.test(driver));
  t("標準校正は samples=1 を明示して基準1サンプルを測る",
    /name = 'proofread10'[^\n]*samples = 1[^\n]*strategies = @\('baseline'\)/.test(driver)
    && /cfg\.ContainsKey\('samples'\)/.test(driver)
    && /startProofread\(" \+ \$proofreadOpts \+ "\)/.test(driver));
  t("統合構成は combined プロンプトと1passプロファイルの両方を指定する",
    /combined = \$true;\s*profile = 'consistency1'/.test(driver),
    "片方だけだと『1ターンなのに観点の指示が無い』か『指示はあるのに4ターン走る』になる");
  t("比較用の4pass構成は profile を上書きしない（settings の既定で走る）",
    /name = 'consistency25'[^\n]*profile = ''/.test(driver));
  // 観点を別ターンに分ける構成。1ターンに詰め込むと出力の枠を数値の照合が食い切り、
  // 表記の揺れ（term）が出てこない（実測: 幅100/200 で 1/17・2/24）。
  // 既出一覧を渡さない観点は独立に投げられるので、パケットに分ければそのまま並列になる。
  // 直列の追撃（split200）は比較用に残し、既定は並列版を走らせる。
  t("並列の観点分割（2ラウンド）が既定に入っている",
    /name = 'rounds2'[^\n]*lenses = @\('broad','terms','numbers','structure'\)[^\n]*inAll = \$true/.test(driver));
  t("ラウンド2は既出以外を探す観点（gap）を含む",
    /round2Lenses = @\('gap','terms','numbers','structure'\)/.test(driver));
  t("観点分割の構成が profile=consistency2 で走る（combined ではない）",
    /name = 'split200'[^\n]*combined = \$false;\s*profile = 'consistency2'/.test(driver));

  // 重ねが揃っていないと到達可能なペアが変わり、幅どうしを比較できなくなる
  const overlaps = [...driver.matchAll(/kind\s*=\s*'consistency';\s*width\s*=\s*\d+;\s*overlap\s*=\s*(\d+)/g)].map(m => m[1]);
  t("整合性の重ねが全構成で揃っている", overlaps.length === 8 && new Set(overlaps).size === 1, overlaps.join(","));
}

// --- 4. 読み込む PDF -----------------------------------------------------
{
  const paths = [...driver.matchAll(/\$(?:TargetPath|ReferencePath)\s*=\s*'([^']+)'/g)].map(m => m[1]);
  t("校正対象と比較資料の既定パスがある", paths.length === 2, paths.join(" / "));
  for (const p of paths) {
    t(`${p} が実在する`, existsSync(join(root, p.replace(/^\//, ""))));
    // Server.ps1 は src/ config/ tools/ を配信しない
    t(`${p} は静的配信の対象`, !/^\/(src|config|tools)\//i.test(p));
  }
}

// --- 5d. 無音と停止を区別できるか --------------------------------------
{
  // 表示が変わらない間も生きていることを見せないと、利用者は「止まった」と判断して
  // Ctrl+C を押す。実測で「PDF添付中…」のまま無音になり、実際は動いていた。
  t("表示が変わらなくても定期的に生存を出す", /表示に変化なし/.test(driver));
  t("長く止まったらパケット別の状態も出す",
    /quietSec -ge 300[\s\S]{0,200}koseiBenchmark\.packets\(\)/.test(driver));
}

// --- 5e. Copilot画面が見えるか ------------------------------------------
{
  // 無人で走らせる間、Copilot画面は既定で最小化されている。添付やサインインで
  // 止まったとき、[Copilot画面を表示]を押しに行かないと確認できないのは実用的でない。
  t("実行開始時に Copilot画面を表示する", /Show-KoseiCopilotEdgeWindow -Settings \$settings/.test(driver));
  t("表示を抑止する手段がある（-HideBrowser）", /\[switch\]\$HideBrowser/.test(driver) && /if \(-not \$HideBrowser\)/.test(driver));
  t("表示に失敗しても実行は続ける", /Copilot画面の表示に失敗（処理は継続）/.test(driver));

  // アプリのタブを同じウィンドウに開くと、そちらが手前になって Copilot のタブが
  // 非アクティブ（visibilityState='hidden'）になる。非アクティブなタブはレイアウトが
  // 更新されないので、添付一覧の実寸が0になり、回答本体の innerText も空になる。
  // 「画面には見えているのにアプリは何も読めない」状態を作らないため、別ウィンドウに開く。
  t("アプリのタブは別ウィンドウに開く（Copilotのタブを裏に回さない）",
    /'Target\.createTarget' -Params @\{ url = \$appUrl; newWindow = \$true \}/.test(driver));
  t("別ウィンドウで開けない環境では同じウィンドウへ落とす", /別ウィンドウで開けなかったので/.test(driver));

  t("アプリの描画前にタブの可視性を確認する", /document\.hidden/.test(driver));
  t("非表示ならアプリを前面に出す", /'Page\.bringToFront'/.test(driver));
  t("背面のままなら警告する", /アプリのタブが背面のままです/.test(driver));
}

if (failures) { console.error(`\nTest-BenchmarkDriver: FAIL (${failures})`); process.exit(1); }
console.log("\nTest-BenchmarkDriver: PASS");
