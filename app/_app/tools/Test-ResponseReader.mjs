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
  await page.setContent('<div data-content="ai-message">旧回答</div><div data-content="user-message">依頼 KOSEI_END</div><div data-testid="thinking">思考</div>');
  assert.equal((await evaluate('latest()')).text, '');
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend','<article data-message-author-role="assistant"><pre><button>コピー</button><code>{"findings":[]}</code></pre><div data-testid="thinking">非表示</div></article><button>Stop generating</button>'));
  const response = await evaluate('latest()');
  assert.equal(response.text, '{"findings":[]}');
  assert.equal(response.busy, true);
  await page.evaluate(() => document.querySelector('body > button').innerText = 'Stop sharing');
  assert.equal((await evaluate('latest()')).busy, false);
  console.log('PASS response isolation and stop state');
} finally { await browser.close(); }
