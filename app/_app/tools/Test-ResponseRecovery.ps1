$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'src\CopilotClient.ps1')

if(-not (Test-KoseiCopilotRefusalText '申し訳ございません。それに応答できませんでした')){throw '日本語拒否を検出できません'}
if(-not (Test-KoseiCopilotRefusalText 'Sorry, I was unable to respond.')){throw '英語拒否を検出できません'}
if(Test-KoseiCopilotRefusalText '{"findings":[]}'){throw '正常JSONを拒否と誤検知しました'}
# ⚠️ 「問題が発生しました」は拒否とは別だが、こちらから見れば同じく回答が得られない。
# 実測 2026-08-08: これを拾わないためにログに何も残らず、
# Show-CopilotHealth が「ふつう」と出す一方で実際には全部失敗していた。
if(-not (Test-KoseiCopilotRefusalText '申し訳ございません。問題が発生しました。もう一度お試しいただけますか?')){throw '「問題が発生しました」を検出できません'}
if(-not (Test-KoseiCopilotRefusalText 'Something went wrong. Please try again.')){throw '英語の something went wrong を検出できません'}
if(Test-KoseiCopilotRefusalText '{"findings":[{"issue_summary":"問題のある記述"}]}'){throw '指摘本文を拒否と誤検知しました'}

# 回答が得られなかった理由の種別（ログ・統計の切り分け用）。Test-KoseiCopilotRefusalText は種別があれば true。
$kindCases=@(
  @{t='申し訳ございません。それに応答できませんでした';k='refusal'},
  @{t='Sorry, I was unable to respond.';k='refusal'},
  @{t='申し訳ございません。問題が発生しました。もう一度お試しいただけますか?';k='error'},
  @{t='Something went wrong. Please try again.';k='error'},
  @{t='Too many requests. Please try again later.';k='rate_limit'},
  @{t="You've reached your daily limit for messages.";k='rate_limit'},
  @{t='メッセージの上限に達しました。しばらく時間を置いてからもう一度お試しください。';k='rate_limit'},
  @{t='Your message is too long. Please shorten it and try again.';k='too_long'},
  @{t='メッセージが長すぎます。短くしてもう一度お試しください。';k='too_long'},
  @{t='This file type is not supported.';k='file_unsupported'},
  @{t='申し訳ございません。このファイルは読み取れません。';k='file_unsupported'},
  @{t='Your session has expired. Please sign in again.';k='session_expired'},
  @{t='セッションの有効期限が切れました。再度サインインしてください。';k='session_expired'},
  @{t='{"packet_id":"P1","findings":[],"read_error":"too many requests"}';k=''},
  @{t='{"findings":[{"issue_summary":"文字数の上限を超える記載"}]}';k=''},
  @{t='';k=''},
  @{t=('Too many requests. '+('x'*1300));k=''}
)
foreach($c in $kindCases){
  $actual=Get-KoseiCopilotRefusalKind -Text $c.t
  if($actual -ne $c.k){throw ("拒否種別の判定が違います: expected='{0}' actual='{1}' text={2}" -f $c.k,$actual,([string]$c.t).Substring(0,[Math]::Min(60,([string]$c.t).Length)))}
  if((Test-KoseiCopilotRefusalText $c.t) -ne (-not [string]::IsNullOrEmpty($c.k))){throw ("Test-KoseiCopilotRefusalText と種別が食い違います: "+$c.k)}
}

# 停止ボタン文言（ページ内 kIsStopLabel と同じ規則）。完全一致では拾えなかった新しい文言を拾い、共有・録音の停止は除く。
foreach($l in @('Stop','Stop generating','停止','応答を停止','応答の生成を停止','回答の生成を中止')){ if(-not (Test-KoseiStopButtonLabel $l)){throw "停止ボタンを検出できません: $l"} }
foreach($l in @('','Send','送信','Stop sharing','共有を停止','録音を停止','Stop recording','Stopwatch')){ if(Test-KoseiStopButtonLabel $l){throw "停止ボタンでないものを検出しました: $l"} }

# 添付失敗の通知（[role="alert"]）: 失敗語かつファイル/添付系の語（または期待ファイル名）を含むものだけを採る。
$failRe=[regex]::new('失敗|エラー|failed|error','IgnoreCase')
if((Get-KoseiAttachmentAlertFailure -Alerts @('ファイルのアップロードに失敗しました') -ExpectedNames @('a.txt') -FailPattern $failRe) -eq ''){throw '添付失敗の通知を検出できません'}
if((Get-KoseiAttachmentAlertFailure -Alerts @('a.txt: error') -ExpectedNames @('a.txt') -FailPattern $failRe) -eq ''){throw '期待ファイル名つきの失敗通知を検出できません'}
if((Get-KoseiAttachmentAlertFailure -Alerts @('ネットワークエラーが発生しました','保存しました') -ExpectedNames @('a.txt') -FailPattern $failRe) -ne ''){throw '添付と無関係な通知で添付失敗にしました'}
if((Get-KoseiAttachmentAlertFailure -Alerts @() -ExpectedNames @('a.txt') -FailPattern $failRe) -ne ''){throw '通知なしで添付失敗にしました'}

# Wait側のゲート条件をモックして、thinking中と再伸長中には早期停止しないことを固定する。
$cases=@(
  @{seen=$false;stable=180;generating=$false;expected=$false;name='thinking-no-response'},
  @{seen=$true;stable=4;generating=$false;expected=$false;name='refusal-not-stable'},
  @{seen=$true;stable=10;generating=$true;expected=$false;name='regrowth-generating'},
  @{seen=$true;stable=10;generating=$false;expected=$true;name='stable-refusal'}
)
foreach($c in $cases){$actual=($c.seen -and $c.stable -ge 5 -and -not $c.generating);if($actual -ne $c.expected){throw "$($c.name): ゲート判定不一致"}}
'Test-ResponseRecovery: PASS'
