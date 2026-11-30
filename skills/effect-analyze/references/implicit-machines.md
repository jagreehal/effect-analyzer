# Find implicit state machines in Effect code

An implicit machine is a lifecycle whose phase lives in separate Refs, flags,
`Option` handles, or fibers instead of one explicit state. The test: does an
event's correct outcome depend on a persistent phase or combination?

For a diff, use [review.md](review.md) instead.

## Sweep

1. **Bound and inventory.** List the source areas in scope (packages,
   services, layers) with rough file counts. That list is the coverage record.
2. **Seed with the analyzer.**

   ```sh
   npx effect-analyze <area> --lint-source --no-colocate --format json
   npx effect-analyze <area> --coverage-audit --show-suspicious-zeros
   npx effect-analyze <area> --ref-map --format json
   ```

   The ref map is the fastest candidate list: a service with several written
   Refs, or one Ref with many writers, is usually a lifecycle. Its parity
   leads are sibling-parity findings to confirm.

   Keep `ref-flag-not-restored`, `ref-check-then-act`, `fiber-potential-leak`,
   `mutable-in-concurrent`, `swallowed-error`, `deferred-no-resolve` and
   `resource-missing-scope` hits as leads. Suspicious-zero files import Effect
   but the analyzer found no programs: read them by hand.
3. **Sweep each area** for these signals, then record candidates before
   moving on. Don't spend the budget on the first dense area.
   - Several `Ref.make` in one service or layer, especially booleans and
     `Option<Fiber>`/`Option<Handle>` (absence means a phase).
   - `Ref.get` followed by `if` and a later `Ref.set` on the same Ref.
   - `Effect.fork*` whose fiber is stored in a Ref, or not stored at all.
   - `Deferred` used as a "started" or "ready" latch; `Latch`, `Semaphore`.
   - Status literals or tagged states compared in several modules.
   - Generation/epoch counters, and places that should compare them after a
     `yield*` and don't.
   - `SubscriptionRef`/`PubSub` state that consumers rebuild on their own.
   - Retry/timeout/schedule around a stateful effect.
   - Existing `@typeonce/effect-machine` machines: check them with
     `--format statechart-coverage` (unhandled events, unreachable states).
4. **Per candidate**, record the state-bearing values and owner, initial
   phase, events, guards, effects, and terminal/recovery paths. Trace one
   normal and one failure-or-interruption path. Check it against
   [effect-bugs.md](effect-bugs.md) with its parity checks.
5. **Report every candidate** in one ranked table: name, `path:line`,
   state-bearing values, risk, one line on the conflict. Detail and diagrams
   for the top ones. If areas remain unswept, lead with partial coverage and
   name them.

## Rank

Merge rows that track one entity in one owner first. Then score:

1. **Encoded phases:** how many values fold into one lifecycle, and how many
   combinations are meaningless.
2. **Reach:** how many modules read or write them; a service other features
   depend on outranks a leaf.
3. **Async exposure:** `yield*` points between read and act, forks, retries,
   interruption, error paths that don't restore.
4. **Consequence:** lost data, duplicated effects, leaked fibers or
   resources, work attributed to the wrong owner outrank a stale label.

## Show a candidate

Give each top candidate a Mermaid `stateDiagram-v2` in the product's words,
labeled "estimated from source", with guards, failure and interruption paths
kept. When the user wants an interactive view, write the same as an XState config.
A candidate keeps its table row whether or not it gets a diagram.

## Keep the inventory

When you can write files, keep the ranked table and per-candidate detail
(states, transition table with deciding `path:line`, rules it must keep,
reachable invalid states) in one document in a task-owned directory, and
update it in place on later sweeps. Ask before filing issues.

## Prevent new implicit machines

After the first explicit change, offer this for the repo's AGENTS.md or
CLAUDE.md, and add it only when the user agrees:

```md
- Model a lifecycle with more than two phases, or any phase that crosses a
  yield*, fork, retry, or another service, as one tagged state (Data.TaggedEnum
  in a Ref updated with Ref.modify, or an effect-machine). Do not add boolean
  Refs or status strings that encode the same lifecycle. Reset phase state in
  Effect.ensuring, not after the last step.
```
