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

'Test-ResponseRecovery: PASS'
