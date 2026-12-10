# F-02 日英照合からのレポート生成

合成の日英PDFを Drop に渡す。Fast はループバック模擬 Copilot、Live は既定 auto の M365 Copilot にマスク済み本文と指示書の2ファイルを添付する。Live は1往復に限定し、PowerShell 5.1 で JSON 配列の各応答を数える。Fast は名前と種類が別要素の添付チップを使用する。HTML 内の JSON、別ファイルの JSON、元 PDF の同梱バイトと SHA-256 を照合する。
