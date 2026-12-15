import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let chromium;
try { ({ chromium } = await import('playwright')); } catch {}
for (const root of [process.env.PDF_KOSEI_PLAYWRIGHT_DIR,
  ...(!chromium ? [execSync('npm root -g', { encoding: 'utf8' }).trim()] : [])]) {
  if (chromium || !root) continue;
  try { ({ chromium } = await import(pathToFileURL(join(root, 'playwright', 'index.mjs')).href)); } catch {}
}
assert.ok(chromium, 'Playwright required; set PDF_KOSEI_PLAYWRIGHT_DIR to its node_modules directory');
const here = dirname(fileURLToPath(import.meta.url));
const dom = readFileSync(join(here, '..', 'copilot-bridge', 'BridgeDom.js'), 'utf8');
let browser;
try { browser = await chromium.launch(); }
catch { browser = await chromium.launch({ channel: 'msedge' }); }
try {
  const page = await browser.newPage({serviceWorkers:'block'});
  await page.route('**/*', route => route.abort());
  const evaluate = expr => page.evaluate('(()=>{' + dom + '\nreturn ' + expr + '})()');
  await page.setContent('<form><div contenteditable="true" role="textbox">校正</div><span data-testid="attachment-chip">原稿.pdf</span><span data-testid="attachment-chip" hidden>比較.pdf</span></form>');
  const tray = () => evaluate("tray(['原稿.pdf','比較.pdf'],false,[],false)");
  assert.equal(await tray(), 'waiting');
  await page.evaluate(() => document.querySelector('[hidden]').hidden=false);
  assert.equal(await tray(), 'done');
  await page.evaluate(() => document.querySelector('span').innerText='比較.pdf');
  assert.equal(await tray(), 'waiting');
  console.log('PASS visible, hidden and duplicate attachment chips');
} finally { await browser.close(); }
