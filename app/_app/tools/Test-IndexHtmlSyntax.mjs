// 画面の入口（index.html）と js/ の部品が、構文エラーなく、足りない部品なしに読み込めることを確かめる。
//
//   node tools/Test-IndexHtmlSyntax.mjs
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(root, "index.html"), "utf8");
let failed = 0;
const t = (name, run) => { try { const detail = run(); if (detail) throw new Error(detail); console.log("  ok   " + name); } catch (error) { failed++; console.error("  FAIL " + name + "\n       " + String(error.stderr || error.message)); } };

const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/g)].filter(m => !/application\/json/.test(m[1]));
for (const [i, m] of inline.entries()) t(`index.html 内のスクリプト ${i + 1}`, () => { if (!/type="module"/.test(m[1])) new Script(m[2]); });
const linked = [...html.matchAll(/(?:src|href)="((?:js|css|pdfjs|pdflib)\/[^"?#]+)/g)].map(m => m[1]);
t("画面の本体と見た目を読み込む", () => linked.includes("js/app-ui.mjs") && linked.includes("css/app.css") ? "" : linked.join(", "));
for (const path of new Set(linked)) t(path + " がある", () => existsSync(join(root, path)) ? "" : "ありません");

// 入口からたどれる部品を、すべて構文検査する。
const seen = new Set(), queue = linked.filter(path => /^js\/.*\.mjs$/.test(path)).map(path => join(root, path));
while (queue.length) {
  const file = resolve(queue.pop());
  if (seen.has(file) || !existsSync(file)) continue;
  seen.add(file);
  const source = readFileSync(file, "utf8"), name = file.slice(resolve(root).length + 1).replace(/\\/g, "/");
  t(name + " の構文", () => { execFileSync(process.execPath, ["--check", file], { stdio: "pipe" }); });
  for (const m of source.matchAll(/^\s*(?:import|export)\b[^;'"]*?\bfrom\s*['"](\.[^'"]+)['"]|\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/gm)) {
    const next = resolve(dirname(file), m[1] || m[2]);
    t(`${name} → ${m[1] || m[2]}`, () => existsSync(next) ? "" : "読み込み先がありません");
    if (/[\\/]js[\\/][^\\/]+\.mjs$/.test(next)) queue.push(next);
  }
}
t("入口から主要な部品へたどれる", () => ["app-ui", "engine-controller", "serial-planner", "doc-loaders", "local-checks", "answer-checks", "report-exporter"].filter(n => ![...seen].some(f => f.endsWith(n + ".mjs"))).join(", "));
// 使わなくなった部品を知らせる（失敗にはしない）。
console.log("  note 入口から使われていない部品: " + readdirSync(join(root, "js")).filter(n => n.endsWith(".mjs") && !seen.has(resolve(root, "js", n))).join(", "));

console.log(`\nTest-IndexHtmlSyntax: ${failed ? `FAIL (${failed})` : "PASS"}`);
process.exit(failed ? 1 : 0);
