---
name: verify-pdf-kosei-assist
description: 【旧情報・現役ゲートではない】配布ZIPの起動・送る・校正結果保存を Fast と自宅 M365 Live で検証する。
---

※旧情報（2026-12-13 TAKT machine-checks 一本化により pstack 必須化・Test-VerifyEvidence.ps1 は廃止。自宅 M365 Tier Live 等の一部検証スクリプト参照用としてのみ一時保持）

既定の `tools/Package-Release.ps1` が ZIP 確定後に Fast と証跡ゲートを実行する。既存 ZIP を再検証する場合はこのスキルの `scripts/Invoke-Verify.ps1 -Tier Fast -ArtifactPath <ZIP>` を Windows PowerShell 5.1 で実行する。Live には同一 ZIP を渡す。ZIP を省略すると dist 内の最新 ZIP を選ぶ。

Fast は Python と ReportLab を使用し、合成 PDF とループバックの模擬 Copilot を起動する。Live は本人の承認済みの合成データのみを自宅 Copilot に送信する。専用プロファイルを直接使用し、実行中は Global\HomeM365CopilotVerifyLock を保持する。Doctor が exit 10 を返した場合はそこで停止する。

証跡は .verify-evidence の fast / live ポインタを共通 Test-VerifyEvidence.ps1 で別々に検査する。Fast は F-01,F-02、Live は F-02 を指定する。終了コードは共通契約の 0/10/20/30/40/50/60 に従う。
