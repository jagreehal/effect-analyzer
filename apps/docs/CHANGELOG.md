# effect-analyzer-docs

## 0.0.13

### Patch Changes

- 734bc9f: Update the live statecharts to autovisualizer 0.13.0: each chart fits its content, with a new look and one toolbar.

## 0.0.12

### Patch Changes

- 4a56811: Update dependencies, including `@effect/tsgo` 0.79.0 and TypeScript 7.1.2.

## 0.0.11

### Patch Changes

- 1893b03: The Effect language service runs by default, with no setup. Plain runs (on stderr), `--lint-source`, `--agent-report`, `diagnostics` and `review` report an Effect you forgot to yield, or a `yield` that needs a star. Your `@effect/language-service` plugin severities apply when you configure them, and `--no-tsgo` turns the checks off.
  
  If you gate on `--fail-on` or `--fail-on-new`, expect new findings and regenerate your baseline. `--fail-on-regression` now gates on these rules too.
  
  - `review` reads types for base and an explicit `--head` from git. Its JSON gains `typeAwareSkipped`.
  - `summary.tsgo` gains `skipped`, with reasons for the files in `unchecked`.
  - Diagrams label a `yield` that needs a star as `yield without *`.
  - The LSP server publishes language service findings on open and save.
  - Updates `@effect/tsgo` to 0.73.4 and bundles TypeScript 7.0.2.

## 0.0.10

### Patch Changes

- b61a51e: Statechart formats such as `--format machine-json` now accept plain Effect programs. When a file has no explicit machine, `irToStateMachine` turns each railway step into a state with `ok` and `err` events, chains error taps in callback order, and tags finals `success` or `error`.
  
  Pass a `mermaid-*` format on a single file to write only that diagram to the adjacent `.effect-analysis.md`. Colocated reports now come out the same on every run: they name the source file without its absolute path and drop the timestamp and TypeScript version.

## 0.0.9

### Patch Changes

- 4e752b4: Show live statecharts on the State Machines page. `pnpm generate:machines` exports the door, editor and approval machines with `--format machine-json`, and an autovisualizer embed draws each one so readers can send events and step through it.
- 76030ff: Require Node 24 or newer. The package declares `engines.node >=24` and the GitHub Action checks for Node 24. Move the Action to `jagreehal/effect-analyzer@v4`, which runs `effect-analyzer@4`. The workflow examples use `node-version: 24` with the Node 24 releases of `actions/checkout`, `actions/setup-node`, `pnpm/action-setup` and `github/codeql-action`.

## 0.0.8

### Patch Changes

- 69ae884: Added effect.retry

## 0.0.7

### Patch Changes

- 0de93ce: Improve Effect-specific analysis for real-world codebases and refresh the docs case studies.

  `effect-analyzer`:

  - reduce wrapper noise in explain output for service-construction files, so named operations surface instead of repeated `fn`/function-lift chatter
  - improve loop and callback summaries for traversal-heavy programs, including better `forEach` callback compression and simple predicate/body recovery
  - separate production layer assemblies from test layer assemblies in project architecture output
  - normalize built-in service names in user-facing summaries so dependencies render consistently, for example `FileSystem.FileSystem`

  `effect-analyzer-docs`:

  - refresh the `foldkit`, `t3code`, and `course-video-manager` case studies against current analyzer output
  - restore Mermaid examples in the case studies
  - switch visible commands and examples to repo-relative paths instead of local absolute filesystem paths
  - remove old-vs-new comparison language so the docs describe the current behavior directly

- 1d951e6: Update GitHub workflows: fix npm upgrade command to avoid MODULE_NOT_FOUND error and upgrade Node.js from 22 to 24

## 0.0.6

### Patch Changes

- a3637cf: Added more case studies

## 0.0.5

### Patch Changes

- 08bd948: Fixes Issue #25

## 0.0.4

### Patch Changes

- 81e2c99: Added case study for foldkit

## 0.0.3

### Patch Changes

- 36a7f40: Updated case studies

## 0.0.2

### Patch Changes

- 659891b: fix: interactive HTML viewer theme switching and playground improvements

  - Fix mermaid "Syntax error in text" when changing themes in the interactive HTML viewer — the diagram source text is now restored before re-rendering
  - Eliminate green flash on initial load by using MutationObserver to retheme SVG nodes immediately after mermaid renders, with CSS visibility gate to prevent any flash of default classDef colors
  - Replace arbitrary setTimeout delays (500ms/1000ms) with deterministic observer-based timing
  - Make sidebar responsive with minmax(260px, 380px) instead of fixed 380px
  - Add breadcrumb navigation bar to the standalone playground page
  - Add "Full page" button to open the interactive viewer in a new browser tab
  - Add favicon to the standalone playground page
  - Add debounced auto-analyze (1.5s) on textarea input with proper empty/error/success states
  - Add Playground link to README nav
  - Regenerate transfer-analysis.html demo with fixed theme switching code
  - Rewrite Semantic Diff docs with a worked example framed as reviewing an AI agent's PR, including real before/after code, railway diagrams, actual diff output, and CI regression detection patterns
