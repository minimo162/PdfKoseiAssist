// Test-ShutdownEndpoint.mjs — 終了エンドポイントの安全条件を検証する。
//
// PowerShell/HttpListenerをこの環境で起動しなくても、公開経路が誤って
// GET/外部Origin/実行中ジョブを受理しないことを静的に回帰検証する。

import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const server = readFileSync(join(here, "..", "src", "Server.ps1"), "utf8");
const indexPath = join(here, "..", "index.html");
let index = "";
try { index = readFileSync(indexPath, "utf8"); } catch {}

async function testExit(mode, confirmed, ackOk, repeatId = false) {
  const id = "a".repeat(32), chain = "b".repeat(32);
  const ack = "/api/review/jobs/" + id + "/ack";
  const state = mode === null ? { recoverable: false } : { id, mode, recovery_chain_id: chain, recoverable: true,
    result_retained: true, recovery_acknowledged: false, input_retained_for_resume: false };
  const posts = [];
  let stopped = false, acknowledged = false;
  const context = {
    window: { confirm: () => confirmed }, els: { exitAppBtn: {} },
    appStopped: false, autoReviewRunning: false, fullRunActive: false, lastAutoJobState: null,
    showAppStoppedState() { stopped = true; }, showToast() {},
    async fetch(url, options = {}) {
      if (options.method === "POST") posts.push(url);
      if (url === "/api/review/recoverable") return Response.json(acknowledged && !repeatId ? { recoverable: false } : state);
      if (url === ack) {
        const body = JSON.parse(options.body);
        acknowledged = ackOk && body.job_id === id && body.chain_id === chain && !body.discard_cancelled_only;
        return Response.json({ok: acknowledged, acknowledged}, {status: acknowledged ? 200 : 409});
      }
      if (url === "/__shutdown") {
        const ok = !state.recoverable || acknowledged;
        return Response.json({ok}, {status: ok ? 200 : 409});
      }
      throw new Error(url);
    },
  };
  const start = index.indexOf("    async function waitForAutoReviewStop(");
  const end = index.indexOf("    async function pollReadyState(", start);
  await runInNewContext(index.slice(start, end) + "\nrequestAppExit()", context);
  const active = ["queued", "running"].includes(mode);
  if (repeatId) return acknowledged && !stopped && posts.length === 1 && posts[0] === ack;
  const expected = mode === null ? ["/__shutdown"] : confirmed && !active ? (ackOk ? [ack, "/__shutdown"] : [ack]) : [];
  return stopped === (confirmed && !active && ackOk) && JSON.stringify(posts) === JSON.stringify(expected);
}

async function testExitSequence(mode, multiple, active, readyAt = 0) {
  const job = "/api/review/jobs/";
  const cancel = "/api/review/cancel";
  const shutdown = "/__shutdown";
  const retained = (id, chain, mode) => ({
    id: id.repeat(32), recovery_chain_id: chain.repeat(32), mode,
    recoverable: true, result_retained: true, recovery_acknowledged: false,
    cancel_requested: true, recovery_checkpoint_ready: true,
  });
  const current = retained("a", "b", mode);
  const pending = [current];
  if (multiple) pending.push(retained("c", "d", "error"));
  const scoped = mode === "cancelled";
  const expected = active ? [cancel] : [];
  const shouldStop = mode !== "running" && readyAt < 30000;
  if (shouldStop) {
    expected.push(job + current.id + "/ack");
    if (multiple && !scoped) expected.push(job + pending[1].id + "/ack");
    expected.push(shutdown);
  }
  const posts = [];
  let stopped = false, polls = 0, now = 0, toast = "", sawUnready = false;
  function snapshot(state) {
    if (state !== current) return state;
    const ready = now >= readyAt;
    if (!ready) sawUnready = true;
    return { ...state, recovery_checkpoint_ready: ready };
  }
  const context = {
    window: { confirm: () => true }, els: { exitAppBtn: {} },
    appStopped: false, autoReviewRunning: active, fullRunActive: false,
    autoReviewJobId: current.id, lastAutoJobState: active ? { id: current.id, mode: "running" } : { ...current, recovery_checkpoint_ready: readyAt === 0 },
    Date: { now: () => now }, setTimeout(resolve, ms) { now += ms; resolve(); },
    showAppStoppedState() { stopped = true; }, showToast(message) { toast = message; },
    async fetch(url, options = {}) {
      if (options.method === "POST") posts.push(url);
      if (url === cancel) return Response.json({ ok: true });
      if (url === job + current.id) {
        polls++;
        return Response.json(polls === 1 || mode === "running" ? { id: current.id, mode: "running" } : snapshot(current));
      }
      const next = pending[0];
      if (url === "/api/review/recoverable") return Response.json(next ? snapshot(next) : { recoverable: false });
      const body = JSON.parse(options.body);
      if (next && url === job + next.id + "/ack") {
        if (next === current && now < readyAt) {
          return Response.json({ error: "保持確立前", code: "recovery_not_ready" }, { status: 409 });
        }
        const ok = body.job_id === next.id && body.chain_id === next.recovery_chain_id &&
          (scoped ? body.discard_cancelled_only === true : !("discard_cancelled_only" in body));
        if (ok) pending.shift();
        return Response.json({ acknowledged: ok }, { status: ok ? 200 : 409 });
      }
      if (url === shutdown) {
        const ok = scoped ? body.shutdown_intent_job_id === current.id &&
          body.shutdown_intent_chain_id === current.recovery_chain_id && !pending.includes(current)
          : !pending.length && !body.shutdown_intent_job_id && !body.shutdown_intent_chain_id;
        return Response.json({ ok }, { status: ok ? 200 : 409 });
      }
      throw new Error(url);
    },
  };
  const cancelCode = index.slice(index.indexOf("    async function cancelAutoReview("), index.indexOf("    let lastAutoPayloadByPacket"));
  const exitCode = index.slice(index.indexOf("    function isDurableCancelledCheckpoint("), index.indexOf("    async function pollReadyState("));
  await runInNewContext(cancelCode + exitCode + "requestAppExit()", context);
  if (readyAt > 0) {
    if (!sawUnready || now > 30000) return false;
    if (!shouldStop && (stopped || !toast || context.els.exitAppBtn.disabled !== false ||
        context.els.exitAppBtn.textContent !== "アプリを終了" || (active && now !== 30000))) return false;
  }
  return (!active || polls >= 2) && stopped === shouldStop && JSON.stringify(posts) === JSON.stringify(expected);
}

const serverChecks = [
  ["終了はPOSTだけ", server.includes("if ($method -ne 'POST')") && server.includes("StatusCode 405")],
  ["終了要求はloopback限定", server.includes("Test-KoseiLocalShutdownRequest") && server.includes("IPAddress]::IsLoopback")],
  ["Originは欠落/null/別originを拒否", server.includes("[string]::IsNullOrWhiteSpace($origin)") && server.includes("originUri.Scheme -ne $serverUri.Scheme") && server.includes("originUri.Host -ne $serverUri.Host") && server.includes("originUri.AbsolutePath -ne '/'")],
  ["実行中ジョブを409で保護", server.includes("StatusCode 409") && server.includes("active_job = $true")],
  ["復旧保持中ジョブを409で保護", server.includes("recoverable_job = $true")],
  ["中止済みジョブだけをscoped ACK", server.includes("Acknowledge-KoseiCancelledShutdownCheckpoint") && server.includes("discard_cancelled_only")],
  ["終了要求はjob/chain metadataを検証", server.includes("shutdown_intent_chain_id") && server.includes("shutdown_discard_approved")],
];

// index.html は配布用に生成する巨大な単一ファイルで、軽量なソース配布物では
// プレースホルダーになることがある。その場合もサーバー側の回帰検証は実行し、
// 実体がある checkout/CI では UI の静的検証も必ず実行する。
const uiChecks = index.length >= 1000 ? [
  ["UIは起動中の描画をゲートする", index.includes("kosei-startup-gate") && index.includes('data-kosei-startup="booting"')],
  ["UIは起動成功を明示する", index.includes("__koseiMarkStartupReady") && index.includes("15000")],
  ["UIは終了前に確認する", index.includes("window.confirm(prompt)")],
  ["UIは校正中に先にcancelする", index.includes("await cancelAutoReview()") && index.includes("waitForAutoReviewStop")],
  ["UIは中止済みcheckpointをscoped ACKする", index.includes("discard_cancelled_only") && index.includes("shutdown_intent_chain_id")],
  ["UIは停止後に明示状態へ切り替える", index.includes("showAppStoppedState") && index.includes("dataset.koseiStartup = \"stopped\"")],
  ["停止成功後だけタブ閉じる操作を有効化", index.includes("このタブを閉じる") && index.includes("panel.append(closeTab)") && index.includes("closeTab.focus")],
  ["タブを閉じられない場合は手動操作を案内", index.includes("window.close()") && index.includes("このタブは手動で閉じてください")],
] : [];
if (!uiChecks.length) console.log("  skip UI assertions: full index.html is not present in this checkout");
if (uiChecks.length) {
  uiChecks.push(["repeated retained id blocks shutdown", await testExit("done", true, true, true)]);
  for (const mode of ["done", "error", "needs_user_visibility", "running", "cancelled"]) {
    uiChecks.push(["running -> " + mode, await testExitSequence(mode, mode === "cancelled", true)]);
  }
  uiChecks.push(["multiple retained jobs", await testExitSequence("done", true, false)]);
  for (const mode of ["done", "error"]) {
    uiChecks.push(["running -> " + mode + " waits for checkpoint before ACK", await testExitSequence(mode, false, true, 1500)]);
  }
  uiChecks.push(["checkpoint timeout preserves result", await testExitSequence("done", false, true, Infinity)]);
  uiChecks.push(["unready recoverable blocks ACK", await testExitSequence("done", false, false, Infinity)]);
  for (const mode of ["error", "done", "needs_user_visibility", "cancelled", "queued", "running"]) {
    uiChecks.push(["終了時のACKと停止順 " + mode, await testExit(mode, true, true)]);
  }
  uiChecks.push(["保持結果がなければ直接終了", await testExit(null, true, true)]);
  uiChecks.push(["ACK失敗時は停止しない", await testExit("error", true, false)]);
  uiChecks.push(["終了確認の拒否で送信しない", await testExit("done", false, true)]);
}
const checks = [...serverChecks, ...uiChecks];

let failed = 0;
for (const [label, ok] of checks) {
  if (ok) console.log(`  ok   ${label}`);
  else { failed++; console.error(`  FAIL ${label}`); }
}
if (failed) { console.error(`\nTest-ShutdownEndpoint: FAIL (${failed})`); process.exit(1); }
console.log("\nTest-ShutdownEndpoint: PASS");
