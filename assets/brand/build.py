"""
Build the brand images from logo.svg and the bundled Mulish font (no AI, no font CDN).

    uv run --with fonttools --with brotli --with uharfbuzz python assets/brand/build.py

Copies logo.svg to public/icon.svg (the favicon and the logo in the app), writes tile.svg (the
wordmark as outlines, so it needs no installed font), then renders logo-512.png and tile.png
(1280x800, for Sofa's launcher tile) with rsvg-convert.
"""
import io
import re
import shutil
import subprocess
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
WOFF2 = ROOT / 'node_modules/@fontsource-variable/mulish/files/mulish-latin-wght-normal.woff2'
TEXT, CHARCOAL = '#f1f5f8', '#0f1216'


def load_font(weight: int) -> tuple[TTFont, bytes]:
    font = TTFont(str(WOFF2))
    font.flavor = None
    font = instantiateVariableFont(font, {'wght': weight})
    buf = io.BytesIO()
    font.save(buf)
    return font, buf.getvalue()


def outline(font: TTFont, data: bytes, text: str, size: float, x0: float, baseline: float) -> tuple[str, float]:
    """SVG path data for text at (x0, baseline), and its advance width."""
    face = hb.Face(data)
    hbfont = hb.Font(face)
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(hbfont, buf, {'kern': True, 'liga': True})
    scale = size / font['head'].unitsPerEm
    glyphs = font.getGlyphSet()
    order = font.getGlyphOrder()
    pen = SVGPathPen(glyphs)
    x = 0
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions):
        tpen = TransformPen(pen, (scale, 0, 0, -scale, x0 + (x + pos.x_offset) * scale, baseline - pos.y_offset * scale))
        glyphs[order[info.codepoint]].draw(tpen)
        x += pos.x_advance
    return pen.getCommands(), x * scale


def mark(x: float, y: float, size: float) -> str:
    """logo.svg's artwork, placed as a group."""
    svg = (HERE / 'logo.svg').read_text()
    inner = re.search(r'</title>(.*)</svg>', svg, re.S).group(1)
    return f'<g transform="translate({x} {y}) scale({size / 512})">{inner}</g>'


def tile() -> str:
    font, data = load_font(800)
    w, h, size = 1280, 800, 104
    _, width = outline(font, data, 'Sofa Podcasts', size, 0, 0)
    word, _ = outline(font, data, 'Sofa Podcasts', size, (w - width) / 2, 664)
    logo = 480
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">
  <rect width="{w}" height="{h}" fill="{CHARCOAL}"/>
  {mark((w - logo) / 2, 76, logo)}
  <path fill="{TEXT}" d="{word}"/>
</svg>
'''


def main() -> None:
    shutil.copyfile(HERE / 'logo.svg', ROOT / 'public/icon.svg')
    (HERE / 'tile.svg').write_text(tile())
    subprocess.run(['rsvg-convert', '-w', '512', '-h', '512', str(HERE / 'logo.svg'), '-o', str(HERE / 'logo-512.png')], check=True)
    subprocess.run(['rsvg-convert', '-w', '1280', '-h', '800', str(HERE / 'tile.svg'), '-o', str(HERE / 'tile.png')], check=True)
    print('wrote icon.svg, logo-512.png, tile.svg, tile.png')


if __name__ == '__main__':
    main()
