# PdfKoseiAssist 実装ルール
- 配布 ZIP は tools/Package-Release.ps1 の allow-list で作り、fixture・証跡・利用者設定・実文書を同梱しない。
- 共有側の CMD と Launch-KoseiAssist.ps1 から、配布ハッシュ照合とローカル複製を通して実入口を検証する。
- 通常修正は verify-pdf-kosei-assist の Fast、Copilot・共有連携・起動変更とリリース前は Live も実行し、共通 Test-VerifyEvidence.ps1 の exit 0 を完了条件にする。
- Claude 用ジャンクションはリポジトリ直下から `New-Item -ItemType Junction -Path .claude/skills/verify-pdf-kosei-assist -Target (Resolve-Path .agents/skills/verify-pdf-kosei-assist)` で再作成する。
- Copilot /home の添付はチップ単位で照合し、拡張子を省略する表示では同じチップの名前とファイル種類を確認してから送信する。
