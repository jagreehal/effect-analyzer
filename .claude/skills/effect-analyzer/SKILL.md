---
name: effect-analyzer
description: Use when working on the effect-analyzer package - static analysis for Effect-TS code. Covers architecture, IR types, adding analyzers, output renderers, CLI flags, diff/regression detection, interactive HTML, test matrix, coverage audit, testing with fixtures, and the fluent analyze() API. Triggers on changes to packages/effect-analyzer or questions about Effect program analysis, mermaid diagrams, or IR nodes.
---

# effect-analyzer

Static analysis tool for Effect-TS programs. Parses TypeScript via `ts-morph`, builds an IR (Intermediate Representation), then renders diagrams, metrics, and reports without executing code.

## Architecture

```
CLI (cli.ts — dispatch only)
  → cli-diagnostics.ts (the `diagnostics` subcommand + `@effect/tsgo` proxying)
  → cli-options.ts (parseArgs → CLIOptions), cli-help.ts (--help text)
  → cli-support.ts (CliError, styling, path + output helpers)
  → cli-mode-*.ts (one module per mode: analysis, project, api, statechart,
    reports, extras) + watch-mode.ts
  → analyze.ts (fluent API: analyze(path).single | .all | .named())
    → static-analyzer.ts (analyzeEffectFile / analyzeEffectSource)
      → program-discovery.ts (find Effect programs in AST)
      → core-analysis.ts (build IR tree from AST nodes)
        → effect-analysis.ts (pipes, calls, generators)
        → alias-resolution.ts (resolve Effect aliases/re-exports)
        → type-extractor.ts (extract Effect/Stream/Layer type signatures)
      → output/*.ts (render IR → mermaid, json, html, explain, etc.)
      → diff/*.ts (semantic diff between program versions)
```

**Key data flow:** Source file → ts-morph AST → `StaticEffectIR` (IR) → output format

## Core Types

**IR root:**
```typescript
StaticEffectIR { root: StaticEffectProgram, metadata, serviceDefinitions, warnings }
```

**Programs contain children — a tree of `StaticFlowNode` (30+ types):**
- `effect` — individual Effect calls (with `callee`, `semanticRole`, `serviceCall`)
- `generator` / `pipe` — Effect.gen blocks and pipe chains
- `parallel` / `race` — concurrency patterns
- `error-handler` — catch/catchTag/orDie/ignore (40 handler variants incl. Effect 4 `catchReason`, `catchFilter`, `catchNoSuchElement`); unary combinators passed uncalled in a pipe (`Effect.orDie`) are detected too. `catchTags` keeps each tag's handler in `tagHandlers`. A data-last combinator inside `.pipe` gets a placeholder `source` with `description: 'pipe-input'`; explain prints it as "(the piped effect)"
- `retry` / `timeout` / `resource` — resilience patterns. `resolveRetryPolicy` (`retry-timeout-analyzers.ts`) unwraps `{ schedule, times, while, until }`, follows schedule consts and shorthand properties to their `Schedule.*` chain, and `timeoutOrElse({ duration })` reads its duration. `resource.resourceOperation` names the combinator (`acquireRelease`, `acquireUseRelease`, `ensuring`, `onError`); data-first `onError`/`onExit` read `(effect, cleanup)`. Diagrams run `acquireUseRelease` as acquire → use → release; a scoped `acquireRelease` releases at scope close, so `mermaid` draws it as a dashed `on scope close` edge and railway shows only the acquire
- `conditional` / `decision` / `switch` — control flow
- `layer` / `stream` / `fiber` — Effect ecosystem constructs. `mermaid-layers` draws every layer in the file, including factories such as `(dep) => Layer.succeed(Tag, ...)`, in one diagram. A merge-like stream operator keeps the other streams in `branches` (`Stream.merge(a, b)` → `b`), and `getStaticChildren` walks them. A pipe with a `Stream.*` base or argument goes to `analyzeStreamCall`; operators after the sink (`Stream.runDrain, Effect.forkChild`) go through `analyzePipeTail`, the same handler, span and type-flow pass as `analyzePipeChain`, and a later `.pipe` on that Effect keeps the analyzed base whole. A fork operator passed uncalled (`BARE_FORK_OPERATIONS`, including v4 `forkChild`/`forkDetach`) becomes a `fiber` node only as an applied pipe argument (`x.pipe(f)`, or `pipe(x, f)` after the input), looking through `as`/`satisfies`/parens
- `transform` — map/flatMap/tap operations. Taps (`TAP_TRANSFORMS`) analyze their last argument into `callback` (inline function or a reference like `svc.cleanup`; not `tapBoth` objects), and `getStaticChildren` includes it. A ternary over Effects (`c ? a : b`) becomes a `raw-ternary` decision
- `opaque` / `unknown` — unsupported or unanalyzable
- Plus: `terminal`, `try-catch`, `loop`, `cause`, `exit`, `schedule`, `match`, `scope-resource`, and more. `loop` records `concurrency` from a trailing `{ concurrency }` option; `parseEffectAllOptions` resolves a named const through the checker

All types use `readonly` everywhere. See `StaticFlowNode` union in `src/types.ts` for the full set.

**Program error types:** `root.errorTypes` comes from the checker's `E` for the whole program (`programErrorTypes` in `analysis-utils.ts`), so caught and remapped errors drop out. For `Effect.gen(...).pipe(...)` the type comes from the outer pipe. The per-node union (`collectErrorTypes`) is the fallback when the type does not resolve.

## CLI Usage

```
effect-analyze [PATH] [options]
```

PATH defaults to `.` (current directory). A file or a directory writes colocated `.effect-analysis.md` next to each file containing Effect programs (`--no-colocate` prints only); a single file also prints its diagram. With `-o`, a single file skips the colocated file unless `--colocate` is also given. An explicit `mermaid-*` format on a single file colocates only that diagram, fenced (`writeColocatedDiagrams`); other formats colocate the full report. Linear programs are colocated as railway. `trivial-programs.ts` hides classes, `Effect.runPromise` entrypoints and single-call direct programs; a direct program whose one child is a whole chain (`pipe`, `stream`, `loop`, `parallel`, `race`, `error-handler`, `retry`, `timeout`) stays visible.

`-h, --help` and `-v, --version` print and exit 0 (`cli-help.ts`; the version is
read through the package's own `./package.json` export, so it resolves the same
from `src` and `dist`). Any other argument starting with `-` that no branch of
`parseArgs` claims becomes an `Unknown option: <flag>` error. The default path
is `.`, so a flag that fell through instead would analyze the whole current
directory and write a report beside every file. Add a new flag to `parseArgs`
and `HELP_TEXT` together.

### Paths

A path argument is a file, a directory (walked for `.ts`/`.tsx`, skipping `node_modules` and `.git`, depth 10), or a glob. Several paths analyze in turn, so an unquoted shell glob works; a quoted glob is expanded by the CLI itself through `expandCliPaths` (`cli-support.ts`, backed by `fs.glob`). A pattern matching nothing fails with `No files matched: <pattern>`.

Multi-path runs go through `runManyPaths` (`cli.ts`), which refuses modes that read one directory (`--coverage-audit`, `--service-cycles`), follow one file (`--watch`, `--entry-points`, `--config-leaks`, `--cli-commands`), write one file (`--output`), or render from one entry point (`SINGLE_PATH_FORMATS`). Modes dispatched before path resolution (`--lint-source`, the report flags, the rules flags) reject extra positionals outright; `--diff` reads the positionals itself.

### Output Streams

The rendered result goes to stdout; progress and counts go to stderr through `logProgress` (`cli-mode-analysis.ts`), so `--format mermaid > file.mmd` yields a file that parses. `--quiet` silences the status lines. In a multi-path run `--format json` is collected and printed as one array — `runAnalysis` takes an optional `emit` sink for exactly that.

### Output Formats

`effect-analyze <path> --format <fmt>`:

| Format | Description |
|--------|-------------|
| `auto` | Best diagram for program (default) |
| `json` | Raw IR as JSON |
| `mermaid` | Generic flowchart |
| `mermaid-paths` | Path-based rendering (with style-guide heuristics) |
| `mermaid-enhanced` | Enhanced Mermaid with colors/styles |
| `mermaid-railway` | Happy path + error branches; steps labelled by callee, err nodes by TaggedError `_tag` (`typeSignature.errorTags`). Error taps (`ERROR_TAP_TRANSFORMS`, `onError`), piped or data-first, draw as `-.->|tapError|` side branches off the guarded step |
| `mermaid-services` | Service dependency map |
| `mermaid-errors` | What each handler does to each error (`caught by` / `mapped by` / `dies at` / `swallowed by`); errors nothing intercepts go to a neutral `E (reaches caller)` node. Renders a `((No handlers - see railway))` marker when no handler touches the channel, so auto mode drops it; `--format mermaid-errors` passes `when: 'always'` |
| `mermaid-decisions` | Control flow |
| `mermaid-causes` | Cause/error cause chain diagram |
| `mermaid-concurrency` | Parallel/race |
| `mermaid-timeline` | Step sequence |
| `mermaid-layers` | Layer composition |
| `mermaid-retry` | Retry/resilience patterns |
| `mermaid-testability` | Testing readiness diagram |
| `mermaid-dataflow` | Variable flow |
| `mermaid-statechart` | State machine as `stateDiagram-v2` (coverage-annotated) |
| `svg-statechart` | Self-contained XState-styled statechart SVG (coverage-annotated) |
| `statechart-html` | Local visualizer page: SVG, coverage, XState export |
| `xstate-config` | XState v5 `createMachine()` config for stately.ai/viz |
| `machine-json` | XState v6 `MachineJSON` (`toMachineJSON` / `renderMachineJSON`); round-trips through `fromMachineJSON`. When no explicit machine is found, falls back to railway Effect IR via `irToStateMachine` (`source: 'effect-ir'`) |
| `statechart-coverage` | Completeness report; exits non-zero on warnings (CI gate) |
| `explain` | Plain-English narrative: steps, `Type: Effect<A, E, R>`, services (including those of yielded sub-programs), error paths, concurrency. Steps lifted with `tryPromise`/`promise`/`try`/`sync` are named after the wrapped call (`wallet.getBalance`); plain-value early returns show as `Returns ...`. A binding whose yield is part of a larger expression shows the whole expression (`stale = (yield* store.get(key)) !== epoch`) with the yielded effect's steps beneath it. A branch with no steps reads as `Unless <condition>:` above the steps that do run. A returned object with methods shows its member names (`Returns { read, write }`), with the steps that build its other values beneath. A fork at the end of a pipe reads `Runs the above in a background fiber (forkScoped)`, and a program whose only concurrency is a fork reports `Concurrency: runs work in a background fiber`. `Effect.repeat` shows its schedule. Types cut for length end in `…` |
| `summary` | One-liner |
| `stats` | Complexity metrics |
| `matrix` | Dependency matrix |
| `showcase` | Multi-program showcase |
| `api-docs` | API documentation (HttpApi) |
| `openapi-paths` | OpenAPI paths JSON |
| `openapi-runtime` | Runtime OpenAPI via `OpenApi.fromApi()` |
| `migration` | Migration opportunities: pattern findings first (retry loop, timeout race, `Error` subclass, constructor injection, `try/finally` release) with `kind`, `effectApi` and `explanation`, then syntax findings |

### Diff & Regression Detection

Compare program versions structurally (not text diff):

```bash
effect-analyze --diff v1.ts v2.ts                  # Two local files
effect-analyze --diff src/wf.ts                     # HEAD vs working copy
effect-analyze --diff main:src/wf.ts src/wf.ts      # Git ref vs local
effect-analyze --diff gh:#123                        # GitHub PR auto-discover
effect-analyze --diff gh:#123 src/wf.ts              # GitHub PR specific file
effect-analyze --diff v1.ts v2.ts --regression       # Flag removed steps and blocks as regressions; a step swapped in place is `replaced`, not removed
effect-analyze --diff v1.ts v2.ts --include-trivial  # Include trivial changes
effect-analyze --diff before.ts after.ts            # before.ts without Effect: migration summary
```

When the before side has no Effect programs, `summarizeMigrationDiff` (`diff/migration-diff.ts`) reports its migration opportunities against the after side's programs and their E and R (markdown, or `--format json`).

Renderers: `renderDiffMarkdown()`, `renderDiffJSON()`, `renderDiffMermaid()`

### PR Review (`review` subcommand)

```bash
effect-analyze review                          # working tree vs HEAD
effect-analyze review --base origin/main src/  # branch vs main, restricted to src/
effect-analyze review --base main --head HEAD --format json --fail-on-regression
effect-analyze review --include-tests          # also review *.test.ts / *.spec.ts
effect-analyze review --diagrams collapsed     # fold the railway diagrams (open by default)
```

`review` is dispatched before `parseArgs` (like `diagnostics`) and parses its own
flags in `cli-mode-review.ts`; the core is `buildReview` / `renderReviewMarkdown`
in `pr-review.ts`. Both refs are checked with `git rev-parse --verify` first and
a missing one fails with a `ReviewError` naming the `git fetch` to run. It lists
changed `.ts`/`.tsx` files with `git diff --name-status --find-renames` (`.d.ts`
and `node_modules` excluded, tests too unless `--include-tests`; untracked files
are included when `--head` is omitted; a rename keeps `previousPath` so the file is diffed against its old
self rather than read as a removal plus an addition), analyzes both sides with
`analyzeEffectSource`, pairs programs by name *and occurrence* (a file can hold
two `main`s), diffs each pair with `diffPrograms({ regressionMode: true })`, and
lints both sides with `lintSourceCode`, keeping findings whose `rule|message`
key is new on the head side (`info` severity is dropped: it repeats on every PR).
Language service findings (`review-types.ts`) count when the change touched their line
and `finding-baseline.ts` finds no match at base. `review-snapshot.ts` writes a ref to
a temp directory through a private git index and links installed dependencies.
`review-input-audit.ts` then checks that the types come from that ref: it follows
imports and ambient declarations with TypeScript's own resolution, compares installed
packages with the ref's lockfile (`lockfiles.ts`, `locked-versions.ts`), and reports
inputs from outside the ref. An unavailable ref lands in `typeAwareSkipped`.
Risk is `high` on any regression or new lint error, `moderate` on a new warning
or a program that crossed the cyclomatic warning threshold, else `low`. The
markdown starts with `<!-- effect-analyzer-review -->` so a bot can find and
update its own comment; JSON output embeds the markdown so a bot needs one run.
The repo-root `action.yml` is a composite action wrapping this command (default
`cli` runs `effect-analyzer@4`; a comment that cannot be posted, as on a fork PR,
is a `::warning`, not a failure; annotation text is workflow-command escaped in
jq); `release.yml` moves the `v4` tag on publish so `uses:
jagreehal/effect-analyzer@v4` tracks 4.x; `.github/workflows/effect-review.yml`
dogfoods it with the branch's own build.

### Runtime Overlay

`--runtime-trace <file>` colors a `--format mermaid` diagram with a captured trace. The file is a nested span tree (`spanId`, `name`, `status: ok | error | unset`, optional `durationMs` and `running`, `children`), decoded by `traceFromSpanTree()`; `traceFromEffectSpans()` and `traceFromOpenTelemetry()` cover the other two shapes.

Spans join to IR nodes by nested span path, falling back to the longest path suffix that identifies a single node, so spans opened above the analyzed program still resolve what runs beneath them. The diagram ends with `%% runtime overlay: N matched, N matched by suffix, N unmatched, N ambiguous`; `RuntimeOverlayResult` carries the same four lists.

### Interactive HTML

```bash
effect-analyze ./program.ts --format mermaid --html
effect-analyze ./program.ts --html --html-output=docs/program.html
```

Self-contained HTML with 6 themes: `midnight | ocean | ember | forest | daylight | paper`. Features: search/filter, click nodes for source location/IR, path explorer, complexity heatmap, data flow and error flow overlay toggles.

Library: `renderInteractiveHTML(ir, options)` from `src/output/html.ts`

### Colocated Analysis Docs

```bash
effect-analyze src/                            # Writes .effect-analysis.md next to each file
effect-analyze src/ --no-colocate              # Skip writing files, print summary only
effect-analyze src/ --no-colocate-enhanced     # Use standard Mermaid (not enhanced)
effect-analyze src/ --colocate-suffix=analysis # Custom suffix: foo.analysis.md
effect-analyze ./file.ts                       # Single file: writes file.effect-analysis.md and prints the diagram
effect-analyze ./file.ts --no-colocate         # Print only
```

### Coverage Audit

```bash
effect-analyze ./src --coverage-audit                  # Full audit report
effect-analyze ./src --coverage-audit --json-summary   # CI mode (JSON only)
effect-analyze ./src --coverage-audit --show-suspicious-zeros
effect-analyze ./src --coverage-audit --show-by-folder
effect-analyze ./src --coverage-audit --per-file-timing
effect-analyze ./src --coverage-audit --min-meaningful-nodes 3
effect-analyze ./src --coverage-audit --exclude-from-suspicious-zero "test"
effect-analyze ./src --coverage-audit --known-effect-internals-root ./packages/core
```

Reports: discovered/analyzed/failed counts + percentages, suspicious zeros, top unknown files/reasons, folder aggregation.

### Diagram Quality

```bash
effect-analyze ./src --quality                               # Readability heuristics
effect-analyze ./src --quality --quality-eslint .cache/eslint.json  # + ESLint hints
```

### Test Matrix Generation

Library API for generating test coverage matrices from program paths:

```typescript
import { generateTestMatrix, formatTestMatrixMarkdown, formatTestMatrixAsCode, formatTestChecklist } from 'effect-analyzer/analysis';
```

### Watch Mode

```bash
effect-analyze ./program.ts --watch        # Re-analyze on file change
effect-analyze ./program.ts -w --cache     # With caching for performance
```

### `@effect/tsgo` relationship

`effect-analyze` is a drop-in replacement for the `effect-tsgo` CLI, and the
rule that keeps it one is: **never reimplement what `@effect/tsgo` already
does.**

- `effect-analyze setup | config | patch | unpatch | get-exe-path` spawn the
  installed `@effect/tsgo` binary verbatim (`cli-diagnostics.ts`,
  `PROXIED_TSGO_COMMANDS`). Do not reimplement these — the interactive rule
  picker and the binary patcher move on upstream's release cadence.
- `effect-analyze diagnostics` forwards argv untouched, so upstream validates
  its own flags, applies its own `--severity` semantics and picks its own exit
  code. Only `--fail-on` and `--no-analyzer` are consumed by us
  (`splitDiagnosticsArgs`). A flag of our own is added there and nowhere else.
- Upstream's stdout is passed through. `text`, `pretty` and `github-actions`
  are byte-identical when the analyzer has nothing to add; `--format json` is
  re-serialised only to attach `source` to every entry, preserving upstream's
  `diagnostics` array entry for entry and in order.
- When upstream produces no report — a failed invocation, or `--help` — its
  stdout, stderr and status pass through untouched and no gating is applied
  (`producedReport`). Upstream exits 1 for failed invocations exactly as it does
  for a run that found errors, so status alone cannot tell them apart; `--help`
  exits 0.
- `--project` and `--file` together are a union, as upstream treats them.

`@effect/tsgo` reads the project's own plugin entry, whose canonical name is
**`@effect/language-service`** (upstream `etscore.EffectPluginName`). Fixtures use
that name. `--lspconfig` replaces every configured severity, so the configured run
comes first and `DEFAULT_LSPCONFIG` covers what it skipped: `runTsgoDiagnostics`
merges the two by file, and `diagnostics` repeats a run that skipped every file.
A project on TypeScript 5 or 6 runs from `bundledToolchainCwd`, which supplies
TypeScript 7.

The language service runs by default:

- `checkFilesWithTsgo` (`tsgo-diagnostics.ts`) checks each file under the innermost
  tsconfig that includes it, directly or through `references` (`tsconfigs.ts`). It
  skips an outer config with no `files` or `include` that a nearer one extends.
  `checkProjectWithTsgo` backs `--tsgo=<tsconfig>` and throws when it cannot run.
- Plain runs print through `cli-language-service.ts` on stderr. `--lint-source` and
  `--agent-report` go through `lint-session.ts`.
- The LSP server (`lsp/language-service.ts`) spawns the CLI per document on open and
  save, and kills its process group on edit, close and exit.

Parity is enforced by tests that run both binaries and compare
(`cli.diagnostics.test.ts`). Changing rendering, ordering or exit codes here
means changing those tests, which is the signal to ask whether the change
belongs upstream instead.

Diagnostic identity: `LintFinding.fingerprint` (`fingerprintOf`) is frozen —
baselines from earlier releases carry it and `--fail-on-new` compares against
it. Adding a field to that key renumbers every existing finding.

### All CLI Flags

| Flag | Description |
|------|-------------|
| `-f, --format <fmt>` | Output format (see table above) |
| `--export <name>` | For `openapi-runtime`: HttpApi export name |
| `-o, --output <file>` | Output file (default: stdout) |
| `-d, --direction <dir>` | Mermaid direction: TB, LR, BT, RL. Unset by default, so each format keeps its own default (LR for railway, services, errors, retry, testability, dataflow) |
| `--runtime-trace <file>` | Overlay a span-tree JSON trace on `--format mermaid` |
| `-c, --compact` | Compact output |
| `--pretty` | Pretty-print (default) |
| `--tsconfig <path>` | Custom tsconfig.json path |
| `--extensions <list>` | Extensions to discover in a directory walk (default: `ts,tsx`) |
| `--max-depth <n>` | Directory walk depth (default: 10) |
| `--tsgo[=<tsconfig>]` | Check one named project with `@effect/tsgo`, failing if it cannot run. By default each file is checked under the nearest tsconfig that includes it |
| `--no-tsgo` | Skip the default `@effect/tsgo` checks (plain runs, `--lint-source`, `--agent-report`) |
| `--fail-on <severity>` | Exit 1 on a finding at or above `error`/`warning`/`info` (for `--lint-source`; omit for an advisory run) |
| `--no-metadata` | Exclude metadata |
| `--colocate` | Write colocated .md (the default; with `-o`, writes both) |
| `--no-colocate` | Print only; skip writing files |
| `--no-colocate-enhanced` | Standard Mermaid in colocated docs |
| `--colocate-suffix <s>` | Custom suffix (default: `effect-analysis`) |
| `-q, --quiet` | Minimal output |
| `--no-color` | Disable colors |
| `-w, --watch` | Watch mode (watches the containing directory, so atomic saves survive) |
| `--cache` | Cache for watch |
| `-m, --migration` | Migration assistant (`--format json` or `markdown` for structured output) |
| `--program <name>` | Render only the named program (one diagram per run; skips the trivial filter) |
| `--ascii` | Replace em dashes, arrows and ellipses with ASCII |
| `--enable-rule <id>` | Turn on an opt-in source rule, e.g. `barrel-import-from-effect` (repeatable) |
| `--diff` | Semantic diff mode |
| `--regression` | Flag regressions in diff |
| `--include-trivial` | Include trivial diff changes |
| `--coverage-audit` | Project coverage audit |
| `--json-summary` | Audit: JSON-only output (CI) |
| `--show-suspicious-zeros` | Audit: list 0-program Effect files |
| `--show-top-unknown` | Audit: top files by unknown rate |
| `--show-top-unknown-reasons` | Audit: top unknown reasons |
| `--show-by-folder` | Audit: folder aggregation |
| `--per-file-timing` | Audit: per-file durations |
| `--min-meaningful-nodes <n>` | Filter small programs |
| `--exclude-from-suspicious-zero <pat>` | Exclude pattern (repeatable) |
| `--known-effect-internals-root <path>` | Treat local imports as Effect |
| `--quality` | Diagram quality heuristics |
| `--quality-eslint <path>` | ESLint JSON for quality hints |
| `--style-guide` / `--no-style-guide` | Style guide heuristics |
| `--service-map` / `--no-service-map` | Service map (default: on) |
| `--html` | Interactive HTML output |
| `--html-output <path>` | HTML output path |

## Library API

### Primary Analysis

```typescript
import { analyze } from 'effect-analyzer/analysis';
const ir = await Effect.runPromise(analyze('./program.ts').single);
const all = await Effect.runPromise(analyze('./program.ts').all);
const named = await Effect.runPromise(analyze('./program.ts').named('myProgram'));
```

### Advanced Analyses

Exported from the focused package entry points, primarily `effect-analyzer/analysis` and `effect-analyzer/diagram`:

- **Composition:** `analyzeProgramGraph()`, `analyzeProjectComposition()`
- **Data flow:** `buildDataFlowGraph()`, `buildLayerDependencyGraph()`
- **Error flow:** `analyzeErrorFlow()`, `analyzeErrorPropagation()`, `errorDisposition(handlerType)` → `'handled' | 'transformed' | 'defect' | 'swallowed'`. Handler semantics live in one table (`HANDLER_TABLE` in `error-flow.ts`): disposition + scope (`all` / `tags` / `partial` / `none` — the `filter*` operators test the success value and remove nothing). Qualified error names (`Cause.NoSuchElementError`) are identities; tags match with the qualifier dropped.
- **Service flow:** `analyzeServiceFlow()`, `buildProjectServiceMap()`
- **State flow:** `analyzeStateFlow()` — Ref/state tracking
- **Scope/resource:** `analyzeScopeResource()` — Resource lifecycle
- **Observability:** `analyzeObservability()` — Spans, logs, metrics
- **DI completeness:** `checkDICompleteness()` — Service satisfaction
- **Strict diagnostics:** `validateStrict()` — Strict mode validation
- **Match analysis:** `analyzeMatch()` — Match statement patterns
- **State machines:** `analyzeStateMachines(filePath)` — extracts `@typeonce/effect-machine` machines (`Machine.make({...}).handle({...})`, plus a stored definition handled more than once, which yields one machine per `.handle`): the state tree from `Machine.states` (>= 0.6) or `Machine.defineStates` (<= 0.5) — dotted paths, `type: 'parallel'`/`'final'`, compound `initial` — and transitions from the handler tree (`on` / `always` / `onDone`, plus an invoke builder's `.onDone` / `.onFailure` as `trigger: 'done'`/`'error'`) with targets resolved off the `full` / `local` / `branch` builders on either the handler's own parameter (`(to) => to.full.X()`) or the destructured `target`. `to.branches({ name: { target } })` supplies the guard label. Declared alphabet is the state tree + the `events:` array or `Machine.events(...)` descriptor (`alphabetSource: 'config'`); `summarizeAlphabet(machine)` gives the state/event counts for a summary line. `fromMachineJSON()` ingests XState `MachineJSON` into the same IR. XState v6 / `@xstate/effect` machines (`createMachine`, `setup().createMachine`, `setupEffect().createMachine` imported from `xstate` or `@xstate/effect`) come from `state-machine-xstate.ts`, which converts the config literal to MachineJSON (`source: 'xstate'`); transition functions yield one branch per returned object, guarded by the enclosing `if` / ternary conditions; a root without `initial` or with its own handlers becomes a state named after the machine. Examples: `examples/xstate-effect-workflows`. `computeStateMachineCoverage()` flags unhandled events / unreachable states / undeclared symbols. Renderers: `renderStatechartMermaid`, `renderStatechartSVG` (compound/parallel states as nested containers), `renderStatechartVisualizerHTML`, `renderXStateConfig`, `toMachineJSON` / `renderMachineJSON`, `renderCoverageReport`, `hasCoverageWarnings`. CLI handled by `runStatechartMode` (early dispatch; reads machines from source, falling back to Effect IR railway machines).
  - Convention guide: `apps/docs/src/content/docs/reference/state-machines.mdx` (https://jagreehal.github.io/effect-analyzer/reference/state-machines/)
  - Live charts on that page: `<Statechart src="x.json" />` (`apps/docs/src/components/Statechart.astro`) embeds autovisualizer over `apps/docs/public/machines/*.json`. `pnpm --dir apps/docs generate:machines` regenerates the JSON with `--format machine-json`. Files without an explicit machine fall back to `irToStateMachine` (`output/railway-machine.ts`), built on the shared railway step model in `output/railway-steps.ts` that `mermaid-railway` also uses. Error taps chain in callback order and only the last one is final; tags are `success` / `error`.
- **Platform:** `analyzePlatformUsage()` — Platform detection
- **Testing:** `analyzeTestingPatterns()` — Test pattern detection
- **Version:** `getEffectVersion()`, `checkVersionCompat()`
- **Generator:** `analyzeGenYields()` — Yield analysis
- **SQL:** `analyzeSqlPatterns()` — SQL pattern detection
- **RPC:** `analyzeRpcPatterns()` — RPC pattern analysis
- **Batching:** `analyzeRequestBatching()` — Request batching
- **STM:** `analyzeStm()` — Software transactional memory
- **Playground:** `exportForPlayground()`, `encodePlaygroundPayload()`

### Output Renderers

```typescript
import {
  renderStaticMermaid, renderEnhancedMermaid, renderRailwayMermaid,
  renderMermaidWithRuntimeTrace, traceFromSpanTree, traceFromEffectSpans, traceFromOpenTelemetry,
  renderInteractiveHTML,
  renderDiffMarkdown, renderDiffJSON, renderDiffMermaid,
  generateTestMatrix, formatTestMatrixMarkdown, formatTestMatrixAsCode, formatTestChecklist,
  renderDocumentation, renderMultiProgramDocs,
  generateShowcase,
  computeProgramDiagramQuality, buildTopOffendersReport,
} from 'effect-analyzer/diagram';
```

Every `mermaid-*.ts` renderer escapes node labels through the shared
`escapeMermaidLabel` (`analysis-utils.ts`), which collapses whitespace runs to a
single space — labels are built from source text that wraps across lines, and a
raw newline inside `["..."]` will not parse. `mermaid.ts` keeps its own escape
because it substitutes characters rather than entity-encoding them.

## Quick Reference

### Adding a New Analyzer

1. Create `src/my-analysis.ts` with a function taking `StaticEffectIR`
2. Export from the relevant package entry (`analysis-entry.ts`, `diagram-entry.ts`, `rules-entry.ts`, or `migration-entry.ts`)
3. Walk IR tree recursively:
   ```typescript
   import { getStaticChildren } from './analysis-utils';
   function visit(node: StaticFlowNode) {
     // process node
     for (const child of getStaticChildren(node)) visit(child);
   }
   visit(ir.root); // ir.root is the top-level StaticEffectProgram
   ```
4. Add tests with fixtures in `src/__fixtures__/`

### Adding a New Output Format

1. Create `src/output/my-format.ts` with render function taking `StaticEffectIR`
2. Export from `src/diagram-entry.ts`
3. Add the `--format` value in `src/cli-options.ts`, list it in `src/cli-help.ts`, and dispatch it from `main` in `src/cli.ts` (mode bodies live in `src/cli-mode-*.ts`, never inline in `main`).
   `cli-help.test.ts` reads the parser's source and fails the build if a flag or `--format` value is missing from `HELP_TEXT`.
   Enum flags reject unknown and missing values: `parseArgs` is pure and returns `{ pathArg, options, errors }`, leaving the option at its default and pushing a message; `cli.ts` prints the errors and exits 1. Never `process.exit` from the parser
4. Add to `src/output/auto-diagram.ts` if it should be auto-selected

### Adding a New Node Type

1. Add type to `StaticFlowNode` union in `src/types.ts`
2. Handle in `core-analysis.ts` or `effect-analysis.ts`
3. Update `getStaticChildren()` in `types.ts`
4. Handle in relevant output renderers (`output/mermaid.ts`, etc.)

## Testing

**Framework:** Vitest. Tests colocated as `*.test.ts`.

**Pattern:** Fixture-based analysis validation:
```typescript
import { analyze } from "./analyze"
import { Effect } from "effect"

it('detects parallel patterns', { timeout: 20_000 }, async () => {
  const irs = await Effect.runPromise(analyze(fixturePath).all);
  expect(irs.length).toBeGreaterThanOrEqual(1);
  // Check node types, diagram content, etc.
});
```

**Fixtures:** `src/__fixtures__/*.ts` — add new patterns here, then reference in tests. Anything that depends on types (error channels, yieldable errors, concurrency consts) needs a fixture file: `analyzeEffectSource` runs in memory and cannot resolve `effect`. dprint skips `src/__fixtures__/`, so fixture line numbers stay put.

**For source-level tests (no fixture file):**
```typescript
import { analyzeEffectSource } from "./static-analyzer"
const [ir] = await Effect.runPromise(analyzeEffectSource(`
  import { Effect } from "effect";
  export const myProgram = Effect.gen(function* () { ... });
`));
```

**Run:** `pnpm test` (all), `pnpm test:watch` (dev), `pnpm quality` (lint + type-check + test)

## Build

```bash
pnpm build       # tsup package entry points, CLI, and LSP; tsc declarations
pnpm type-check  # tsc --noEmit
pnpm lint        # oxlint src (--deny-warnings) + package-boundary import checks; root also runs dprint check
pnpm format      # dprint fmt (repo root)
pnpm quality     # build, lint, dprint check, type-check, test, example type-check
```

**Entries:** root plus `analysis`, `diagram`, `rules`, `migration`, `browser`, and `effect-workflow` package exports; `src/cli.ts` (CLI); `src/lsp/server.ts` (LSP)

## Code Style

dprint formats the repo (`dprint.json`): double quotes, no semicolons, 120 columns, no trailing commas. oxlint (`packages/effect-analyzer/.oxlintrc.json`) treats every rule as an error or off; generic array types (`ReadonlyArray<T>`) and inline `type` imports are required. CLI error text goes to `process.stderr.write`, since `no-console` applies outside tests.

Type-aware Effect rules come from `@effect/tsgo` as `effecttsgo/*` in the same config. Most tsgo rules default to off, so enable a new one there explicitly. Wrap sync throwing calls in CLI modes with `cliTrySync` (and promises with `cliTry`) from `cli-support.ts` so failures surface as a `CliError`. `global-json` and `global-json-in-effect` stay off: the CLI serialises its own output with `JSON`.

## Key Patterns

- **Effect-first:** All async operations use `Effect.gen`, `Effect.try`, `Effect.forEach`
- **Visitor pattern:** Recursive walks via `getStaticChildren(node)`
- **WeakMap caching:** `effectAliasCache`, `nodeTextCache` keyed by SourceFile/Node
- **Pattern maps:** `ERROR_HANDLER_PATTERNS`, `CONDITIONAL_PATTERNS`, `TRANSFORM_OPS` in `analysis-patterns.ts`
- **Unwrap before reading an expression:** `unwrapExpression(node)` from `analysis-utils.ts` strips `as`, `satisfies`, `!`, `<T>` and parens. `analysis-utils.ts` imports nothing local, which is what keeps `core-analysis` ↔ `effect-analysis` acyclic
- **Typed errors:** `AnalysisError` with codes (`NO_EFFECTS_FOUND`, `FILE_NOT_FOUND`)
- **Semantic roles:** Nodes tagged with `SemanticRole` for filtering/styling
- **Graph algorithms:** cycles, strongly connected components, topological order and reachability come from `@statelyai/graph`. Convert to its `{ nodes, edges }` shape with one edge per node pair (see `toLayerDependencyEdges` in `layer-graph.ts`, `toStepGraph` in `data-flow.ts`). Cycle enumeration grows exponentially, so cap it (`genCycles` plus a limit) or use `getStronglyConnectedComponents` when you only need membership

## Common Mistakes

- **Forgetting `readonly`** on new type fields — all IR types are immutable
- **Not handling new node types** in `getStaticChildren` — causes silent omission in traversals
- **Long timeouts in tests** — ts-morph project creation is slow; use `{ timeout: 20_000 }`
- **Mutating IR** — create new objects, never mutate existing nodes
- **Quote-specific source scans** — tests that read our own source (for example `cli-help.test.ts`) must match either quote style
