"""Claim summary -> PDF (A4), in memory only. Used by POST /render/summary-pdf.

The text is short Markdown written by the chat service: "## " headings, "- " bullets, **bold**, paragraphs.
MuPDF lays it out with HarfBuzz shaping and its own Noto fallback fonts, so Telugu, Hindi, Tamil and
Kannada render correctly without installing fonts. Nothing is written to disk.
"""
import html
import io
import re

import pymupdf

A4 = pymupdf.paper_rect("a4")
MARGIN = (40, 84, -40, -50)  # left, top (below the header band), right, bottom (above the footer)
MAROON, ORANGE = (0.545, 0, 0), (0.949, 0.408, 0.133)

CSS = """
body { font-family: sans-serif; font-size: 9.8pt; line-height: 1.35; color: #1f1a17; }
h2 { font-size: 11.5pt; color: #8b0000; margin: 8pt 0 2pt 0; padding-bottom: 1.5pt; border-bottom: 1pt solid #f6c8b0; }
p { margin: 1.5pt 0 3pt 0; }
ul { margin: 1pt 0 3pt 0; padding-left: 13pt; }
li { margin: 0.8pt 0; }
b { color: #8b0000; }
.meta { font-size: 9.5pt; color: #5f5651; margin: 0 0 6pt 0; }
"""


def _inline(text):
    """Escape, then **bold**."""
    out = html.escape(text)
    return re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", out)


def markdown_to_html(md):
    """The small Markdown subset the summary uses. Everything is escaped: no HTML from the model gets through."""
    parts, in_list = [], False
    for raw in str(md or "").splitlines():
        line = raw.strip()
        bullet = re.match(r"^([-*•]|\d+[.)])\s+(.*)$", line)
        if in_list and not bullet:
            parts.append("</ul>")
            in_list = False
        if not line or re.fullmatch(r"-{3,}", line):
            continue
        if line.startswith("#"):
            parts.append(f"<h2>{_inline(line.lstrip('#').strip().strip('*'))}</h2>")
        elif bullet:
            if not in_list:
                parts.append("<ul>")
                in_list = True
            parts.append(f"<li>{_inline(bullet.group(2))}</li>")
        else:
            parts.append(f"<p>{_inline(line)}</p>")
    if in_list:
        parts.append("</ul>")
    return "\n".join(parts)


def _header_footer(page, title, subtitle, footer, number, total):
    w = page.rect.width
    page.draw_rect(pymupdf.Rect(0, 0, w, 6), color=None, fill=ORANGE)
    page.draw_rect(pymupdf.Rect(0, 6, w, 9), color=None, fill=MAROON)
    hb = pymupdf.Rect(40, 20, w - 40, 78)
    page.insert_htmlbox(hb, f"<div style='font-size:17pt;font-weight:bold;color:#8b0000'>{html.escape(title)}</div>"
                            f"<div style='font-size:9.5pt;color:#5f5651;margin-top:2pt'>{html.escape(subtitle)}</div>",
                        css="body{font-family:sans-serif}")
    page.draw_line((40, 78), (w - 40, 78), color=(0.96, 0.78, 0.69), width=0.8)
    fb = pymupdf.Rect(40, page.rect.height - 44, w - 40, page.rect.height - 14)
    page.insert_htmlbox(fb, f"<div style='font-size:7.5pt;color:#6b6461'>{html.escape(footer)} &nbsp;·&nbsp; Page {number} of {total}</div>",
                        css="body{font-family:sans-serif}")


def render_summary_pdf(markdown, title="Claim summary", subtitle="", footer=""):
    """Returns PDF bytes."""
    story = pymupdf.Story(markdown_to_html(markdown), user_css=CSS)
    buf = io.BytesIO()
    writer = pymupdf.DocumentWriter(buf)
    more = 1
    while more:
        dev = writer.begin_page(A4)
        more, _ = story.place(A4 + MARGIN)
        story.draw(dev)
        writer.end_page()
    writer.close()
    doc = pymupdf.open("pdf", buf.getvalue())
    for i, page in enumerate(doc, start=1):
        _header_footer(page, title, subtitle, footer, i, len(doc))
    doc.set_metadata({"title": title, "creator": "RuralCare", "producer": "RuralCare"})
    doc.subset_fonts()  # only the glyphs used: small enough to send on WhatsApp
    return doc.tobytes(garbage=3, deflate=True)
