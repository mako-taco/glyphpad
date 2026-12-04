# glyphpad

A framework-agnostic TypeScript library for high-performance code editing, rendered on a WebGL2 canvas over a fixed-width monospace grid. Pre-alpha: milestones M0 (foundations and spikes), M1 (model and data containers) and M1b (extensions, history and headless commands) are in progress.

**[Website, benchmarks and live comparison](https://mako-taco.github.io/glyphpad/)** · [Guide](https://mako-taco.github.io/glyphpad/docs/) · [Demo](https://mako-taco.github.io/glyphpad/demo/)

## Documentation

- [Overview and install](docs/guide/index.md)
- [Usage](docs/guide/usage.md): creating an editor, transactions, configuration, themes, syntax highlighting, commands
- [Writing plugins](docs/guide/plugins.md): the extension API
- [Language servers](docs/guide/language-servers.md): `@glyphpad/lsp`
- [Key bindings](docs/guide/keybindings.md): `@glyphpad/keys`
- [GPU render passes](docs/guide/gpu-passes.md): `glyphpad/gpu`

The guides are also published, rendered, at https://mako-taco.github.io/glyphpad/docs/.

## Plans

- [Design and milestone plan](docs/plan.md)
- [Benchmark and stress-test plan](docs/benchmark-plan.md)

## Layout

| Path | Contents |
|---|---|
| `packages/core` | `glyphpad`: text buffer (piece tree), change sets, transactions, selections, struct-of-arrays containers, memory-discipline infrastructure |
| `packages/keys` | `@glyphpad/keys`: standalone keybinding library (VS Code `keybindings.json` format, when-clauses, chords, layers) with an editor adapter |
| `packages/lsp` | `@glyphpad/lsp`: Language Server Protocol client (document sync, diagnostics, hover, go-to-definition) over Web Worker, WebSocket or MessagePort transports |
| `packages/motion-blur` | `@glyphpad/motion-blur`: motion blur while scrolling, a GPU post pass on the public API |
| `apps/demo` | Demo editor: VS Code keymap, command palette, large documents, Lezer and TextMate highlighting, the TypeScript language server, motion blur |
| `apps/site` | The GitHub Pages site: landing page with benchmark results, a live glyphpad / CodeMirror 6 / Monaco comparison, the guide rendered from `docs/guide/*.md`, and the demo under `/demo/` |
| `tools/lint-plugin-glyphpad-mem` | `mem/*` lint rules for the memory discipline (ESLint plugin API, run by oxlint) |
| `spikes` | M0/M1b benchmarks and browser spikes |

## Development

```sh
pnpm install
pnpm typecheck   # TypeScript 7 (native compiler), project references
pnpm lint        # oxlint, including mem/no-hot-alloc, mem/no-cold-api-in-hot, mem/readonly-plugin-surface
pnpm test        # Vitest: core in dev (__DEV__ = true) and production (__DEV__ = false) modes, keys, lint rules
pnpm build       # esbuild: dist/index.js (production) and dist/index.dev.js (dev checks), plus .d.ts
pnpm check:prod-bundle
pnpm size
pnpm site:build  # the GitHub Pages site into apps/site/dist (`-- --base=/glyphpad/` for Pages, `-- --no-demo` to skip the demo)
```

### Spikes

Each spike writes `spikes/<name>/out/results.json`.

```sh
pnpm spike:d1        # piece tree vs CodeMirror 6 Text at 10 MB and 100 MB
pnpm spike:soa       # chunked line table at 10M lines, RangeSet mapping, 10k-cursor transaction
pnpm spike:d16       # skeleton frame loop: per-stage timings, per-frame counters, steady-state allocation
pnpm spike:m1b       # per-keystroke time and allocation of history and commands on a 1M-line doc
pnpm spike:browser   # WebGL2 smoke, atlas vs DOM text (PNG comparisons), scroll limits, CDP IME
pnpm spike:compete   # glyphpad vs CodeMirror 6, Monaco and Ace on 1 MB and 10 MB highlighted JS (spikes/compete/RESULTS.md)
```

`spike:d16` takes `NO_STAGE_TIMERS=1` to measure allocation without the timers' own boxing. `spike:browser` uses `/usr/local/bin/google-chrome` when present, otherwise Playwright's Chromium (`npx playwright install chromium`).

### Memory discipline

Hot code (per frame, per input event, per row/cell/glyph loops) must not allocate. Mark hot functions with `/** @hot */`; whole directories (`core/src/frame`, `render`, `layout`, `keys/src/match`) are hot by configuration. Justified exceptions take a `// mem-allow: <reason>` comment. Dev-only checks go inside `if (__DEV__)` and must be module-level functions, so the production bundle tree-shakes them; `pnpm check:prod-bundle` enforces this.

Lines are 0-based. Positions are UTF-16 code-unit offsets.
