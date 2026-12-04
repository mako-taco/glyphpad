<!-- order: 0 -->
# Overview

glyphpad is a framework-agnostic TypeScript code editor that draws text on a WebGL2 canvas over a fixed-width monospace grid. Every feature beyond typing, from line numbers to search to language servers, is an extension written against the same public API you can use.

> glyphpad is pre-alpha. The packages are not on npm yet, and APIs can still change between commits. These guides describe the code on `main`.

## Guides

| Guide | What it covers |
|---|---|
| [Usage](usage.md) | Creating an editor, documents and transactions, configuration, themes, syntax highlighting, commands, and reading the editor's state |
| [Writing plugins](plugins.md) | Extensions, facets, state fields, effects, view plugins, decorations, gutters, render layers, tooltips, panels, commands and input hooks |
| [Language servers](language-servers.md) | `@glyphpad/lsp`: diagnostics, hover, go to definition and Cmd/Ctrl+click, over a Web Worker, WebSocket or MessagePort |
| [Key bindings](keybindings.md) | `@glyphpad/keys`: declarative keymaps, when-clauses, chords and layers, attached to the editor or any element |
| [GPU render passes](gpu-passes.md) | `glyphpad/gpu`: custom shaders and post-processing, with motion blur as the worked example |

## Packages

| Package | Contents |
|---|---|
| `glyphpad` | The editor: text buffer, state, transactions, the view, the extension API and the built-in extensions as subpath exports (`glyphpad/basic-setup`, `glyphpad/search`, `glyphpad/lang-lezer`, …) |
| `@glyphpad/keys` | A standalone keybinding library, with an adapter for the editor in `@glyphpad/keys/editor` |
| `@glyphpad/lsp` | A Language Server Protocol client |
| `@glyphpad/motion-blur` | Motion blur while scrolling, a GPU post pass built on the public API |

## Install from source

Until the first release, build the packages from the repository and link them into your project:

```sh
git clone https://github.com/mako-taco/glyphpad.git
cd glyphpad
pnpm install
pnpm build        # packages/*/dist
```

Then depend on the packages with a `link:` or `file:` path, for example `"glyphpad": "link:../glyphpad/packages/core"`. Node 22.12 or later and pnpm 10 are required to build.

Each package ships three builds, picked by [export conditions](https://nodejs.org/api/packages.html#conditional-exports): `default` (production), `development` (extra runtime checks that catch misuse, such as holding on to a borrowed array) and `bench` (benchmark hooks). Most bundlers pick `development` in dev mode automatically.

## Conventions

- Lines are numbered from 0.
- Document positions are UTF-16 code-unit offsets, the same units as JavaScript string indices and LSP's default position encoding.
- The core binds no keys. Typing, Backspace, Enter, arrow keys and undo work through the browser's own editing intents; everything else (Cmd+D, Alt+Up, Cmd+F, …) comes from a binding layer such as `@glyphpad/keys`.
