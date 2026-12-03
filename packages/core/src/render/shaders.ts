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
flat in uint vFlags;
flat in int vLayer;
flat in vec4 vFg;
out vec4 color;
void main() {
  ivec3 t = ivec3(ivec2(vUv), vLayer);
  if ((vFlags & 1u) != 0u) {
    color = texelFetch(uColor, t, 0) * vFg.a;
    return;
  }
  float a = pow(texelFetch(uMono, t, 0).r, uGamma) * vFg.a;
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
