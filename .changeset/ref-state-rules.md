---
"effect-analyzer": minor
---

Add Ref state analysis for Effect programs.

- Two source rules check `Effect.gen` and `Effect.fn` bodies. `ref-flag-not-restored` finds a flag that a failure, interruption or early return leaves set. `ref-check-then-act` finds a Ref read that a later write acts on after the program suspends.
- `--ref-map` lists each Ref with its readers and writers, and names a writer that skips a companion call its siblings make.
- `review` adds state leads: each Ref a change touches, with its writers, readers and rule hints.
- Railway diagrams draw `ensuring`, `onExit`, `onInterrupt` and scoped releases as finalizer branches and mark uninterruptible steps.
- A new `effect-analyze` agent skill ships under `skills/`.
- Dependencies move to their latest releases, including `effect` 4.1.7 and `@effect/tsgo` 0.74.1.
