// 利用者に見せる指摘文に、依頼文の中だけの呼び名（REF・TARGET）や伏字の記号を残さない。
import assert from "node:assert/strict";
import { readable } from "../js/serial-planner.mjs";

const en = { translation: true }, ja = { translation: false };
assert.equal(readable("REFでは増加、TARGETでは減少です。", en), "原文では増加、チェック対象では減少です。");
assert.equal(readable("REF1 P.3 と TARGET_CHECK を参照", ja), "元資料 P.3 と チェック対象 を参照");
assert.equal(readable("REFERENCE と PREFIX の表記を確認", en), "REFERENCE と PREFIX の表記を確認");
assert.equal(readable("", en), "");
console.log("Test-UserFacingText: PASS");
