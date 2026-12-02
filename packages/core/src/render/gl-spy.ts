// GL spy (benchmark plan §4.6): wraps a WebGL2 context to count calls and uploaded bytes and to
// track live GL objects. Used by CI tests and leak checks, never during timing runs; only the
// benchmark hooks reference it, so production bundles don't contain it.

export interface GLSpy {
  /** The wrapped context; pass it where a WebGL2RenderingContext is expected. */
  readonly gl: WebGL2RenderingContext;
  /** Calls per method name since the last reset. */
  readonly calls: Record<string, number>;
  /** Bytes passed to buffer and texture uploads since the last reset. */
  uploadBytes: number;
  /** Live objects by kind (buffer, texture, vertexArray, program, shader, framebuffer). */
  readonly live: Record<string, number>;
  reset(): void;
}

const CREATE = /^create(Buffer|Texture|VertexArray|Program|Shader|Framebuffer|Renderbuffer|Query|Sampler)$/;
const DELETE = /^delete(Buffer|Texture|VertexArray|Program|Shader|Framebuffer|Renderbuffer|Query|Sampler)$/;

/** @cold */
function viewBytes(v: unknown, offset?: unknown, length?: unknown): number {
  if (!ArrayBuffer.isView(v)) return 0;
  const el = (v as unknown as { BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1;
  if (typeof length === 'number' && length > 0) return length * el;
  if (typeof offset === 'number') return v.byteLength - offset * el;
  return v.byteLength;
}

/** @cold Bytes per texel for a format/type pair. */
function texelBytes(format: number, type: number): number {
  // RED, RED_INTEGER: 1; RG, RG_INTEGER: 2; RGB, RGB_INTEGER: 3; RGBA, RGBA_INTEGER: 4.
  const channels =
    format === 0x1903 || format === 0x8d94 ? 1 : format === 0x8227 || format === 0x8228 ? 2 : format === 0x1907 || format === 0x8d98 ? 3 : 4;
  // UNSIGNED_BYTE, BYTE: 1; (UNSIGNED_)SHORT, HALF_FLOAT: 2; (UNSIGNED_)INT, FLOAT: 4.
  const size = type === 0x1401 || type === 0x1400 ? 1 : type === 0x1402 || type === 0x1403 || type === 0x140b ? 2 : 4;
  return channels * size;
}

/** @cold */
function uploadSize(name: string, args: unknown[]): number {
  switch (name) {
    case 'bufferData':
      return typeof args[1] === 'number' ? args[1] : viewBytes(args[1], args[3], args[4]);
    case 'bufferSubData':
      return viewBytes(args[2], args[3], args[4]);
    case 'texSubImage2D':
      // (target, level, x, y, width, height, format, type, source[, srcOffset]) or an image source.
      if (args.length >= 9) return (args[4] as number) * (args[5] as number) * texelBytes(args[6] as number, args[7] as number);
      return 0;
    case 'texSubImage3D':
      // (target, level, x, y, z, width, height, depth, format, type, source[, srcOffset])
      return (args[5] as number) * (args[6] as number) * (args[7] as number) * texelBytes(args[8] as number, args[9] as number);
    default:
      return 0;
  }
}

/** @cold */
export function createGLSpy(gl: WebGL2RenderingContext): GLSpy {
  const calls: Record<string, number> = {};
  const live: Record<string, number> = {};
  const wrapper: Record<string, unknown> = {};
  const spy: GLSpy = {
    gl: wrapper as unknown as WebGL2RenderingContext,
    calls,
    uploadBytes: 0,
    live,
    reset() {
      for (const k of Object.keys(calls)) delete calls[k];
      spy.uploadBytes = 0;
    },
  };
  let proto: object | null = Object.getPrototypeOf(gl);
  const seen = new Set<string>();
  while (proto && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (seen.has(key) || key === 'constructor') continue;
      seen.add(key);
      const desc = Object.getOwnPropertyDescriptor(proto, key)!;
      if (typeof desc.value === 'function') {
        const fn = desc.value as (...a: unknown[]) => unknown;
        const create = CREATE.exec(key)?.[1];
        const del = DELETE.exec(key)?.[1];
        wrapper[key] = (...args: unknown[]) => {
          calls[key] = (calls[key] ?? 0) + 1;
          spy.uploadBytes += uploadSize(key, args);
          const r = fn.apply(gl, args);
          if (create) live[create] = (live[create] ?? 0) + 1;
          if (del && args[0]) live[del] = (live[del] ?? 0) - 1;
          return r;
        };
      } else if (desc.get) {
        Object.defineProperty(wrapper, key, { get: () => (gl as unknown as Record<string, unknown>)[key] });
      } else {
        wrapper[key] = desc.value;
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return spy;
}
