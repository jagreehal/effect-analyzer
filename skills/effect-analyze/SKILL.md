---
name: effect-analyze
description: Understand, diagram, and review Effect-TS code with the effect-analyzer CLI (effect-analyze). Use to draw an Effect program (railway, services, errors, statechart), find implicit state machines hidden in Ref flags and fibers, review a diff or PR for Effect state bugs (stuck flags, check-then-act across yield*, leaked fibers, swallowed errors, missing finalizers), audit error channels and service wiring, and make a lifecycle explicit as a tagged state or an effect-machine. Triggers on "review this PR", "what does this Effect program do", "diagram this", "find state bugs", "find implicit state machines", "make these flags explicit", and Effect lint or diagnostics questions.
---

# effect-analyze

effect-analyzer reads Effect-TS source statically (nothing runs) and builds an
IR of each program: steps, services, error channel, retries, concurrency,
branches. Use the CLI as the engine and this skill as the method.

Run it with `npx effect-analyze` (or the project's package runner). Paths are
files, directories or quoted globs.

Connected to the `effect-analyzer` MCP server (`effect-analyze mcp`), call its
tools instead of the CLI: `analyze` (a file's summary, explanation or diagram),
`review`, `lint`, `ref_map` and `explain_rule` take the same inputs as the
commands below and return the same output.

| Request                                                      | Section                                                       |
| ------------------------------------------------------------ | ------------------------------------------------------------- |
| "what does this program do", "diagram this"                  | [Show a program](#show-a-program)                             |
| "review this PR / diff for bugs"                             | [Review a change](#review-a-change)                           |
| "find implicit state machines", "find state bugs in X"       | [Find implicit state machines](#find-implicit-state-machines) |
| "make these flags explicit"                                  | [Make a machine explicit](#make-a-machine-explicit)           |
| "what's wrong with this codebase", "what should I fix first" | [Audit](#audit)                                               |

Rules everywhere:

- Keep three kinds of evidence apart in every answer: **analyzer output** (a
  rule, a diagram, a diff), **source reading** (your trace with `path:line`),
  and **run results** (tests you actually ran). Never report a run that did
  not happen.
- An analyzer finding is a lead, not a bug. A clean analyzer run is not proof
  of no bugs: the IR does not see runtime ordering, and unknown nodes
  (`--coverage-audit` reports them) are blind spots. Say so.
- Finding, diagramming, and reviewing never edit code. Only
  [Make a machine explicit](#make-a-machine-explicit) changes code, and only
  when asked.
- Do not write colocated `.effect-analysis.md` files into the user's tree
  unless they ask: pass `--no-colocate` (directory runs write them by default).

## Show a program

```sh
npx effect-analyze src/transfer.ts --format summary --no-colocate          # list programs
npx effect-analyze src/transfer.ts --program sendMoney --format mermaid-railway --no-colocate
```

Pick the view that answers the question: `mermaid-railway` (happy path, where
each error leaves it, and dotted finalizer branches for `ensuring`/`onInterrupt`/
release, with `uninterruptible` steps marked; a busy step with no finalizer
branch is a lead), `mermaid-errors` (what can fail and who handles
it), `mermaid-services` (what it requires), `mermaid-concurrency`,
`mermaid-retry`, `mermaid-decisions`, `explain` (plain-language walk), or
`statechart-html --open` for an effect-machine. Add `--assert-diagram-fidelity`
when the diagram must be exact; it fails when unresolved nodes make it a guess.
Show Mermaid in a fenced `mermaid` block.

For an interactive statechart, export `--format xstate-config` and give the JSON
for the user to open in an XState visualizer.

## Review a change

Follow [review.md](references/review.md). In short:

1. `npx effect-analyze review --base <merge-base> --head HEAD --format json`
   for the per-program structural diff, regressions, new lint findings,
   merge-risk verdict, and `stateLeads`: each Ref the change touches with its
   repo-wide writers, readers, and hints. Treat each changed program, new
   finding, state lead, removed handler, and widened error channel as a lead.
2. Check every lead against the kinds in [effect-bugs.md](references/effect-bugs.md)
   and run its parity checks.
3. Close the ledger, re-trace each finding from its cited lines, report.

Ask before posting review comments; a comment is outward-facing.

## Find implicit state machines

Follow [implicit-machines.md](references/implicit-machines.md). Start with
`--lint-source --no-colocate` on the scope and keep the `ref-flag-not-restored`,
`ref-check-then-act`, `fiber-potential-leak`, `mutable-in-concurrent`,
`swallowed-error` and `deferred-no-resolve` hits as seed leads, then sweep the
source for the signals the reference lists. `--ref-map` gives every Ref with
its writers and readers, and flags writers that skip a companion call their
siblings make. The rules see one `Effect.gen`/`Effect.fn` at a time;
machines that span services, fibers, or modules need your reading.

## Make a machine explicit

Report findings first. Change code only when asked, one candidate per change:

1. Write characterization tests for today's observable behavior, plus one
   failing regression test per confirmed finding, in the project's runner
   (`@effect/vitest` `it.effect` when present).
2. Replace the flags with one explicit state, matching what the project uses:
   - `@typeonce/effect-machine` already a dependency: write a `Machine`. The
     analyzer reads it, so `--format statechart-coverage --min-coverage 100`
     and `--format xstate-config` work on the result.
   - otherwise: a `Data.TaggedEnum` (or `Schema.TaggedUnion`) state in one
     `Ref`/`SubscriptionRef`, transitions through `Ref.modify` so the decision
     and the write are one step, `Match.tagsExhaustive` over the state, and
     cleanup in `Effect.ensuring` / `acquireRelease`.
     Ask before adding a new dependency.
3. Delete the flags and derived copies the state replaces.
4. Re-run `--lint-source` on the file (the seed rules must be gone), the
   regression tests, then the whole suite.

Leave a two-phase, single-owner flag with no `yield*` between read and write
as it is, and say why.

## Audit

```sh
npx effect-analyze ./src --agent-report --no-colocate   # prioritized backlog with file:line
npx effect-analyze ./src --error-channel --format json   # generic errors, unhandled types
npx effect-analyze ./src --service-health --format json  # unsatisfied / dead services
npx effect-analyze ./src --ref-map                       # every Ref's writers/readers, sibling-parity leads
npx effect-analyze ./src --coverage-audit                # what the analyzer could not read
npx effect-analyze diagnostics --project tsconfig.json --format json  # Effect language service + analyzer rules
```

`--service-health`, `--format explain` and `--format mermaid-layers` read services
from resolved types. Install the project's dependencies first so `effect` resolves.

`--format mermaid-layers` draws the layers the project defines. Add `--detail verbose`
to see each `Layer.*` call inside them.

Read the coverage before the findings: `summary.tsgo.unchecked`,
`typeAwareSkipped`, and the unknown-node rate say how much the run saw.
`--explain-rule <code>` gives any rule's rationale and a bad/good example.
Gate CI with `--lint-source --baseline <file> --fail-on-new`.
