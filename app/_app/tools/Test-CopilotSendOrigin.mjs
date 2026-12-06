// Execute production click scripts in a real browser; every URL is fulfilled
// locally, including the synthetic M365 origin. No account or external send.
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
const source = readFileSync(join(here, '..', 'src', 'CopilotClient.ps1'), 'utf8');
function script(name) {
  const body = source.split(`function ${name} {`)[1].split('\nfunction ')[0];
  const match = body.match(/@'\r?\n([\s\S]*?)\r?\n'@/);
  assert.ok(match, `production script for ${name}`);
  // 設定URL https://m365.cloud.microsoft/chat/ のときに製品が渡す信頼オリジン（移行ペア）と、共通部品を差し込む。
  return match[1]
    .replace('/*__KOSEI_DOM__*/', prelude)
    .replaceAll('__ALLOWED_ORIGINS__', JSON.stringify(['https://m365.cloud.microsoft', 'https://copilot.cloud.microsoft']))
    .replaceAll('__INPUT_SELS__', JSON.stringify(['#m365-chat-editor-target-element']));
}
const prelude = (source.match(/\$script:KoseiPageJsPrelude = @'\r?\n([\s\S]*?)\r?\n'@/) || [])[1];
assert.ok(prelude, 'shared page-script prelude');
const scripts = ['Invoke-KoseiClickSend', 'Invoke-KoseiSameChatRetry'].map(script);
let browser;
try { browser = await chromium.launch(); }
catch { browser = await chromium.launch({ channel: 'msedge' }); }
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <title>Chat</title><script>window.sent=0;window.retried=0;</script>
    <button aria-label="Send" onclick="window.sent++">Send</button>
    <button aria-label="Retry" onclick="window.retried++">Retry</button>` }));
  const page = await context.newPage();
  // copilot.cloud.microsoft は m365.cloud.microsoft の移行先（MC1462915）で、同じ信頼グループとして送れる。
  // それ以外（サブドメイン・別ポート・http・認証画面・紛らわしいホスト）は従来どおり拒否する。
  const trusted = new Set(['https://m365.cloud.microsoft', 'https://copilot.cloud.microsoft']);
  for (const origin of ['https://m365.cloud.microsoft', 'https://example.invalid',
    'https://m365.cloud.microsoft.example.invalid', 'http://m365.cloud.microsoft',
    'https://m365.cloud.microsoft:444', 'https://login.microsoftonline.com',
    'https://copilot.cloud.microsoft', 'https://evil.copilot.cloud.microsoft',
    'https://copilot.cloud.microsoft.example.invalid', 'http://copilot.cloud.microsoft',
    'https://m365.cloud.microsoft']) {
    // Same page/target, different origin: models redirects before the click.
    await page.goto(`${origin}/chat/`);
    if (trusted.has(origin)) {
      for (const js of scripts) await page.evaluate(js);
      assert.deepEqual(await page.evaluate(() => [window.sent, window.retried]), [1, 1], origin);
    } else {
      for (const js of scripts) await assert.rejects(page.evaluate(js), /origin changed/);
      assert.deepEqual(await page.evaluate(() => [window.sent, window.retried]), [0, 0]);
    }
  }
  console.log('Test-CopilotSendOrigin: PASS (send + retry, 11 same-target origin transitions incl. copilot.cloud.microsoft, no external requests)');
} finally { await browser.close(); }
