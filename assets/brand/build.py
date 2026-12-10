"""
Build the brand images from logo.svg and the bundled Mulish font (no AI, no font CDN).

    uv run --with fonttools --with brotli --with uharfbuzz python assets/brand/build.py

Writes tile.svg (the wordmark as outlines, so it needs no installed font), then renders
logo-512.png and tile.png (1280x800, for Sofa's launcher tile) with rsvg-convert.
"""
import io
import re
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
LIME, TEXT, CHARCOAL = '#9dfe0a', '#f1f5f8', '#0f1216'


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
    word1, adv1 = outline(font, data, 'Sofa', size, 0, 0)
    gap = size * 0.26
    word2, adv2 = outline(font, data, 'Podcasts', size, adv1 + gap, 0)
    total = adv1 + gap + adv2
    tx, baseline = (w - total) / 2, 640
    logo = 340
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">
  <defs>
    <radialGradient id="glow" cx="50%" cy="40%" r="50%">
      <stop offset="0" stop-color="{LIME}" stop-opacity="0.20"/>
      <stop offset="0.45" stop-color="{LIME}" stop-opacity="0.06"/>
      <stop offset="1" stop-color="{LIME}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="{w}" height="{h}" fill="{CHARCOAL}"/>
  <ellipse cx="{w / 2}" cy="300" rx="560" ry="380" fill="url(#glow)"/>
  {mark((w - logo) / 2, 120, logo)}
  <g transform="translate({tx:.1f} {baseline})">
    <path fill="{LIME}" d="{word1}"/>
    <path fill="{TEXT}" d="{word2}"/>
  </g>
</svg>
'''


def main() -> None:
    (HERE / 'tile.svg').write_text(tile())
    subprocess.run(['rsvg-convert', '-w', '512', '-h', '512', str(HERE / 'logo.svg'), '-o', str(HERE / 'logo-512.png')], check=True)
    subprocess.run(['rsvg-convert', '-w', '1280', '-h', '800', str(HERE / 'tile.svg'), '-o', str(HERE / 'tile.png')], check=True)
    print('wrote logo-512.png, tile.svg, tile.png')


if __name__ == '__main__':
    main()
