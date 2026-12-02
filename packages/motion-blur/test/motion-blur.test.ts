import { describe, expect, it } from 'vitest';
import { EditorState, type EditorView, type FrameInfo, type PassContext } from 'glyphpad';
import { renderPass } from 'glyphpad/gpu';
import { MOTION_BLUR_ID, motionBlur, motionBlurThreshold } from '../src/index.js';

function spec(options?: Parameters<typeof motionBlur>[0]) {
  const specs = EditorState.create({ extensions: motionBlur(options) }).facet(renderPass);
  expect(specs).toHaveLength(1);
  return specs[0]!;
}

function fakeView() {
  const held: string[] = [];
  let released = 0;
  const view = {
    holdFrames(id: string) {
      held.push(id);
      return {
        id,
        release() {
          released++;
        },
      };
    },
  } as unknown as EditorView;
  return { view, held, released: () => released };
}

function frame(vy: number, reducedMotion = false): FrameInfo {
  return { scrollVelocity: new Float32Array([0, vy]), reducedMotion, dpr: 2 } as unknown as FrameInfo;
}

describe('motionBlur', () => {
  it('is a text-region post pass built on fullscreenPass', () => {
    const s = spec();
    expect(s.id).toBe(MOTION_BLUR_ID);
    expect(s.stage).toBe('post');
    expect(s.region).toBe('text');
    expect(s.includeChrome).toBe(false);
  });

  it('switches on above a quarter of minVelocity and holds frames until it switches off', () => {
    const s = spec({ minVelocity: 400 });
    const { view, held, released } = fakeView();
    expect(motionBlurThreshold({ minVelocity: 400 })).toBe(100);
    expect(s.enabled!(frame(50), view)).toBe(false);
    expect(held).toHaveLength(0);
    expect(s.enabled!(frame(-2000), view)).toBe(true);
    expect(s.enabled!(frame(1500), view)).toBe(true);
    // One hold for the whole fling, released on the frame the pass turns off.
    expect(held).toEqual([MOTION_BLUR_ID]);
    expect(released()).toBe(0);
    expect(s.enabled!(frame(99), view)).toBe(false);
    expect(released()).toBe(1);
    expect(s.enabled!(frame(0), view)).toBe(false);
    expect(released()).toBe(1);
  });

  it('keeps one hold per view', () => {
    const s = spec();
    const a = fakeView();
    const b = fakeView();
    s.enabled!(frame(3000), a.view);
    s.enabled!(frame(3000), b.view);
    s.enabled!(frame(0), a.view);
    expect(a.released()).toBe(1);
    expect(b.released()).toBe(0);
  });

  it('stays off with reduced motion or zero strength', () => {
    const { view, held } = fakeView();
    expect(spec().enabled!(frame(5000, true), view)).toBe(false);
    expect(spec({ strength: 0 }).enabled!(frame(5000), view)).toBe(false);
    expect(held).toHaveLength(0);
  });

  it('releases its hold when the pass is disposed mid-blur', () => {
    const s = spec();
    const { view, released } = fakeView();
    s.enabled!(frame(3000), view);
    s.dispose!({ view } as unknown as PassContext);
    expect(released()).toBe(1);
  });
});
