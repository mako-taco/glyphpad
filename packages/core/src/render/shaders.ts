// Core WebGL2 programs (plan §7.1, §7.2). Positions are integers on the cell grid; the vertex
// shader turns (rowSlot, col) into device pixels through the row-offset texture, so scrolling is a
// uniform change and line inserts touch only the row texels. Colors are packed 0xRRGGBBAA.

export const GLYPH_VS = `#version 300 es
precision highp float;
precision highp int;
layout(location = 0) in uint aCell;   // col (u15) | gutter << 15 | rowSlot (u16) << 16
layout(location = 1) in uint aGlyph;  // glyph table index; 0 draws nothing
layout(location = 2) in uint aFg;
uniform highp usampler2D uGlyphs;     // RGBA16UI: atlas x, y, page, cells | flags << 8
uniform highp isampler2D uRows;       // RG32I per row slot: line, first column (< 0: hidden)
uniform vec2 uView;
uniform ivec2 uTop;                   // first line, first column at the text origin
uniform vec2 uFrac;                   // sub-cell scroll in device px
uniform vec2 uOrigin;                 // text area origin in device px
uniform vec2 uCell;                   // cell width, line height in device px
uniform float uPad;                   // atlas slot padding on each side
uniform int uGutter;                  // 1 draws gutter instances (fixed columns, no horizontal scroll)
out vec2 vUv;
flat out vec4 vSlot;                  // the glyph's atlas slot: x0, y0, x1, y1 (exclusive)
flat out uint vFlags;
flat out int vLayer;
flat out vec4 vFg;
void main() {
  uint slot = aCell >> 16u;
  ivec2 row = texelFetch(uRows, ivec2(int(slot & 1023u), int(slot >> 10u)), 0).xy;
  bool gutter = (aCell & 0x8000u) != 0u;
  if (aGlyph == 0u || row.y < 0 || gutter != (uGutter == 1)) {
    gl_Position = vec4(-2.0, -2.0, 0.0, 1.0);
    return;
  }
  uvec4 g = texelFetch(uGlyphs, ivec2(int(aGlyph & 1023u), int(aGlyph >> 10u)), 0);
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 size = vec2(float(g.w & 3u) * uCell.x + 2.0 * uPad, uCell.y);
  float col = gutter ? float(aCell & 0x7fffu) : float(row.y + int(aCell & 0x7fffu) - uTop.y);
  float line = float(row.x - uTop.x);
  vec2 p = uOrigin + vec2(col * uCell.x - (gutter ? 0.0 : uFrac.x) - uPad, line * uCell.y - uFrac.y) + corner * size;
  vUv = vec2(g.xy) + corner * size;
  vSlot = vec4(vec2(g.xy), vec2(g.xy) + size);
  vLayer = int(g.z);
  vFlags = g.w >> 8u;
  vFg = vec4(float(aFg >> 24u), float((aFg >> 16u) & 255u), float((aFg >> 8u) & 255u), float(aFg & 255u)) / 255.0;
  gl_Position = vec4(p / uView * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

export const GLYPH_FS = `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2DArray uMono;   // R8 coverage pages
uniform highp sampler2DArray uColor;  // RGBA8 premultiplied pages (color emoji)
uniform float uGamma;                 // coverage exponent: contrast for light-on-dark vs dark-on-light
in vec2 vUv;
flat in vec4 vSlot;
flat in uint vFlags;
flat in int vLayer;
flat in vec4 vFg;
out vec4 color;
// A texel of the glyph's own slot; outside it (another glyph's slot) is empty.
vec4 texel(ivec2 p, bool emoji) {
  if (float(p.x) < vSlot.x || float(p.y) < vSlot.y || float(p.x) >= vSlot.z || float(p.y) >= vSlot.w) return vec4(0.0);
  ivec3 t = ivec3(p, vLayer);
  return emoji ? texelFetch(uColor, t, 0) : texelFetch(uMono, t, 0);
}
void main() {
  bool emoji = (vFlags & 1u) != 0u;
  // At a whole-pixel scroll offset each pixel centre is a texel centre: one fetch, as crisp as the
  // atlas. While scrolling smoothly the offset has a fraction: blend the four nearest texels
  // (bilinear), so text moves by fractions of a pixel instead of whole-pixel ticks.
  vec2 st = vUv - 0.5 + 1.0 / 4096.0;
  vec2 i = floor(st);
  vec2 f = st - i;
  ivec2 p = ivec2(i);
  vec4 c;
  if (f.x < 1.0 / 256.0 && f.y < 1.0 / 256.0) c = texel(p, emoji);
  else c = mix(mix(texel(p, emoji), texel(p + ivec2(1, 0), emoji), f.x), mix(texel(p + ivec2(0, 1), emoji), texel(p + ivec2(1, 1), emoji), f.x), f.y);
  if (emoji) {
    color = c * vFg.a;
    return;
  }
  float a = pow(c.r, uGamma) * vFg.a;
  color = vec4(vFg.rgb * a, a);
}`;

export const RECT_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aRect;   // x, y, w, h in device px
layout(location = 1) in uint aColor;
uniform vec2 uView;
flat out vec4 vColor;
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = aRect.xy + corner * aRect.zw;
  vColor = vec4(float(aColor >> 24u), float((aColor >> 16u) & 255u), float((aColor >> 8u) & 255u), float(aColor & 255u)) / 255.0;
  gl_Position = vec4(p / uView * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
}`;

export const RECT_FS = `#version 300 es
precision highp float;
flat in vec4 vColor;
out vec4 color;
void main() {
  color = vec4(vColor.rgb * vColor.a, vColor.a);
}`;
