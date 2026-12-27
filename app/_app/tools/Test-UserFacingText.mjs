// 利用者に見せる指摘文に、依頼文の中だけの呼び名（REF・TARGET）や伏字の記号を残さない。
import assert from "node:assert/strict";
import { readable } from "../js/serial-planner.mjs";

const en = { translation: true }, ja = { translation: false };
assert.equal(readable("REFでは増加、TARGETでは減少です。", en), "原文では増加、チェック対象では減少です。");
assert.equal(readable("REF1 P.3 と TARGET_CHECK を参照", ja), "元資料 P.3 と チェック対象 を参照");
assert.equal(readable("REFERENCE と PREFIX の表記を確認", en), "REFERENCE と PREFIX の表記を確認");
assert.equal(readable("", en), "");
assert.equal(readable("原文と異なる数値記号になっています。", en), "原文と異なる数値になっています。");
assert.equal(readable("数値の記号が違います。記号の不一致は誤りです。", en), "数値が違います。数値の不一致は誤りです。");
assert.equal(readable("同じ人数を指すため、記号の不一致は誤りです。", en, true), "同じ人数を指すため、数値の不一致は誤りです。");
assert.equal(readable("異なる記号です。記号の違いがあります。", en, true), "異なる数値です。数値の違いがあります。");
for (const text of ["通貨記号が違う", "単位記号の抜け", "マイナス符号の不一致", "プラス記号の違い", "パーセント記号の不一致", "マイナス記号の不一致", "通貨に異なる記号を使用"]) assert.equal(readable(text, en, true), text);
assert.equal(readable("句読点と記号の違い", ja), "句読点と記号の違い");
console.log("Test-UserFacingText: PASS");
