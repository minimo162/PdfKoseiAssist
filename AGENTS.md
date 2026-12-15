# PdfKoseiAssist 実装ルール
- 配布 ZIP は tools/Package-Release.ps1 の allow-list で作り、fixture・証跡・利用者設定・実文書を同梱しない。
- 共有側の CMD と Launch-KoseiAssist.ps1 から、配布ハッシュ照合とローカル複製を通して実入口を検証する。
- Copilot /home の添付はチップ単位で照合し、拡張子を省略する表示では同じチップの名前とファイル種類を確認してから送信する。
