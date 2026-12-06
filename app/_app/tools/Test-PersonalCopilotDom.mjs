// Test-PersonalCopilotDom.mjs
//
// 個人用 Copilot（copilot.microsoft.com → copilot.com）と新しい M365 Copilot の実 DOM（Phase 1 実測 2026-12）を
// 再現したフィクスチャに、CopilotClient.ps1 の**本番のページ内JS**（共通部品・セレクタ・信頼オリジンを
// PowerShell 側で展開したそのもの）を mini-dom 上で実行して挙動を確かめる。書き写しはしない。
//
// 確かめること:
//   - 画面判定: es=UnauthClick 等のクエリでサインイン要と誤判定しない／本物のサインインURLは従来どおり true
//               入力欄（role=textbox「…送信する」）やラッパー div[tabindex] を送信ボタンと誤認しない
//               未サインインのランディングの textarea#unauth-prompt-input を入力欄として採らない
//   - 新規チャット: 「チャット」の開閉ボタン・「新しいボイス チャットを開始」を押さない／空の新規画面は already_fresh
//   - 生成中判定: 完了後も残る loading-message・PlusMenuButtonLoading・添付スケルトンで generating にしない
//   - 回答取得: ユーザー発話の chatOutput を回答として読まない
//   - 再試行: 「もう一度お試しください 使用中 自動」を押し、サジェストは押さない
//   - 添付: 仮ボタン→Loading→PlusMenuButton の確定を待って押し、「ファイルのアップロード」を選ぶ（クラウドは避ける）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createDocument, makeContext, parseHtmlInto } from './mini-dom.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(ROOT, 'src');

// --- 本番の展開済みページ内JSを PowerShell から取り出す（個人設定・職場設定の2通り） ---
const capturePs = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = '${SRC.replace(/'/g, "''")}'
. (Join-Path $src 'CopilotClient.ps1')
. (Join-Path $src 'Settings.ps1')
function Write-KoseiLog {}
function Start-Sleep {}
function Assert-KoseiPromptSendAllowed {}
function Invoke-KoseiCdpNavigate {}
$script:captured = New-Object System.Collections.Generic.List[string]
function Invoke-KoseiCdpEval { param($WebSocketUrl, $Expression, $TimeoutSeconds) $script:captured.Add([string]$Expression); throw 'captured' }
function Invoke-KoseiCdpReadEval { param($WebSocketUrl, $Expression, $TimeoutSeconds, $Label) $script:captured.Add([string]$Expression); throw 'captured' }
function Get-First([scriptblock]$Block) { $script:captured.Clear(); try { & $Block | Out-Null } catch {} ; if ($script:captured.Count -lt 1) { throw 'no expression captured' }; return $script:captured[0] }
$out = [ordered]@{}
foreach ($kind in @('personal','work')) {
    $s = Get-KoseiDefaultSettings
    if ($kind -eq 'personal') { $s.copilot_url = 'https://copilot.microsoft.com/' }
    $o = [ordered]@{}
    $o.screen = Get-First { Get-KoseiCopilotScreenState -WsUrl 'ws://t' -Settings $s }
    $o.fresh = Get-First { Invoke-KoseiFreshChat -WsUrl 'ws://t' -Settings $s }
    $o.send = Get-First { Invoke-KoseiClickSend -WsUrl 'ws://t' -Settings $s }
    $o.retry = Get-First { Invoke-KoseiSameChatRetry -WsUrl 'ws://t' -Settings $s }
    $o.attachSnap = Get-First { Get-KoseiAttachmentSnapshot -WsUrl 'ws://t' -Settings $s -ExpectedNames @('packet.pdf') }
    $o.origins = Get-KoseiTrustedCopilotOriginsJson -Settings $s
    $o.chooser = (Expand-KoseiPageJs -Template $script:KoseiFileChooserClickJs).Replace('__INPUT_SELS__', (Get-KoseiChatInputSelectorsJson -Settings $s))
    $o.attachReady = (Expand-KoseiPageJs -Template $script:KoseiAttachReadinessJs).Replace('__FILE_SELS__', (ConvertTo-KoseiJsonStringArray -Values @([string](Get-KoseiSelector -Settings $s -Name 'file_input'), [string](Get-KoseiSelector -Settings $s -Name 'file_input_fallback'))))
    $out[$kind] = $o
}
$out.generation = Get-First { Get-KoseiCopilotGenerationState -WsUrl 'ws://t' }
$out.reader = Get-First { Get-KoseiLatestResponseText -WsUrl 'ws://t' }
$out.snapshot = Get-First { Get-KoseiAssistantSnapshot -WsUrl 'ws://t' }
$json = ConvertTo-Json -InputObject $out -Depth 5 -Compress
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
`;
const encoded = Buffer.from(capturePs, 'utf16le').toString('base64');
const raw = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const JS = JSON.parse(Buffer.from(raw.trim(), 'base64').toString('utf8'));
for (const k of ['screen', 'fresh', 'send', 'retry', 'chooser', 'attachReady', 'attachSnap']) {
  for (const kind of ['personal', 'work']) {
    assert.ok(JS[kind][k] && JS[kind][k].includes('kosei-dom:begin'), `${kind}.${k} expression captured`);
    assert.ok(!/__[A-Z][A-Z_]+__/.test(JS[kind][k]), `${kind}.${k} placeholders substituted`);
  }
}
for (const k of ['generation', 'reader', 'snapshot']) assert.ok(!/__[A-Z][A-Z_]+__/.test(JS[k]), `${k} placeholders substituted`);

const results = [];
const test = async (name, fn) => {
  try { await fn(); results.push({ ok: true, name }); }
  catch (error) { results.push({ ok: false, name, detail: error && error.stack ? error.stack : String(error) }); }
};
const run = (expr, doc, extra) => vm.runInNewContext(expr, makeContext(doc, extra), { timeout: 5000 });
const runJson = (expr, doc, extra) => JSON.parse(run(expr, doc, extra));

// --- フィクスチャ（Phase 1 実測 DOM の要約。アカウント名等は入れない） ---
const PERSONAL_CHAT = 'https://copilot.com/chat?fromcode=abc123&refOrigin=Other&es=UnauthClick';
const PERSONAL_CONV = 'https://copilot.com/chat/conversation/00000000-0000-0000-0000-000000000001?fromcode=abc123&refOrigin=Other&es=UnauthClick';

const attachButtonHtml = state => ({
  placeholder: '<button type="button" data-testid="chat-input-attach-button" class="fui-Button fui-MenuButton fai-bebop" aria-label="追加"></button>',
  loading: '<button type="button" aria-label="ソースの追加と管理" aria-busy="true" data-testid="PlusMenuButtonLoading" disabled="" aria-expanded="false"></button>',
  ready: '<button type="button" aria-label="ソースの追加と管理" data-testid="PlusMenuButton" class="fx-Button" role="button" aria-haspopup="menu" id="menu_r_v_"></button>',
  none: ''
})[state];

const sidebarHtml = ({ newChat = true, collapsed = false } = {}) => `
<nav>
  <button type="button" data-testid="nav-toggle-button" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? 'サイド バーの展開' : 'サイド バーを折りたたむ'}"></button>
  ${newChat ? '<a type="a" aria-current="false" href="/chat?fromcode=abc123&amp;refOrigin=Other&amp;es=UnauthClick" class="fui-NavItem fai-CopilotNavItem spa-link" aria-label="新しいチャット">' + (collapsed ? '' : '新しいチャット') + '</a>' : ''}
  <a href="/chat/all?fromcode=abc123" aria-label="チャットを検索します"></a>
  <button type="button" class="fai-SplitCopilotNavCategoryItem__navCategoryItem">チャット</button>
  <div class="R09Rd0JW" role="button" tabindex="0" aria-label="USER, 個人用アカウント"></div>
</nav>`;

const composerHtml = ({ inputText = '', send = '', attach = 'ready', fileInput = true, attachments = '', skeleton = false } = {}) => `
<div class="composer-outer">
  ${fileInput ? '<input id="upload-file-button" type="file" multiple accept=".pdf,application/pdf,.txt,text/plain,.md,text/markdown">' : ''}
  <div><div id="m365-chat-input-shared-container">
    <div class="fai-BebopLiteChatInput">
      <div class="fai-BebopLiteChatInput__attachments">${skeleton ? '<div role="progressbar" aria-busy="true" aria-hidden="true" class="fx-Skeleton" data-testid="attachment-list-loading"></div>' : ''}${attachments}</div>
      <div class="fai-BebopLiteChatInput__inputWrapper">
        <span role="textbox" contenteditable="true" tabindex="0" id="m365-chat-editor-target-element" data-lexical-editor="true" aria-label="Copilot にメッセージを送信する" data-placeholder="Copilot にメッセージを送信する" spellcheck="false" dir="ltr">${inputText}</span>
        ${attachButtonHtml(attach)}
        <button type="button" aria-label="ディクテーションを開始"></button>
        ${send ? `<button type="submit" aria-label="${send}" class="fui-Button fai-SendButton fai-BebopLiteChatInput__send"></button>` : '<button type="button" aria-label="新しいボイス チャットを開始"></button>'}
      </div>
    </div>
  </div></div>
</div>`;

const messageHtml = ({ user = '', reply = null, busy = false, suggestion = '' } = {}) => `
<div data-testid="MessageListContainer">
  <div data-testid="m365-chat-llm-web-ui-chat-message">
    <div data-testid="chatQuestion"><div class="fai-UserMessage fai-BebopUserMessage" role="article">
      <h5 class="fai-UserMessage__accessibleHeading">You said: </h5>
      <div class="fai-UserMessage__message"><div data-testid="chatOutput">${user}</div></div>
    </div></div>
    ${reply === null ? '' : `
    <div data-testid="copilot-message-div"><div data-testid="copilot-message-reply-div">
      <div class="fai-CopilotMessage" role="article"${busy ? ' aria-busy="true"' : ''}>
        <h6 class="fai-CopilotMessage__accessibleHeading">Copilot said: </h6>
        <div class="fai-CopilotMessage__content">
          <div data-testid="chat-response-message"></div>
          <div tabindex="-1" data-testid="loading-message"><div data-testid="lastChatMessage">
            <div data-testid="markdown-reply" data-message-id="msg-1" aria-hidden="${busy ? 'true' : 'false'}">${reply}</div>
          </div></div>
        </div>
        ${busy ? '' : `<div class="fai-CopilotMessage__actions" role="toolbar">
          <button type="button" data-testid="CopyButtonTestId" aria-label="応答のコピー"></button>
          <button type="button" class="fai-FeedbackButtons__positiveFeedbackButton" aria-label="気に入った点がある"></button>
          <button type="button" class="fai-FeedbackButtons__negativeFeedbackButton" aria-label="不満な点がある"></button>
          <button type="button" aria-label="もう一度お試しください 使用中 自動">自動</button>
          <button type="button" data-testid="overflow-menu-button" aria-label="その他のオプション"></button>
        </div>`}
      </div>
    </div>
    ${suggestion ? `<button type="button" data-testid="chat-suggestion">${suggestion}</button>` : ''}
    </div>`}
  </div>
</div>`;

const personalPage = ({ url = PERSONAL_CHAT, title = 'Microsoft Copilot', sidebar = {}, composer = {}, messages = '', extra = '' } = {}) => createDocument({
  url, title,
  html: `<div id="m365-copilot-app-layout-main" tabindex="-1">${sidebarHtml(sidebar)}<main>
    <button type="button" aria-label="一時的なチャット">一時的なチャット</button>${extra}
    ${messages}${composerHtml(composer)}</main></div>`
});

// =====================================================================
// 画面判定（Get-KoseiCopilotScreenState）
// =====================================================================
await test('screen: 個人設定で copilot.com/chat?…es=UnauthClick は信頼オリジン・サインイン不要・準備完了', () => {
  const s = runJson(JS.personal.screen, personalPage());
  assert.equal(s.onTrustedOrigin, true);
  assert.equal(s.signin_required, false);
  assert.equal(s.inputEditable, true);
  assert.equal(s.ready, true);
  assert.equal(s.selector, '#m365-chat-editor-target-element');
});

await test('screen: 送信ボタンの無い空欄で、入力欄（…送信する）やラッパー div[tabindex] を送信ボタンにしない', () => {
  const s = runJson(JS.personal.screen, personalPage());
  assert.equal(s.sendExists, false);
  assert.equal(s.composerSend, false);
});

await test('screen: 入力後の .fai-SendButton[type=submit][aria-label=送信] は送信ボタン', () => {
  const s = runJson(JS.personal.screen, personalPage({ composer: { inputText: 'テスト', send: '送信' } }));
  assert.equal(s.sendExists, true);
  assert.equal(s.composerSend, true);
});

await test('screen: 生成中の停止ボタン（生成を停止する）は送信ボタンではない', () => {
  const s = runJson(JS.personal.screen, personalPage({ composer: { send: '生成を停止する' } }));
  assert.equal(s.sendExists, false);
});

await test('screen: 添付ボタン 3 段階（仮→Loading→PlusMenuButton）を区別し、仮・Loading の間は attachLoading', () => {
  const ph = runJson(JS.personal.screen, personalPage({ composer: { attach: 'placeholder', fileInput: false } }));
  assert.equal(ph.attachLoading, true); assert.equal(ph.attachExists, false); assert.equal(ph.attachButtonExists, true);
  assert.equal(ph.ready, true, '画面ゲートは入力欄が使えれば通す（テキストだけの送信を遅らせない）');
  const ld = runJson(JS.personal.screen, personalPage({ composer: { attach: 'loading' } }));
  assert.equal(ld.attachLoading, true); assert.equal(ld.attachExists, true);
  const ok = runJson(JS.personal.screen, personalPage({ composer: { attach: 'ready' } }));
  assert.equal(ok.attachLoading, false); assert.equal(ok.attachButtonExists, true); assert.equal(ok.composerAttach, true);
});

await test('screen: 職場設定のまま個人 Copilot に着地しても信頼しない（es=UnauthClick でサインイン要とも誤判定しない）', () => {
  const s = runJson(JS.work.screen, personalPage());
  assert.equal(s.onTrustedOrigin, false);
  assert.equal(s.signin_required, false);
});

await test('screen: 個人設定のまま職場 M365 に着地しても信頼しない', () => {
  const s = runJson(JS.personal.screen, personalPage({ url: 'https://copilot.cloud.microsoft/chat?redirfrom=mcmToCcm' }));
  assert.equal(s.onTrustedOrigin, false);
  const w = runJson(JS.work.screen, personalPage({ url: 'https://copilot.cloud.microsoft/chat?redirfrom=mcmToCcm' }));
  assert.equal(w.onTrustedOrigin, true);
});

await test('screen: 未サインインのランディング（textarea#unauth-prompt-input・サインインボタン）はサインイン要', () => {
  const doc = createDocument({
    url: 'https://copilot.com/ja-jp/', title: 'Microsoft Copilot | サインイン',
    html: `<header><button type="button" aria-label="サインイン" data-bi-cn="GlobalNav_Account_cont">ME</button></header>
      <main><textarea id="unauth-prompt-input" aria-label="Copilot に質問する"></textarea>
      <a href="https://copilot.com/login?es=Click" id="copilotcom-hero-signin" role="button" aria-label="サインイン">サインイン</a>
      <a id="copilotcom-module-work-1" href="https://m365.cloud.microsoft/chat">Chat に移動</a></main>`
  });
  const s = runJson(JS.personal.screen, doc);
  assert.equal(s.inputVisible, false, 'unauth-prompt-input は入力欄ではない');
  assert.equal(s.signin_required, true);
  assert.equal(s.ready, false);
});

await test('screen: 本物のサインインURLは従来どおりサインイン要', () => {
  for (const url of [
    'https://login.live.com/oauth20_authorize.srf?client_id=x&redirect_uri=https%3a%2f%2fcopilot.com',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x',
    'https://sts.contoso.example/adfs/ls/?wa=wsignin1.0',
    'https://idp.contoso.example/common/oauth2/v2.0/authorize?client_id=x',
    'https://idp.contoso.example/app/login.htm',
    'https://idp.contoso.example/start?login_hint=x'
  ]) {
    const doc = createDocument({ url, title: '続行', html: '<main><button type="button">次へ</button></main>' });
    for (const kind of ['personal', 'work']) {
      const s = runJson(JS[kind].screen, doc);
      assert.equal(s.signin_required, true, `${kind}: ${url}`);
    }
  }
});

await test('screen: 信頼オリジン外でもクエリ値・語の一部（UnauthClick / author / oauthor）ではサインイン要にしない', () => {
  for (const url of [
    'https://copilot.com/chat?fromcode=abc&refOrigin=Other&es=UnauthClick',
    'https://example.invalid/chat?es=UnauthClick',
    'https://example.invalid/authors/list?q=auth',
    'https://example.invalid/chat?ref=signin'
  ]) {
    const doc = createDocument({ url, title: 'x', html: composerHtml({ attach: 'ready' }) });
    const s = runJson(JS.work.screen, doc);
    assert.equal(s.signin_required, false, url);
  }
});

await test('screen: 職場の ?auth=2 は従来どおりサインイン要にしない', () => {
  const doc = createDocument({ url: 'https://m365.cloud.microsoft/chat/?auth=2', title: 'Microsoft 365 Copilot', html: composerHtml({ attach: 'ready' }) });
  const s = runJson(JS.work.screen, doc);
  assert.equal(s.onTrustedOrigin, true);
  assert.equal(s.signin_required, false);
  assert.equal(s.ready, true);
  const bare = createDocument({ url: 'https://m365.cloud.microsoft/chat/?auth=2', title: 'Microsoft 365 Copilot', html: '<main></main>' });
  assert.equal(runJson(JS.work.screen, bare).signin_required, false);
});

// =====================================================================
// 新規チャット（Invoke-KoseiFreshChat）
// =====================================================================
await test('fresh: 空の新規画面（/chat・会話なし・添付なし・入力なし）は押さずに already_fresh', () => {
  const doc = personalPage();
  const r = runJson(JS.personal.fresh, doc);
  assert.equal(r.alreadyFresh, true);
  assert.equal(r.clicked, false);
  assert.equal(doc.clickLog.length, 0);
});

await test('fresh: 会話中はサイドバーの a[aria-label=新しいチャット] だけを押す（ボイス・「チャット」開閉は押さない）', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'テスト', reply: 'OK' }) });
  const r = runJson(JS.personal.fresh, doc);
  assert.equal(r.clicked, true);
  assert.equal(doc.clickLog.length, 1);
  assert.equal(doc.clickLog[0].getAttribute('aria-label'), '新しいチャット');
  assert.equal(doc.clickLog[0].localName, 'a');
});

await test('fresh: サイドバーを畳んでも残る新しいチャットのアイコンを押す', () => {
  const doc = personalPage({ url: PERSONAL_CONV, sidebar: { collapsed: true }, messages: messageHtml({ user: 'テスト', reply: 'OK' }) });
  const r = runJson(JS.personal.fresh, doc);
  assert.equal(r.clicked, true);
  assert.equal(doc.clickLog[0].getAttribute('aria-label'), '新しいチャット');
});

await test('fresh: 新しいチャットが無ければ何も押さず（Page.navigate へ）、紛らわしい要素は候補にもしない', () => {
  const doc = personalPage({
    url: PERSONAL_CONV, sidebar: { newChat: false }, messages: messageHtml({ user: 'テスト', reply: 'OK', suggestion: '別のチャットの話題を試して' }),
    extra: '<button type="button" data-testid="share-button" aria-label="チャットを共有する"></button><button id="faq-item-4" type="button">05/ Copilot Chat は何ですか</button>'
  });
  const r = runJson(JS.personal.fresh, doc);
  assert.equal(r.clicked, false);
  assert.equal(r.alreadyFresh ?? false, false);
  assert.deepEqual(r.candidates, []);
  assert.equal(doc.clickLog.length, 0);
});

await test('fresh: /chat でも入力が残っている・一時的なチャットが有効なら already_fresh にしない', () => {
  const typed = personalPage({ composer: { inputText: '書きかけ' } });
  const r1 = runJson(JS.personal.fresh, typed);
  assert.notEqual(r1.alreadyFresh, true); assert.equal(r1.clicked, true);
  const temp = personalPage({ extra: '<button type="button" aria-label="一時的なチャット" aria-pressed="true"></button>' });
  const r2 = runJson(JS.personal.fresh, temp);
  assert.notEqual(r2.alreadyFresh, true); assert.equal(r2.clicked, true);
  assert.equal(temp.clickLog[0].getAttribute('aria-label'), '新しいチャット');
});

await test('fresh: 添付が残っている /chat は already_fresh にしない', () => {
  const doc = personalPage({ composer: { attachments: '<div focusgroup="toolbar inline wrap" aria-label="添付ファイル" class="fx-AttachmentList"><div id="x" aria-label="sample.pdf" data-overflow-item="true" class="fx-Attachment"></div></div>' } });
  const r = runJson(JS.personal.fresh, doc);
  assert.notEqual(r.alreadyFresh, true);
});

await test('fresh: 信頼外のオリジン（サインインページ・設定と別グループ）では何も押さず untrusted_origin を返す', () => {
  const login = createDocument({
    url: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id=x', title: 'サインイン',
    html: '<main><a href="/chat" aria-label="新しいチャット">新しいチャット</a><button type="button" data-testid="new-chat-button">New chat</button></main>'
  });
  for (const kind of ['personal', 'work']) {
    const r = runJson(JS[kind].fresh, login);
    assert.equal(r.untrustedOrigin, true, kind);
    assert.equal(r.clicked, false, kind);
    assert.notEqual(r.alreadyFresh, true, kind);
  }
  assert.equal(login.clickLog.length, 0);
  // 職場設定のまま個人 Copilot の会話に着地しても、個人側の「新しいチャット」は押さない。
  const personal = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'テスト', reply: 'OK' }) });
  const w = runJson(JS.work.fresh, personal);
  assert.equal(w.untrustedOrigin, true);
  assert.equal(personal.clickLog.length, 0);
});

await test('fresh: 信頼オリジン（copilot.cloud.microsoft / 個人 copilot.com）では従来どおり新しいチャットを押す', () => {
  const work = personalPage({ url: 'https://copilot.cloud.microsoft/chat/conversation/x?redirfrom=mcmToCcm', messages: messageHtml({ user: 'テスト', reply: 'OK' }) });
  const w = runJson(JS.work.fresh, work);
  assert.notEqual(w.untrustedOrigin, true);
  assert.equal(w.clicked, true);
  assert.equal(work.clickLog[0].getAttribute('aria-label'), '新しいチャット');
  const personal = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'テスト', reply: 'OK' }) });
  const p = runJson(JS.personal.fresh, personal);
  assert.equal(p.clicked, true);
});

// =====================================================================
// 添付スナップショット（Get-KoseiAttachmentSnapshot・期待名つき）
// =====================================================================
await test('attach: 添付0件の /chat に残る空の fai-BebopLiteChatInput__attachments を残留添付1件と数えない', () => {
  // 実 DOM（2026-12 実測）: 高さ0・aria-label なし・子要素なし・テキストなし。
  const doc = personalPage({ url: 'https://copilot.cloud.microsoft/chat/' });
  const wrapper = doc.querySelector('.fai-BebopLiteChatInput__attachments');
  wrapper.setAttribute('class', 'fai-BebopLiteChatInput__attachments r9m1ed1 ___112abrh f1ng84yb f11gcy0p');
  for (const kind of ['personal', 'work']) {
    const s = runJson(JS[kind].attachSnap, doc);
    assert.equal(s.count, 0, `${kind}: ${JSON.stringify(s.items)} via ${s.usedItemSelector}`);
  }
  // 読み込み中のスケルトンだけが入った入れ物も添付ではない。
  const sk = runJson(JS.work.attachSnap, personalPage({ url: 'https://copilot.cloud.microsoft/chat/', composer: { skeleton: true } }));
  assert.equal(sk.count, 0, JSON.stringify(sk.items));
});

await test('attach: 実チップ（focusgroup の添付ファイル配下の data-overflow-item[aria-label]）は従来どおり1件として名前つきで検出する', () => {
  const chips = '<div focusgroup="toolbar inline wrap" aria-label="添付ファイル" class="fx-AttachmentList"><div id="c1" aria-label="packet.pdf" data-overflow-item="true" class="fx-Attachment"><button type="button" aria-label="添付ファイル packet.pdf を削除する"></button></div></div>';
  for (const url of ['https://copilot.cloud.microsoft/chat/', PERSONAL_CHAT]) {
    const s = runJson(JS.work.attachSnap, personalPage({ url, composer: { attachments: chips } }));
    assert.equal(s.count, 1, `${url}: ${JSON.stringify(s.items)}`);
    assert.ok(s.items[0].names.includes('packet.pdf'), JSON.stringify(s.items));
    assert.match(s.usedItemSelector, /data-overflow-item/);
  }
});

await test('attach: 入れ物の中の名前つきチップ（クラス名だけの汎用 fallback）は検出し、空の兄弟ノードは数えない', () => {
  const attachments = '<div class="x-AttachmentChip"><span>packet.pdf</span></div><div class="x-AttachmentChip"></div>';
  const s = runJson(JS.work.attachSnap, personalPage({ url: 'https://copilot.cloud.microsoft/chat/', composer: { attachments } }));
  assert.equal(s.count, 1, JSON.stringify(s.items));
  assert.ok(s.items[0].names.includes('packet.pdf'), JSON.stringify(s.items));
});

// =====================================================================
// 生成中判定（Get-KoseiCopilotGenerationState）
// =====================================================================
await test('generation: 完了後も残る loading-message・PlusMenuButtonLoading・添付スケルトンでは生成中にしない', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'テスト', reply: 'OK' }), composer: { attach: 'loading', skeleton: true } });
  const g = runJson(JS.generation, doc);
  assert.equal(g.generating, false);
  assert.equal(g.streaming, false);
  assert.equal(g.stop, false);
});

await test('generation: .fai-CopilotMessage[aria-busy] と停止ボタンは生成中', () => {
  const busy = personalPage({ messages: messageHtml({ user: 'テスト', reply: '', busy: true }) });
  const g1 = runJson(JS.generation, busy);
  assert.equal(g1.generating, true); assert.equal(g1.streaming, true);
  const stop = personalPage({ messages: messageHtml({ user: 'テスト' }), composer: { send: '生成を停止する' } });
  const g2 = runJson(JS.generation, stop);
  assert.equal(g2.generating, true); assert.equal(g2.stop, true);
});

await test('generation: メッセージ領域の中の aria-busy は生成中（旧来の UI 互換）', () => {
  const doc = createDocument({ url: 'https://m365.cloud.microsoft/chat/', html: '<div data-content="ai-message"><div class="body" aria-busy="true">…</div></div>' });
  assert.equal(runJson(JS.generation, doc).generating, true);
});

// =====================================================================
// 回答取得（Get-KoseiLatestResponseText / Get-KoseiAssistantSnapshot）
// =====================================================================
const PROMPT_ECHO = '{"packet_id":"P1","findings":[]} KOSEI_END';
await test('reader: 回答到着前、ユーザー発話の chatOutput（依頼文の KOSEI_END）を回答として読まない', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: PROMPT_ECHO }) });
  const r = runJson(JS.reader, doc);
  assert.equal(r.text, '');
  const snap = runJson(JS.snapshot, doc);
  assert.equal(snap.state, 'empty');
  assert.ok(snap.matches.every(m => !m.latest_text.includes('KOSEI_END')));
});

await test('reader: 回答は markdown-reply の本文だけ（loading-message ラッパー越しでも読める）', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: PROMPT_ECHO, reply: 'OK' }) });
  const r = runJson(JS.reader, doc);
  assert.equal(r.text, 'OK');
  assert.equal(r.bodySelector, '[data-testid="markdown-reply"]', '外枠に一致しても中の本文要素を読む');
  const snap = runJson(JS.snapshot, doc);
  assert.equal(snap.state, 'ready');
  assert.ok(snap.matches.every(m => !m.latest_text.includes('KOSEI_END')));
});

// =====================================================================
// 再試行（Invoke-KoseiSameChatRetry）・送信（Invoke-KoseiClickSend）
// =====================================================================
await test('retry: 「もう一度お試しください 使用中 自動」を押し、後ろのサジェストは押さない', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'x', reply: 'OK', suggestion: 'もう一度お試しください、別の言い方で' }) });
  const r = run(JS.personal.retry, doc);
  assert.equal(r, true);
  assert.equal(doc.clickLog.length, 1);
  assert.equal(doc.clickLog[0].getAttribute('aria-label'), 'もう一度お試しください 使用中 自動');
});

await test('retry/send: 職場設定のまま個人 Copilot では押さずに止める（クロスグループ）', () => {
  const doc = personalPage({ url: PERSONAL_CONV, messages: messageHtml({ user: 'x', reply: 'OK' }), composer: { inputText: 'x', send: '送信' } });
  assert.throws(() => run(JS.work.retry, doc), /origin changed/);
  assert.throws(() => run(JS.work.send, doc), /origin changed/);
  assert.equal(doc.clickLog.length, 0);
});

await test('send: 入力後は .fai-SendButton を押す。送信ボタンが無い空欄では入力欄を押さない', () => {
  const doc = personalPage({ composer: { inputText: 'テスト', send: '送信' } });
  const r = runJson(JS.personal.send, doc);
  assert.equal(r.clicked, true);
  assert.ok(doc.clickLog[0].matches('.fai-SendButton'));
  const empty = personalPage();
  const r2 = runJson(JS.personal.send, empty);
  assert.equal(r2.clicked, false);
  assert.equal(r2.sendSeen, false);
  assert.equal(empty.clickLog.length, 0);
});

// =====================================================================
// 添付（KoseiFileChooserClickJs / KoseiAttachReadinessJs）
// =====================================================================
const fastTimers = { setTimeout: (fn, ms) => setTimeout(fn, Math.max(1, Math.floor((ms || 0) / 50))) };
const installMenu = (doc, button) => {
  button.onclick = () => {
    parseHtmlInto(doc, doc.body, `<div data-testid="PlusMenuPopover" role="menu">
      <div role="menuitem" data-testid="PlusMenuItemAttachContent">コンテンツの追加</div>
      <div role="menuitem">クラウド ファイルを添付</div>
      <div role="menuitem">ファイルのアップロード</div>
      <div role="menuitem" data-testid="ConvergeToolsSourcesItemresearcher">リサーチ ツール</div></div>`);
  };
};

await test('attach: Loading 中は確定を待ってから PlusMenuButton を押し、「ファイルのアップロード」を選ぶ（クラウドは避ける）', async () => {
  const doc = personalPage({ composer: { attach: 'loading' } });
  const loading = doc.querySelector('[data-testid="PlusMenuButtonLoading"]');
  setTimeout(() => {
    loading.setAttribute('data-testid', 'PlusMenuButton'); loading.removeAttribute('aria-busy'); loading.removeAttribute('disabled');
    installMenu(doc, loading);
  }, 20);
  const r = JSON.parse(await run(JS.personal.chooser, doc, fastTimers));
  assert.equal(r.clicked, true, JSON.stringify(r));
  assert.equal(r.menuClicked, true);
  assert.equal(r.menuLabel, 'ファイルのアップロード');
  assert.equal(doc.clickLog[0].getAttribute('data-testid'), 'PlusMenuButton');
  assert.equal(doc.clickLog.length, 2);
});

await test('attach: 仮ボタン（追加）だけのまま確定しなければ、最後の手段として仮ボタンを押す', async () => {
  const doc = personalPage({ composer: { attach: 'placeholder', fileInput: false } });
  installMenu(doc, doc.querySelector('[data-testid="chat-input-attach-button"]'));
  const r = JSON.parse(await run(JS.personal.chooser, doc, fastTimers));
  assert.equal(r.clicked, true);
  assert.equal(r.menuLabel, 'ファイルのアップロード');
  assert.equal(doc.clickLog[0].getAttribute('data-testid'), 'chat-input-attach-button');
});

await test('attach: 添付ボタンが無ければ押さない（チップの削除ボタンを添付ボタンと誤認しない）', async () => {
  const doc = personalPage({ composer: { attach: 'none', attachments: '<div class="fx-Attachment" data-overflow-item="true" aria-label="a.pdf"><button aria-label="添付ファイル a.pdf を削除する" class="fx-Attachment__dismissButton"></button></div>' } });
  const r = JSON.parse(await run(JS.personal.chooser, doc, fastTimers));
  assert.equal(r.clicked, false);
  assert.equal(r.reason, 'attach-button-not-found');
  assert.equal(doc.clickLog.length, 0);
});

await test('attach: 準備状態（file input の遅延出現と添付ボタン 3 段階）を読み分ける', () => {
  const s1 = runJson(JS.personal.attachReady, personalPage({ composer: { attach: 'placeholder', fileInput: false } }));
  assert.deepEqual([s1.fileInput, s1.placeholder, s1.loading, s1.ready], [false, true, false, false]);
  const s2 = runJson(JS.personal.attachReady, personalPage({ composer: { attach: 'placeholder', fileInput: true } }));
  assert.deepEqual([s2.fileInput, s2.placeholder], [true, true]);
  const s3 = runJson(JS.personal.attachReady, personalPage({ composer: { attach: 'loading', fileInput: true } }));
  assert.deepEqual([s3.fileInput, s3.loading], [true, true]);
  const s4 = runJson(JS.personal.attachReady, personalPage({ composer: { attach: 'ready', fileInput: true } }));
  assert.deepEqual([s4.fileInput, s4.loading, s4.placeholder, s4.ready], [true, false, false, true]);
});

// --- 結果 ---
const failed = results.filter(r => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}`);
for (const r of failed) console.error(`\n--- ${r.name}\n${r.detail}`);
if (failed.length) { console.error(`Test-PersonalCopilotDom: FAIL (${failed.length}/${results.length})`); process.exit(1); }
console.log(`Test-PersonalCopilotDom: PASS (${results.length} tests)`);
