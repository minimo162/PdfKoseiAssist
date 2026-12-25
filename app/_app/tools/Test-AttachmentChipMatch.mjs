// 添付チップの照合: 拡張子を省く表示では、同じチップに名前と種類の両方が出ているときだけ送信へ進む。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../copilot-bridge/BridgeDom.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const pick = name => { const start = source.indexOf(`function ${name}(`), end = source.indexOf('\n}\n', start); assert.ok(start >= 0 && end > start, `${name} が見つかりません`); return source.slice(start, end + 2); };
const matchesChip = new Function(`const all=(_,root)=>root.descendants();${['attachmentName', 'chipTypeMatches', 'matchesChip'].map(pick).join('\n')};return matchesChip;`)();

function element({ text = '', attributes = {}, children = [] } = {}) {
  return { children, title: attributes.title || '', innerText: children.length ? children.map(child => child.innerText).join('\n') : text, getAttribute: key => attributes[key] ?? null, descendants() { return children.flatMap(child => [child, ...child.descendants()]); } };
}
const chip = (...parts) => element({ children: parts.map(part => element(typeof part === 'string' ? { text: part } : part)) });
const check = (node, name = 'kosei_check_aa.txt') => matchesChip(node, name, true);

for (const [node, why] of [
  [chip('kosei_check_AA.txt'), '拡張子つきの完全一致'],
  [chip('kosei_check_AA.txt', 'TXT'), '拡張子つき＋種類'],
  [chip('kosei_check_AA', 'TXT'), '名前＋TXT'],
  [chip('kosei_check_AA', 'テキスト ファイル'), '名前＋日本語の種類'],
  [chip('kosei_check_AA', { attributes: { 'aria-label': 'Text file' } }), '名前＋アイコンの種類'],
  [chip({ attributes: { title: 'kosei_check_AA.txt を削除' } }), '削除ボタンの名前'],
]) assert.equal(check(node), true, why);
for (const [node, why] of [
  [chip('kosei_check_AA'), '名前だけ（種類が分からない）'],
  [chip('kosei_check_AA', 'PDF'), '種類が違う'],
  [chip('kosei_check_AA', 'Word'), '種類が違う'],
  [chip('kosei_check_AB', 'TXT'), '名前が違う'],
  [chip('kosei_check_AA.pdf'), '拡張子が違う'],
  [chip('kosei_check_A', 'TXT'), '名前が途中まで'],
  [chip('TXT'), '種類だけ'],
  [chip(''), '空のチップ'],
]) assert.equal(check(node), false, why);
// 名前そのものが種類の語と同じファイルは、名前と種類が別々に出ているときだけ合う。
assert.equal(check(chip('text'), 'text.txt'), false);
assert.equal(check(chip('text', 'TXT'), 'text.txt'), true);
// 種類が別のチップに出ていても、合わせて数えない。
assert.equal([chip('kosei_check_AA'), chip('other', 'TXT')].some(node => check(node)), false);
console.log('Test-AttachmentChipMatch: ok');
