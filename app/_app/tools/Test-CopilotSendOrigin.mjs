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
const dom = readFileSync(join(here, '..', 'copilot-bridge', 'BridgeDom.js'), 'utf8');
const {execFileSync} = await import('node:child_process');
const guarded = execFileSync('powershell.exe',['-NoProfile','-Command',[
  "$ErrorActionPreference='Stop'",
  ". ./BridgeCommon.ps1",
  ". ./BridgeCdp.ps1",
  "$session=@{}",
  "function Invoke-BridgeCdp($Method,$Params){$script:expression=$Params.expression;@{result=[pscustomobject]@{type='boolean';value=$true}}}",
  "$null=Invoke-BridgePage 'sendButton().click();return true;'",
  '$expression'
].join(';')],{cwd:join(here,'..','copilot-bridge'),encoding:'utf8'}).trim();
let browser;
try { browser = await chromium.launch(); }
catch { browser = await chromium.launch({ channel: 'msedge' }); }
try {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `
    <title>Chat</title><script>window.sent=0;window.retried=0;</script>
    <form><div role="textbox" contenteditable="true">test</div><button type="button" aria-label="Send" onclick="window.sent++">Send</button>
    </form>` }));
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
    await page.evaluate("globalThis.__copilotBridgeDom=()=>{"+dom+";return {sendButton}}");
    const result=await page.evaluate(guarded);
    assert.equal(result,trusted.has(origin)?true:'copilot-bridge:untrusted-origin');
    assert.equal(await page.evaluate(()=>window.sent),trusted.has(origin)?1:0,origin);
  }
  console.log('Test-CopilotSendOrigin: PASS (send, 11 same-target origin transitions incl. copilot.cloud.microsoft, no external requests)');
} finally { await browser.close(); }
