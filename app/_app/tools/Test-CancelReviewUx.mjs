// Test-CancelReviewUx.mjs — js/cancel-review-ux.js の動き
//
// 確かめること:
//   - DOM の変化が続いても、ボタンの走査は1回にまとまる（変化のたびに同期で全ボタンを調べない）
//   - innerText（読むたびに強制レイアウトが起きる）を読まない
//   - 校正の文脈にある「中止」だけを中止ボタンとして扱い、body まで上がって判断しない
//   - 中止のお知らせに閉じるボタンがあり、キーボードでも閉じられ、新しい校正を始めると消える
//   - お知らせの本文は live region（role=status）で、閉じるボタンは含めない
// ブラウザは使わない。必要なだけの小さな DOM をここで用意する。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

const source = readFileSync(join(import.meta.dirname, "..", "js", "cancel-review-ux.js"), "utf8");
const results = [];
const t = (name, ok, detail = "") => results.push({ ok: !!ok, name, detail });

let innerTextReads = 0;
let scans = 0;

class FakeElement {
  constructor(tagName, doc) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.style = {};
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this._text = "";
  }
  get id() { return this.getAttribute("id") || ""; }
  set id(v) { this.setAttribute("id", v); }
  get type() { return this.getAttribute("type") || ""; }
  set type(v) { this.setAttribute("type", v); }
  get title() { return this.getAttribute("title") || ""; }
  set title(v) { this.setAttribute("title", v); }
  get innerText() { innerTextReads++; return this.textContent; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }
  set textContent(v) { for (const c of this.children) c.parentElement = null; this.children = []; this._text = String(v); }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  hasAttribute(k) { return this.attributes.has(k); }
  removeAttribute(k) { this.attributes.delete(k); }
  appendChild(child) { if (child.parentElement) child.remove(); child.parentElement = this; this.children.push(child); return child; }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  remove() { const p = this.parentElement; if (p) { p.children = p.children.filter(c => c !== this); this.parentElement = null; } }
  contains(node) { for (let n = node; n; n = n.parentElement) if (n === this) return true; return false; }
  addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
  dispatch(type, event = {}) { const ev = { type, target: this, stopPropagation() {}, preventDefault() {}, ...event }; for (const fn of this.listeners.get(type) || []) fn(ev); }
  click() { if (!this.disabled) this.dispatch("click"); }
  focus() { this.ownerDocument.activeElement = this; }
  descendants() { return this.children.flatMap(c => [c, ...c.descendants()]); }
  matches(selector) { return selector.split(",").some(part => matchSimple(this, part.trim())); }
  querySelector(selector) { return this.descendants().find(n => n.matches(selector)) || null; }
  querySelectorAll(selector) { return this.descendants().filter(n => n.matches(selector)); }
}
function matchSimple(el, sel) {
  const m = sel.match(/^([a-z]*)((?:\[[^\]]+\])*)$/i);
  if (!m) throw new Error("unsupported selector: " + sel);
  if (m[1] && el.tagName !== m[1].toUpperCase()) return false;
  for (const a of m[2].match(/\[[^\]]+\]/g) || []) {
    const am = a.match(/^\[([\w-]+)(?:(\*?=)"([^"]*)")?\]$/);
    if (!am) throw new Error("unsupported attribute selector: " + a);
    const value = el.getAttribute(am[1]);
    if (value === null) return false;
    if (am[2] === "=" && value !== am[3]) return false;
    if (am[2] === "*=" && !value.includes(am[3])) return false;
  }
  return true;
}

function makeEnv() {
  const timers = [];
  const frames = [];
  const document = {
    readyState: "complete",
    visibilityState: "visible",
    activeElement: null,
    createElement: tag => new FakeElement(tag, document),
    getElementById: id => [document.documentElement, ...document.documentElement.descendants()].find(n => n.id === id) || null,
    querySelectorAll: sel => { if (sel === 'button,[role="button"]') scans++; return document.documentElement.querySelectorAll(sel); },
    addEventListener() {},
  };
  document.documentElement = new FakeElement("html", document);
  document.body = new FakeElement("body", document);
  document.documentElement.appendChild(document.body);
  const fetchCalls = [];
  let nextFetch = () => ({ ok: true, status: 200 });
  const window = {
    fetch: async (input, init) => { fetchCalls.push({ input, init }); return nextFetch(input, init); },
  };
  let observerCallback = null;
  const sandbox = {
    window, document,
    Element: FakeElement,
    MutationObserver: class { constructor(cb) { observerCallback = cb; } observe() {} },
    requestAnimationFrame: fn => frames.push(fn),
    setTimeout: (fn, ms) => timers.push({ fn, ms }),
  };
  vm.runInNewContext(source, sandbox);
  return {
    window, document, fetchCalls,
    setFetch(fn) { nextFetch = fn; },
    mutate(times = 1) { for (let i = 0; i < times; i++) observerCallback([]); },
    flushFrames() { const list = frames.splice(0); list.forEach(fn => fn()); },
    flushTimers() { let guard = 0; while (timers.length && guard++ < 100) timers.shift().fn(); },
    pendingTimers: () => timers.length,
  };
}

function el(doc, tag, attrs = {}, text = "") {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text) node.textContent = text;
  return node;
}

try {
  const env = makeEnv();
  const { document } = env;
  const card = el(document, "div", { id: "autoReviewCard" });
  const heading = el(document, "strong", {}, "校正（原稿との突き合わせ） — 完了 1/4");
  const cancel = el(document, "button", {}, "中止");
  card.append(heading, cancel);
  const dialogCancel = el(document, "button", {}, "キャンセル");
  document.body.append(card, el(document, "p", {}, "校正の設定"), dialogCancel);
  scans = 0; innerTextReads = 0;
  env.flushTimers(); env.flushFrames();

  // 1. 変化が続いても、まとめて1回だけ走査する
  scans = 0;
  env.mutate(50);
  t("DOM が50回変わっても、その場では走査しない", scans === 0, String(scans));
  env.flushFrames();
  env.flushTimers();
  t("まとめた走査は1回だけ", scans === 1, String(scans));
  env.mutate(3); env.flushTimers(); env.flushFrames();
  t("次の変化でもう一度だけ走査する（取りこぼさない）", scans === 2, String(scans));

  // 2. 中止ボタンの判定と装飾は従来どおり、innerText は読まない
  t("校正カードの「中止」を中止ボタンとして扱う",
    cancel.getAttribute("data-kosei-review-cancel") === "true" && cancel.textContent === "校正を中止"
    && cancel.getAttribute("aria-label") === "実行中の校正を中止", cancel.textContent);
  t("中止の案内を添える", !!card.querySelector("[data-kosei-review-cancel-hint]"));
  t("body の文脈だけで、ほかの「キャンセル」を中止ボタンにしない",
    dialogCancel.getAttribute("data-kosei-review-cancel") === null && dialogCancel.textContent === "キャンセル", dialogCancel.textContent);
  t("innerText を読まない（強制レイアウトを起こさない）", innerTextReads === 0, String(innerTextReads));

  // 3. 中止を押したとき: 多重押下を防ぎ、お知らせを出す
  await env.window.fetch("/api/review/cancel", { method: "POST", body: "{}" });
  t("中止の送信中はボタンを押せない", cancel.disabled === true && cancel.textContent === "中止しています…" && cancel.getAttribute("aria-busy") === "true");
  env.flushTimers();
  const notice = document.getElementById("kosei-review-cancel-notice");
  const message = document.getElementById("kosei-review-cancel-notice-message");
  const close = notice && notice.querySelector("[data-kosei-review-cancel-notice-close]");
  // 作ったばかりの live region へは一呼吸おいて書く。その間に届いた「受け付けました」を古い文で上書きしない。
  t("中止のお知らせを出す（待つ間に来た新しい文を上書きしない）", notice && !notice.hidden && /中止を受け付けました/.test(message?.textContent || ""), message?.textContent);
  t("お知らせの本文は role=status の live region", message?.getAttribute("role") === "status" && message?.getAttribute("aria-live") === "polite" && message?.getAttribute("aria-atomic") === "true");
  t("live region に閉じるボタンを含めない", close && !message.contains(close));
  t("閉じるボタンはキーボードで押せる button で、名前がある",
    close && close.tagName === "BUTTON" && close.type === "button" && /閉じる/.test(close.getAttribute("aria-label") || ""));
  close.focus();
  close.click();
  t("閉じるボタンで消える", notice.hidden === true && notice.style.display === "none");
  t("閉じたあとフォーカスを宙に浮かせない", document.activeElement === card, document.activeElement?.tagName);

  // 4. Escape でも閉じられる
  await env.window.fetch("/api/review/cancel", { method: "POST", body: "{}" });
  env.flushTimers();
  t("もう一度中止するとお知らせを出し直す", !notice.hidden && notice.style.display === "flex" && /中止を受け付けました/.test(message.textContent));
  notice.dispatch("keydown", { key: "Escape" });
  t("Escape で閉じられる", notice.hidden === true && notice.style.display === "none");

  // 5. 次の校正を始めたら消える
  await env.window.fetch("/api/review/cancel", { method: "POST", body: "{}" });
  env.flushTimers();
  await env.window.fetch("/api/review/jobs", { method: "POST", body: "{}" });
  t("新しい校正を始めるとお知らせを消す", notice.hidden === true);
  await env.window.fetch("/api/review/cancel", { method: "POST", body: "{}" });
  env.flushTimers();
  await env.window.fetch("/api/review/jobs/0123456789abcdef0123456789abcdef", { method: "GET" });
  t("ジョブ状態の取得ではお知らせを消さない", notice.hidden === false);

  // 6. 中止に失敗したら、ボタンを戻して知らせる
  const failing = makeEnv();
  const card2 = el(failing.document, "div", { id: "autoReviewCard" });
  const cancel2 = el(failing.document, "button", {}, "中止");
  card2.append(el(failing.document, "span", {}, "整合性レビュー中"), cancel2);
  failing.document.body.append(card2);
  failing.mutate(); failing.flushTimers();
  failing.setFetch(() => ({ ok: false, status: 500 }));
  await failing.window.fetch("/api/review/cancel", { method: "POST" });
  failing.flushTimers();
  const notice2 = failing.document.getElementById("kosei-review-cancel-notice");
  t("中止に失敗したらボタンを押せる状態へ戻す", cancel2.disabled === false && cancel2.textContent === "校正を中止");
  t("中止に失敗したら赤枠で知らせる", notice2 && notice2.style.borderColor === "#dc2626"
    && /中止できませんでした/.test(failing.document.getElementById("kosei-review-cancel-notice-message").textContent));
} catch (e) {
  t("最後まで実行できる", false, String(e.stack || e));
}

let failed = 0;
for (const r of results) {
  if (!r.ok) failed++;
  console.log(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}${!r.ok && r.detail ? " — " + r.detail : ""}`);
}
console.log(`\nTest-CancelReviewUx: ${failed ? `FAIL (${failed})` : "PASS"}`);
process.exit(failed ? 1 : 0);
