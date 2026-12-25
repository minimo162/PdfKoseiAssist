// Test-MaskedTextMode.mjs — マスキングの配線が3層そろっているかを検証する。
//
//   node tools/Test-MaskedTextMode.mjs
//
// クライアント（index.html）・サーバ（Server.ps1）・ジョブ実行（ReviewJob.ps1）の
// どれか1つでも欠けると「テキストは伏せたのにPDFは素通り」になる。
// 一番まずい壊れ方なので、3層それぞれを別に押さえる。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const read = f => readFileSync(join(here, "..", f), "utf8");
const server = read("src/Server.ps1"), job = read("src/ReviewJob.ps1"), settings = read("src/Settings.ps1");
let bad = 0;
const t = (n, c, d) => { if (c) console.log("  ok   " + n); else { bad++; console.error("  FAIL " + n); if (d !== undefined) console.error("       " + d); } };

// --- 設定 ---------------------------------------------------------------
t("設定に何が書かれていても masked-text に固定する", /\$defaults\.copilot_attach_mode = 'masked-text'/.test(settings));

// --- サーバ（多層防御） -------------------------------------------------
t("Server.ps1 は masked-text 以外の投入を断る", /if \(\$attachMode -and \$attachMode -cne 'masked-text'\) \{ throw/.test(server));
t("ジョブは必ず masked-text で始める", /Start-KoseiReviewJob [^\r\n]*-AttachMode 'masked-text'/.test(server));
t("届いた原本は保存せず、捨てたことをログに残す", /原本ファイルは保存も送信もしません/.test(server) && !/FromBase64String\(\[string\]\$p\.pdf_base64/.test(server));

// --- ジョブ実行 ---------------------------------------------------------
t("ジョブの開始は masked-text だけを受け付ける", /if \(\$mode -cne 'masked-text'\) \{ throw/.test(job));
t("送信の直前でも masked-text 以外を止める", /\[string\]\$State\.attach_mode -cne 'masked-text'\) \{ throw/.test(job));
{
  const attach = [...job.matchAll(/\$attach = ([^\r\n]*)/g)].map(m => m[1]);
  t("添付は伏字済みの本文1つだけ", attach.length === 2 && attach.includes("@([string]$Packet.text_path)") && attach.includes("@()"), attach.join(" / "));
  t("伏せていない本文をチャット欄へつなぐ経路が無い", !/===TEXT_SIDECAR===/.test(job));
}
t("それでも pdf_path が来たら警告する", /masked-text なのに pdf_path があります/.test(job));

if (bad) { console.error(`\nTest-MaskedTextMode: FAIL (${bad})`); process.exit(1); }
console.log("\nTest-MaskedTextMode: PASS");
