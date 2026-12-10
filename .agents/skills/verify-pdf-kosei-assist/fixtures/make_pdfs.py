"""Create one-page synthetic documents for the Drop verification."""
from pathlib import Path
import sys

from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.cidfonts import UnicodeCIDFont
from reportlab.pdfgen.canvas import Canvas

pdfmetrics.registerFont(UnicodeCIDFont("HeiseiMin-W3"))
out = Path(sys.argv[1])
for name, font, lines in (
    ("架空 & 100% (1)_en.pdf", "Helvetica", (
        "Synthetic Amber Observatory",
        "The fictional observatory counts seven paper lanterns.",
        "The lanterns are stored in a wooden box.",
    )),
    ("架空資料_ja.pdf", "HeiseiMin-W3", (
        "架空の琥珀天文台",
        "架空の天文台には紙のランタンが八個あります。",
        "ランタンは木箱に保管されています。",
    )),
):
    pdf = Canvas(str(out / name), invariant=True)
    pdf.setFont(font, 14)
    for index, line in enumerate(lines):
        pdf.drawString(50, 750 - 28 * index, line)
    pdf.showPage()
    pdf.save()
