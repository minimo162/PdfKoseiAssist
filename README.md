# PDF校正アシスト

PDF・Word・Excel・PowerPoint・テキストの業務文書を、文章・数値・日英整合の面からチェックするローカルツール。
数値・日付・合計はこのパソコンの中で検算し、文章と論理は、数値を記号に置き換えたうえで
Microsoft 365 Copilot にブラウザ自動化（CDP）で確認させる。

**2つの使い方**

1. **画面を開いて使う** — `PDF校正アシスト起動.cmd` をダブルクリックします。PDF・Word・Excel・PowerPoint のファイルと、テキストの貼り付けに対応します（[画面を開いて校正する](#画面を開いて校正する)）。
2. **右クリック「送る」から使う** — 文書を選んで右クリック →「送る」→「PDF校正アシストで校正」。最初に1回だけ `PDF校正アシスト_初回セットアップ.cmd` を実行します（[「送る」で校正する](#送るで校正する)）。

※従来のショートカット互換のため起動ファイル名は『PDF校正アシスト』のままですが、v96.0 から Word・Excel・PowerPoint・テキスト全般に対応する『文書校正アシスト』になりました（画面にはこの名前が出ます）。

- 実行環境: Windows / PowerShell 5.1 / Microsoft Edge（管理者権限なし）
- 現行バージョン: v96.0
- 配布形態:
  - 管理者が共有フォルダに展開済みの版を置く
  - 利用者は共有フォルダの初回セットアップで「送る」に登録する
  - 毎回は文書を選んで右クリック →「送る」→「PDF校正アシストで校正」
  - アプリは利用者ごとの `%LOCALAPPDATA%\PdfKoseiAssist` に写してから動く

## どこから読むか

| 立場 | 読むところ |
|------|------------|
| 使う人（利用者） | `app/はじめにお読みください.txt`（共有フォルダにも同じものがあります）。要点はこの下の「「送る」で校正する」「画面を開いて校正する」。実際の Windows の画面の写真で流れを見るなら `docs/PDF校正アシスト入門.html`（写真を埋め込んだ1ファイルなので、そのままメールに添付できます） |
| 配る人（管理者） | 「[共有フォルダでの配布と更新](#共有フォルダでの配布と更新)」 |
| 開発する人 | 「[開発の流れ](#開発の流れ)」「[検査コマンド](#検査コマンド)」「[この構成を扱うときの注意](#この構成を扱うときの注意)」 |

---

## 「送る」で校正する

1. 共有フォルダの`PDF校正アシスト_初回セットアップ.cmd`を実行します（自分のパソコンへコピーしない）。Copilot へは Windows にサインインしている会社のアカウントで自動的につながります（Microsoft Entra ID に参加・登録したPC）。自動でつながらないときだけ、専用のEdgeでサインインします。
2. 英文の文書と日本語の原稿を同じフォルダに置き、まとめて選んで右クリック →「送る」→「PDF校正アシストで校正」を選びます。PDF・Word（.docx）・Excel（.xlsx）・CSV・PowerPoint（.pptx）・テキスト（.txt / .md）を使えます。選べるのは6つまで（チェックする文書1つと、比べる資料5つ）です。英文だけなら1つ選びます。日本語の文書を1つだけ選ぶと、英文として校正せず、日本語の資料の中の食い違いを見る整合性チェックを行います。
   「送る」のときに約20秒たっても自動でつながらなければ、専用のEdgeでサインイン画面を開き、約5分待ちます。サインインが済むと、そのまま校正を始めます。
3. 進捗はタスクトレイで確認できます。中止やCopilot画面の表示もトレイのメニューから行います。
4. 元の文書の隣に`<対象名>_校正結果`が保存され、Edgeでレポートが開きます。既存の結果があれば` (2)`などの連番で保存します。

Windows 11では「その他のオプションを確認」（またはShift＋右クリック）の中に「送る」があります。
結果フォルダの上の階層には`指摘レポートを開く.cmd`と`_data`フォルダだけがあり、レポート本体の`指摘レポート.html`と元の文書の中身は`_data`の中にあります。あとで開くときや他の人へ渡すときは、結果フォルダの`指摘レポートを開く.cmd`を使います（`_data`の中のHTMLを直接開くと、先に案内を表示します。共有フォルダから直接開くとIEモードになる場合もあるためです）。以前の版で作った、HTMLが上の階層にある結果フォルダも同じ`.cmd`で開けます。確認済みの印は`_data/確認状況.json`に保存されます。共有にはフォルダ一式を使い、メール用にZIP化した場合は受け手に「すべて展開」してもらってください。

**直接開ける HTML と、開けない HTML**: 画面から「HTML レポートを保存」で出力した単一 HTML ファイル（`<対象名>_校正結果.html`）は、そのままダブルクリックやメール添付で直接開けます。直接開けないのは、「送る」や「レポート一式をフォルダに保存」で作られる`<対象名>_校正結果\_data\`フォルダ内部の分割部品だけです。

## 画面を開いて校正する

`PDF校正アシスト起動.cmd`をダブルクリックすると、「文書校正アシスト」の画面が開きます。

- 文書を置く → 設定を確かめて「チェックを開始」→ 左の紙面と右の指摘を見比べて「対応済み」「対象外」を付ける、の3つの画面で進みます。
- 日本語の原文は複数添えられます。英語と日本語の文書を一緒に置くと、英語をチェック対象、日本語を原文に割り当てます（入れ替えもできます）。
- 開始するとすぐに検算の結果が並び、続けて AI チェックを1回ずつ順番に行います。検査できなかった範囲は画面とレポートに表示します。
- Copilot に接続できないときは、「ローカル数値・表記チェックのみ今すぐ実行」が使えます。観点を「数値・表・日付」だけにしたときも、Copilot を使わずに検算だけを行います。
- 「結果を出力」から、1ファイルの HTML レポート（そのまま直接開けます）・レポート一式（フォルダ。対応していないブラウザーでは ZIP）・CSV・JSON・Markdown・注釈付き PDF（PDF を読んだとき。指摘の場所に印と番号を付け、理由をコメントに入れます）を保存できます。

起動CMDへ文書をドロップする入口もありますが、`& % ^`を含むパスは「送る」を使ってください。

## 更新と完了時の動作

更新は管理者が共有フォルダへ上書きするだけで、利用者の作業はありません（下の「共有フォルダでの配布と更新」）。「送る」からの削除は初回セットアップを再実行して選べます。

`drop_open_report=false`にすると、完了時にレポートの代わりに結果フォルダがエクスプローラーで開きます。

## 共有フォルダでの配布と更新

管理者が共有フォルダに展開済みの版を置き、利用者はそこから使います。利用者のパソコンへ配る必要はありません。

- 入口（初回セットアップ・起動CMD・「送る」）はすべて`_app/Launch-KoseiAssist.ps1`を通ります。入口は共有フォルダの版を`_app/release-manifest.json`（ファイル一覧とSHA-256）と照合しながら、利用者ごとの`%LOCALAPPDATA%\PdfKoseiAssist\versions\<版>`へ写し、その写しで起動します。共有フォルダ上のファイルを直接実行・配信することはありません。
- 更新は共有フォルダへ上書きするだけです。利用中でも構いません。利用者は次に起動したときに新しい版へ切り替わります。アプリ（ローカルサーバー）が動いている間は、その版を使い続けます。上書きの途中に起動した人は、照合が合わないので前の版のまま動きます。
- 共有フォルダにつながらないときは、手元の最後の版で動きます。手元には新しい2つの版と、動作中の版だけを残します。
- 設定は共有フォルダの`_app/config/settings.json`を、つながるたびに手元へ写します（一覧には入れないので、管理者が直接書き換えられます）。
- 共有フォルダには書き込みません。URL・PID・起動ログは`%USERPROFILE%\.pdf-kosei-ps`の`runtime`・`logs`に書きます。利用者は共有フォルダの読み取り権限だけで使えます。
- 「送る」は`%LOCALAPPDATA%\PdfKoseiAssist\Launch-KoseiAssist.ps1 -Entry Drop`を指します。以前の版の登録（`Start-DropReview.ps1`を直接指すもの）は、次に使ったときに自動でこちらへ向け直します。
- 配置は`tools\Package-Release.ps1 -DeployTo \\fileserver\共有\PDF校正アシスト`で行えます（`release-manifest.json`を最後に書き、`config\settings.json`には触れません）。作ったZIP（`dist\PDF校正アシスト_<版>_<日時>.zip`）の`PDF校正アシスト`フォルダの中身を、共有フォルダへ上書き展開しても同じです。
- `release-manifest.json`の無い作業コピー（このリポジトリ）では、入口は写さずにその場で起動します。

## リポジトリ構成

```
.
├─ app/                        ← 配布物そのもの。ZIPの中身はこのディレクトリの内容
│  ├─ PDF校正アシスト_初回セットアップ.cmd  「送る」の登録・削除とサインイン確認
│  ├─ PDF校正アシスト起動.cmd   画面での校正。文書の引数があれば非表示の校正
│  ├─ はじめにお読みください.txt 利用者向けガイド
│  └─ _app/
│     ├─ Launch-KoseiAssist.ps1 すべての入口。共有フォルダの版を手元へ写してから起動
│     ├─ Start-DropReview.ps1   「送る」からの校正・結果フォルダの保存
│     ├─ Setup-KoseiAssist.ps1  初回セットアップ
│     ├─ VERSION               アプリ版の唯一の情報源
│     ├─ Start-KoseiAssist.ps1  起動エントリ。src/*.ps1 を構文検査してから dot-source
│     ├─ index.html             画面の骨格（最初に出す面と起動の案内）
│     ├─ css/app.css            画面とレポートの見た目
│     ├─ README.txt             利用者向けの起動トラブル対応
│     ├─ debug-start-visible-console.cmd
│     ├─ config/
│     │  └─ settings.template.json
│     ├─ js/                    フロントエンドESモジュール（*.mjs）
│     │  ├─ app-ui.mjs          画面の動きと自動操作の口（window.__koseiAutomation）
│     │  ├─ engine-controller.mjs 文書の読み取り・検算・AIチェックの進行
│     │  └─ report-exporter.mjs 紙面と指摘の表示・レポートと各形式の書き出し
│     ├─ src/
│     │  ├─ Paths.ps1           ルート解決・ログ
│     │  ├─ Settings.ps1        既定値 + settings.json のマージ
│     │  ├─ CopilotClient.ps1   bridge への校正依頼・応答解析・DropReview のローカル CDP
│     │  ├─ ReviewJob.ps1       校正ジョブ（runspace非同期・1件ずつ直列処理）
│     │  ├─ Server.ps1          ローカルHTTPサーバー + /api/review/*
│     │  ├─ DropApi.ps1         「送る」用の /api/drop/* エンドポイント
│     │  ├─ DropFiles.ps1       「送る」の入力検証・言語割り当て・結果ZIP展開
│     │  ├─ DropReview.ps1      「送る」校正の制御ループ・進捗変換
│     │  ├─ DesktopUi.ps1       進捗画面・タスクトレイ・通知・ダイアログ（WinForms）
│     │  ├─ SendToShortcut.ps1  「送る」ショートカットの登録・修復・削除
│     │  └─ Setup.ps1           初回セットアップの対話とサインイン確認
│     ├─ tools/                 構文検査・単体/結合テスト
│     ├─ pdfjs/                 PDF.js 5.6.205（同梱）
│     └─ pdflib/                pdf-lib（同梱）
│
├─ docs/
│  ├─ CHANGELOG.md              変更履歴の索引
│  ├─ changelog/                v94 の個別変更メモ（元は _app 直下にあったもの）
│  ├─ THIRD_PARTY.md            同梱ライブラリとライセンス
│  └─ plans/                    改修計画書・仕様書
│
├─ legacy/                      未使用の旧実装と旧起動スクリプト（.vbs）
├─ tools/
│  ├─ Verify-Repo.ps1           構文検査・必須/禁止ファイル検査・BOM検査
│  ├─ Package-Release.ps1       配布ZIPの生成（UTF-8ファイル名フラグ付き）・共有フォルダ配置
│  ├─ Assert-AppVersion.ps1     VERSION 整合検査
│  ├─ Run-Tests.ps1             テストランナー（test-manifest.json に従いスイート実行）
│  ├─ test-manifest.json        テスト一覧とスイート定義（fast / headless-integration / live-M365）
│  ├─ Test-PackageRelease.ps1   配布ZIP・-DeployTo・manifest 整合テスト
│  ├─ Test-TestRunner.ps1       テストランナーの単体テスト
│  └─ Test-WindowsWorkflow.mjs  GitHub Actions ワークフロー定義の検査
├─ .gitattributes               改行・エンコーディングの自動変換を全面禁止
└─ .gitignore
```

### 前バージョンのZIPから除いたもの

| 除いたファイル | 理由 |
|----------------|------|
| `_app/local-app.pid` / `local-app.url` | 起動時に生成される実行時ファイル |
| `_app/startup-log.txt` / `powershell-output.txt` | 実行時ログ |
| `_app/CHANGELOG_*.txt`（20件） | `docs/changelog/` へ移動。利用者に配る必要がない |
| `_app/server.ps1` / `_app/server.js` | 旧実装。`src/Server.ps1` が置換済みで起動経路から参照されていない。`legacy/` に保管 |

`legacy/` と `docs/` は配布ZIPには含まれない（`tools/Package-Release.ps1` が `app/` のみを対象にする）。

---

## 開発の流れ

```
git pull
  ↓
編集（app/_app/ 配下）
  ↓
app\PDF校正アシスト起動.cmd で実機動作確認   ← Windows + Edge が必要
  ↓
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Verify-Repo.ps1
  ↓
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Run-Tests.ps1 -Suite fast
  ↓
git commit / push
  ↓
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Package-Release.ps1
  ↓
共有フォルダへ配置（-DeployTo \\fileserver\共有\PDF校正アシスト。dist\ のZIPを上書き展開しても可）
```

コミット前に、`git status` に `config/settings.json` や `release-manifest.json` が出ていないことを
確認する。出ている場合は `.gitignore` が効いていない。

### 初回セットアップ（クローン直後）

`config/settings.json` は利用者ごとの設定で、リポジトリには入っていない。既定値のままで
動くため通常は不要だが、設定を変える場合はテンプレートをコピーして作る。

```powershell
Copy-Item app\_app\config\settings.template.json app\_app\config\settings.json
```

### 業務版 Microsoft 365 Copilot

接続先は https://copilot.cloud.microsoft/ です。https://m365.cloud.microsoft/ への遷移も許可します。
同梱の copilot-bridge が専用の Edge プロファイルで会話と添付を処理します。

### 言語判定とバックグラウンド校正

校正対象と比較資料の言語は設定ファイルで指定しません。文書から抽出したテキストをローカルで
判定し、判定結果をCopilotへの依頼文に反映します。画像だけのページは文字を読み取れないため、
「未検査の範囲」として画面とレポートに表示します。

校正開始後は、画面を閉じたり別のアプリへ移ったりしても、ローカルのPowerShellサーバーが
ジョブを保持します。前回の結果が残っているときは、画面上部に「復元」「破棄」を表示します。
再試行時の `recovery_ancestor_job_ids` はサーバー側でも空配列・null・入れ子配列を正規化し、
有効なジョブIDだけをリカバリーチェーンに引き継ぎます。

添付の完了待ちは、Copilotの添付チップに表示されるファイル名を、設定済みの要素だけでなく
`aria-label`・`title`・`data-*`属性・表示文字からも読み取ります。現行M365の `focusgroup="toolbar …"`
添付リストと `data-overflow-item="true"` の各チップも認識し、外側の集約ラッパーを1件として数えません。
期待するファイルを1件ずつ入力へ渡し、各ファイル固有のチップが現れてから次のファイルへ進みます。最後に期待するファイルをすべて別々のチップとして
確認し、アップロード中の表示が消えて2回連続で安定してから次へ進みます。同名ファイルを複数添付すると
チップを区別できないため、ファイル名を変えてください。

最初の画面は `index.html` に書いてあり、部品の読み込みを待たずに表示します。準備に時間がかかりすぎた
場合は、理由と起動し直し方を画面に表示します。画面右上の「メニュー」にある「アプリを終了」は、確認の
あとで利用できます。校正中は先にジョブを停止し、止められない処理が残っているときは、サーバーを
終了せず理由を画面に表示します。

### 実行時に生成されるもの（リポジトリ外）

| パス | 内容 |
|------|------|
| `%USERPROFILE%\.pdf-kosei-ps\logs\pdf-kosei.log` | アプリログ |
| `%USERPROFILE%\.pdf-kosei-ps\runtime\answers\` | Copilot回答JSON・raw・診断（7日で自動削除） |
| `%USERPROFILE%\.pdf-kosei-ps\runtime\copilot-warmup.json` | ウォームアップ状態 |
| `%USERPROFILE%\.pdf-kosei-ps\runtime\refusal-stats.csv` | 応答拒否の統計 |
| `%LOCALAPPDATA%` 配下のEdgeプロファイル | Copilot専用Edgeのプロファイル |

---

## 検査コマンド

テストは `tools/test-manifest.json` に `fast`・`headless-integration`・`live-M365` の3スイートで登録されており、`tools/Run-Tests.ps1` でまとめて実行できます（未登録の `Test-*` ファイルがあると失敗します）。

```powershell
# リポジトリ全体の検査（構文・必須ファイル・禁止ファイル・BOM）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Verify-Repo.ps1

# 高速テストスイート（単体・静的・モック・配布パッケージ検査）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Run-Tests.ps1 -Suite fast

# ヘッドレス Edge 連携テスト（Edge と Node.js が必要）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Run-Tests.ps1 -Suite headless-integration

# 実 Microsoft 365 Copilot 接続テスト（サインイン済みの専用 Edge が必要）
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Run-Tests.ps1 -Suite live-M365

# test-manifest.json とテストファイルの整合のみ確認
powershell -NoProfile -ExecutionPolicy Bypass -File tools\Run-Tests.ps1 -ValidateManifestOnly

# PowerShell構文検査のみ（個別実行）
powershell -NoProfile -ExecutionPolicy Bypass -File app\_app\tools\Syntax-Check.ps1

# 個別の Node.js テスト実行例
node app\_app\tools\Test-WsOnlyFinding.mjs
node app\_app\tools\Test-ShutdownEndpoint.mjs
```

---

## この構成を扱うときの注意

1. **`.gitattributes` の `* -text` を外さない。** `.ps1` は UTF-8 BOM 付きで、
   PowerShell 5.1 は BOM の有無で日本語の扱いが変わる。Git に改行変換をさせると
   配布物が壊れる。
2. **配布ZIPは必ず `tools/Package-Release.ps1` で作る。** エクスプローラーの
   「送る > 圧縮フォルダー」や自作のzip処理では、ファイル名を UTF-8 で書いても
   汎用目的ビット11（言語エンコーディングフラグ）が立たず、日本語Windowsが
   CP932と誤解して `PDF校正アシスト起動.cmd` が文字化け展開される（＝起動不能）。
   このスクリプトは `ZipFile.Open(..., [Text.Encoding]::UTF8)` を使ってフラグを立てる。
3. **レポートの画面は `report-exporter.mjs` の `createReviewKit` と `reportMain` をそのまま埋め込む。**
   関数の中身を文字列にして出力するため、この2つの中から外側の変数や import を参照しない。
   PDF.js 本体・worker・cmaps は、書き出すときに `pdfjs/` から読んで同梱する。見た目は
   `css/app.css` をアプリとレポートで共用しているので、変更したら両方の表示を確かめる。
4. **`legacy/` は消しても動作に影響しない。** 参照が無いことを確認済み
   （`src/Server.ps1` の冒頭コメントに「旧 server.ps1 の置換」と明記されている）。

---

## 関連ドキュメント

- `docs/plans/PDF校正アシスト_網羅性改善_修正計画書_V1.md` — Copilotの指摘網羅性を上げる改修計画（Phase 0〜7）
- `docs/CHANGELOG.md` — 変更履歴の索引（v95 以降の版ごとの要約と、`docs/changelog/` に保管した v94 の個別変更メモの一覧）
- `docs/THIRD_PARTY.md` — 同梱ライブラリとライセンス
