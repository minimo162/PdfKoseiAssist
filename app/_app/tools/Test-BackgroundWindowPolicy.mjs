// Background window policy and per-worker failure regression checks.
// The UI is intentionally not inspected here: this checkout's UI may be
// deployed independently, while the CDP/worker contract is enforced here.

import fs from "node:fs";

const review = fs.readFileSync(new URL("../src/ReviewJob.ps1", import.meta.url), "utf8");

if (!review.includes("$State.needs_user_visibility = $true") || !review.includes("$State.mode = 'needs_user_visibility'")) {
  throw new Error("ReviewJob上位へneeds_user_visibilityを伝播していない");
}
if (!review.includes("-Status 'paused'")) throw new Error("後続packetを一時停止していない");
if (!/worker_stop\s*=\s*\[hashtable\]::Synchronized/.test(review)) throw new Error("worker単位の停止状態がない");
if (!review.includes("$Shared.worker_stop[[string]$WorkerIndex] = $true")) throw new Error("失敗workerを局所停止していない");
if (!/stop_reasons\s*=\s*\[hashtable\]::Synchronized/.test(review) || !review.includes("$Shared.stop_reasons[[string]$WorkerIndex]")) throw new Error("worker停止理由がない");
if (!review.includes("function Set-KoseiPacketTerminalStatus") || !review.includes("Set-KoseiPacketTerminalStatus -State $State -Index")) throw new Error("terminal metadata helperがない");
if (!review.includes("stopReason -eq 'needs_user_visibility'") || !review.includes("@('queued','running') -contains [string]$packet.status")) throw new Error("visibility停止の残queued保持がない");
if (review.includes("$Shared.fatal") || review.includes("$shared.fatal")) throw new Error("worker失敗がジョブ全体のfatalへ昇格している");
if (review.includes("ワーカー用ウィンドウを用意できないため逐次で実行します")) throw new Error("並列窓失敗を暗黙に逐列化している");
if (!review.includes("$State.packets_done = [int]$State.packets_done + 1")) throw new Error("terminal counter更新がない");
const waitStart = review.indexOf("function Wait-KoseiWorkerHandles {");
const waitEnd = review.indexOf("\nfunction Stop-KoseiJob", waitStart + 10);
const wait = review.slice(waitStart, waitEnd > waitStart ? waitEnd : undefined);
const gate = wait.indexOf("if ($h.Async.IsCompleted)");
const stopRead = wait.indexOf("$Shared.stop_reasons");
if (gate < 0 || (stopRead >= 0 && stopRead < gate)) throw new Error("stopReasonをAsync完了前に先読みしている");
if (!/EndInvoke[\s\S]{0,260}\$Shared\.stop_reasons/.test(wait)) throw new Error("EndInvoke後のstopReason再読がない");


console.log("Test-BackgroundWindowPolicy: PASS");
