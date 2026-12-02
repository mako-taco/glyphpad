// glyphpad/gpu (plan §7.5): the `renderPass` facet, `fullscreenPass` and the frame graph that runs
// them. Importing it installs the graph into the core; it reaches the core only through the main
// entry, so a page that loads both has one copy of the core.
import { FrameGraph } from './gpu/graph.js';
import { renderPass } from './gpu/pass.js';
import { installFrameGraph } from './index.js';

installFrameGraph({ facet: renderPass, create: (device, surface, view, frame) => new FrameGraph(device, surface, view, frame) });

export { FULLSCREEN_VS, PASS_BUDGET_MS, RELEASE_MS, type PassStat } from './gpu/graph.js';
export { fullscreenPass, renderPass, type FullscreenPassSpec, type PassUniforms } from './gpu/pass.js';
export type {
  FrameInfo,
  PassCaps,
  PassContext,
  PassFormat,
  PassIO,
  PassProgram,
  PassStage,
  PassTarget,
  PassTexture,
  RenderPassSpec,
  TargetDesc,
  TextureDesc,
} from './index.js';
