// Test-Issue170Regression.mjs — 指摘レポートの「確認済み」が開き直すと消える (#170)
//
// report-server.ps1 は以前、起動のたびに空いているポートで待ち受けた（今は同じレポートなら同じポート。
// 使えないときは別のポート）。localStorage はポートごとに分かれるので、開き直すと前回の「確認済み」が読めなかった。確認状況は展開フォルダの
// 確認状況.json に保存する（GET/PUT /__report-state）。ここでは次を確かめる。
//   - 開き直しても（別のポートになっても）、1回目で保存した確認状況を読める
//   - トークン無し・Host違い・上限超え・パスの抜け出しの書き込みは拒否される
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import net from "node:net";
import { buildReportFiles } from "../js/report-exporter.mjs";

const STATE_NAME = "確認状況.json";

const results = [];
const t = (name, ok, detail = "") => results.push({ ok: !!ok, name, detail });

// ---- report-server.ps1 ------------------------------------------------------

function rawRequest(port, head, body = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let finished = false;
    const sock = net.connect(port, "127.0.0.1");
    const finish = () => {
      if (finished) return;
      finished = true;
      const text = Buffer.concat(chunks).toString("utf8");
      const m = text.match(/^HTTP\/1\.1 (\d{3})/);
      const idx = text.indexOf("\r\n\r\n");
      resolve({ status: m ? Number(m[1]) : 0, body: idx >= 0 ? text.slice(idx + 4) : "" });
    };
    sock.on("connect", () => sock.write(Buffer.concat([Buffer.from(head, "latin1"), body])));
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", finish);
    sock.on("close", finish);
    sock.on("error", (e) => (chunks.length ? finish() : reject(e)));
    sock.setTimeout(10_000, () => sock.destroy(new Error("socket timeout")));
  });
}

function stateRequest(port, { method = "PUT", path = "/__report-state", host = `127.0.0.1:${port}`, token, body = "", contentLength } = {}) {
  const bytes = Buffer.from(body, "utf8");
  const head = [
    `${method} ${path} HTTP/1.1`,
    `Host: ${host}`,
    "Content-Type: application/json",
    token == null ? null : `X-Report-Token: ${token}`,
    `Content-Length: ${contentLength ?? bytes.length}`,
    "Connection: close",
    "", "",
  ].filter((x) => x !== null).join("\r\n");
  return rawRequest(port, head, contentLength == null ? bytes : Buffer.alloc(0));
}

async function startServer(dir) {
  const child = spawn("powershell.exe", [
    "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", join(dir, "report-server.ps1"), "-NoBrowser",
  ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (c) => { stderr += c; });
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for REPORT_URL " + stderr)), 15_000);
    const output = createInterface({ input: child.stdout });
    output.on("line", (line) => {
      if (!line.startsWith("REPORT_URL=")) return;
      clearTimeout(timer);
      output.close();
      resolve(line.slice("REPORT_URL=".length));
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Server exited before startup (${code}) ${stderr}`)));
  });
  const parsed = new URL(url);
  return { child, url, port: Number(parsed.port), token: parsed.searchParams.get("t") || "" };
}

function stopServer(server) {
  if (!server || server.child.exitCode != null || server.child.signalCode != null) return Promise.resolve();
  return new Promise((resolve) => { server.child.once("exit", resolve); server.child.kill(); });
}

const exportedAt = "2026-09-25T01:02:03.000Z";
const tempRoot = mkdtempSync(join(tmpdir(), "kosei-issue170-"));
const reportDir = join(tempRoot, "report");
mkdirSync(reportDir);
let first, second, third;
try {
  const { files } = await buildReportFiles({ target: { fileName: "a.txt", format: "txt", unitCount: 1, units: [] } }, { css: "" });
  const serverText = new TextDecoder().decode(files.find((f) => f.name === "_data/report-server.ps1").bytes);
  // 生成スクリプトは BOM なしで書き出す。PowerShell 5.1 は BOM なしを ANSI として読むので、
  // 日本語を直接書くとファイル名が化ける。
  t("report-server.ps1 に日本語を直接書いていない", !/[^\x00-\x7f]/.test(serverText));
  writeFileSync(join(reportDir, "指摘レポート.html"), "<!doctype html><meta charset=utf-8><title>report-ok</title>");
  writeFileSync(join(reportDir, "report-server.ps1"), serverText);

  first = await startServer(reportDir);
  t("開くURLに起動ごとのトークン ?t= が付く", /^[0-9a-f]{32}$/.test(first.token), first.url);
  const page = await fetch(first.url);
  t("トークン付きURLでもレポートが開く", page.ok && (await page.text()).includes("report-ok"), String(page.status));

  const empty = await fetch(new URL("/__report-state", first.url));
  t("保存が無いときは GET /__report-state が {} を返す", empty.ok && (await empty.text()).trim() === "{}", String(empty.status));

  const good = JSON.stringify({ exported_at: exportedAt, done: ["1", "5"], updated_at: "2026-09-25T02:00:00.000Z" });
  const noToken = await stateRequest(first.port, { body: good });
  t("トークンが無い書き込みは拒否される", noToken.status === 403, String(noToken.status));
  const badToken = await stateRequest(first.port, { body: good, token: "0".repeat(32) });
  t("トークンが違う書き込みは拒否される", badToken.status === 403, String(badToken.status));
  const badHost = await stateRequest(first.port, { body: good, token: first.token, host: `localhost:${first.port}` });
  t("Host が 127.0.0.1:<port> でない書き込みは拒否される", badHost.status === 403, String(badHost.status));
  const evilHost = await stateRequest(first.port, { body: good, token: first.token, host: "evil.example" });
  t("他サイトの Host (DNS rebinding) の書き込みは拒否される", evilHost.status === 403, String(evilHost.status));
  const tooLarge = await stateRequest(first.port, { token: first.token, contentLength: 1024 * 1024 + 1 });
  t("1MB を超える本文は拒否される", tooLarge.status === 413, String(tooLarge.status));
  const notJson = await stateRequest(first.port, { body: "not json", token: first.token });
  t("JSON でない本文は拒否される", notJson.status === 400, String(notJson.status));
  const escapes = [];
  for (const path of [
    "/../" + encodeURIComponent(STATE_NAME),
    "/__report-state/../../" + encodeURIComponent(STATE_NAME),
    "/..%2F" + encodeURIComponent(STATE_NAME),
    "/" + encodeURIComponent(STATE_NAME),
  ]) {
    const r = await stateRequest(first.port, { body: good, token: first.token, path });
    escapes.push(`${path}=${r.status}`);
    if (r.status >= 200 && r.status < 300) escapes.push("ACCEPTED");
  }
  t("/__report-state 以外（../ を含むパス等）への書き込みは拒否される",
    !escapes.includes("ACCEPTED") && !existsSync(join(tempRoot, STATE_NAME)), escapes.join(" "));
  t("拒否した書き込みでは確認状況.json を作らない", !existsSync(join(reportDir, "_data", STATE_NAME)));

  const saved = await stateRequest(first.port, { body: good, token: first.token });
  t("正しいトークンと Host の書き込みは受け付ける", saved.status === 200, `${saved.status} ${saved.body}`);
  t("展開フォルダの 確認状況.json に保存される",
    existsSync(join(reportDir, "_data", STATE_NAME)) && JSON.parse(readFileSync(join(reportDir, "_data", STATE_NAME), "utf8")).done.join(",") === "1,5");
  const updated = JSON.stringify({ exported_at: exportedAt, done: ["1", "5", "7"], updated_at: "2026-09-25T02:01:00.000Z" });
  const saved2 = await stateRequest(first.port, { method: "POST", body: updated, token: first.token });
  t("既存の 確認状況.json を置き換えられる", saved2.status === 200
    && JSON.parse(readFileSync(join(reportDir, "_data", STATE_NAME), "utf8")).done.join(",") === "1,5,7", String(saved2.status));
  t("一時ファイル .tmp が残らない", !readdirSync(reportDir).some((f) => f.endsWith(".tmp")), readdirSync(reportDir).join(","));
  const firstToken = first.token, firstPort = first.port;
  await stopServer(first);

  // 2回目。同じレポートは同じポートで開き直す（ブラウザに同じページと分かり、古いタブへ開き直しを知らせられる）。
  second = await startServer(reportDir);
  t("2回目も同じポートで起動する", second.port === firstPort, `${firstPort} -> ${second.port}`);
  t("2回目はトークンも変わる", second.token && second.token !== firstToken);
  const reread = await fetch(new URL("/__report-state", second.url));
  const rereadJson = reread.ok ? await reread.json() : null;
  t("2回目の起動でも1回目の確認状況を読める",
    rereadJson && rereadJson.exported_at === exportedAt && rereadJson.done.join(",") === "1,5,7", JSON.stringify(rereadJson));
  const stale = await stateRequest(second.port, { body: good, token: firstToken });
  t("前回の起動のトークンでは書き込めない", stale.status === 403, String(stale.status));
  await stopServer(second);

  // いつものポートがほかで使われていれば、別のポートで起動する（横取りしない）。確認状況はファイルから読めるので失われない。
  const blocker = net.createServer();
  await new Promise((resolve, reject) => { blocker.once("error", reject); blocker.listen(firstPort, "127.0.0.1", resolve); });
  try {
    third = await startServer(reportDir);
    t("いつものポートが使われていれば別のポートで起動する", third.port !== firstPort, `${firstPort} -> ${third.port}`);
    const moved = await fetch(new URL("/__report-state", third.url));
    const movedJson = moved.ok ? await moved.json() : null;
    t("別のポートでも確認状況を読める", movedJson && movedJson.done.join(",") === "1,5,7", JSON.stringify(movedJson));
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
  }
} catch (e) {
  t("report-server.ps1 の検査を最後まで実行できる", false, String(e.stack || e));
} finally {
  await stopServer(first);
  await stopServer(second);
  await stopServer(third);
  rmSync(tempRoot, { recursive: true, force: true });
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${!r.ok && r.detail ? " — " + r.detail : ""}`);
}
console.log(`Test-Issue170Regression: ${results.length - failed}/${results.length} passed`);
if (failed) process.exitCode = 1;
