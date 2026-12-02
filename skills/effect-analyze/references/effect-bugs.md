# Effect state bug kinds, evidence, and the lead ledger

Used by [review.md](review.md) and [implicit-machines.md](implicit-machines.md).

A state bug needs a named state and an event or sequence. If a single run with
fresh state fails the same way, it is an ordinary defect, not a state bug:
report it under **Other defects**.

## Kinds

Check each lead against every kind that fits. Report a bug once, under the
kind that names its cause. The rule in brackets is the analyzer rule that
finds the simple form, when one exists.

1. **Impossible states.** Several `Ref`s, `Option` fields, or booleans encode
   one lifecycle and can disagree: `busy` and `error` both set, a
   `currentFiber` that is `Some` while `status` says idle.
2. **Stuck states.** A `Ref` set to a busy value is reset only at the end of
   the happy path. Any failure, `orDie`, timeout, or **interruption** between
   leaves it set. `Effect.ensuring`, `acquireRelease`, `onExit` cover every
   exit; a reset after the last `yield*` covers one. [`ref-flag-not-restored`]
   A `Deferred` that no path completes, or one path forgets. [`deferred-no-resolve`]
3. **Check then act.** `Ref.get`, then a `yield*` that can suspend, then
   `Ref.set` from the old reading. Two fibers both pass the check: double
   charge, double start. Fix with `Ref.modify`, `SynchronizedRef.modifyEffect`,
   or a `Semaphore`. [`ref-check-then-act`]
4. **Event order.** A late result overwrites a newer one (a slow first
   request after a fast second), a duplicate message is processed twice
   (`Queue`/`PubSub` redelivery, at-least-once consumers), a stream element
   arrives after the consumer moved on.
5. **Fiber lifecycle.** `Effect.fork`/`forkDaemon` (v4: `forkChild`/`forkDetach`)/`runFork` with no join,
   interrupt, or scope, so work outlives its phase and writes into the next.
   A fiber handle in a `Ref` replaced without interrupting the old fiber.
   `forkDaemon` where `forkScoped` was meant. [`fiber-potential-leak`,
   `detached-fiber-in-test`]
6. **Resources and scope.** A resource acquired outside `acquireRelease`, or
   constructed before the acquire effect (leaks on interruption), a
   `Scope` closed while a fiber still uses the resource, a `Layer` built per
   request instead of once. [`resource-missing-scope`]
7. **Retries and schedules.** A retry around a non-idempotent effect, a
   retry with no bound [`schedule-unbounded`], a `timeout` that interrupts
   the wrapper while a side effect already ran, attempt state shared across
   entities that should each own one.
8. **Error paths.** `catchAll`/`catch` that only logs or returns a default
   after a state write, leaving partial state [`swallowed-error`]. `orDie` on
   a recoverable error [`ordie-on-recoverable`]. A widened error channel
   (`unknown`, `Error`) that lets callers stop handling a case
   [`error-type-too-wide`]. A finalizer that fails and skips later cleanup.
9. **Unhandled cases.** A new tagged error or state member that a
   `catchTags`, `Match`, or serializer does not cover. Prefer
   `Match.exhaustive` / `tagsExhaustive` so the compiler finds it.
10. **Shared mutable state.** `let`/`var` written from parallel branches
    [`mutable-in-concurrent`], a module-level cache read and written from
    several fibers, a `SubscriptionRef` subscriber that assumes it sees every
    change.
11. **Stored state.** A persisted shape changed without a Schema migration,
    a write and its side effect split so a crash leaves one without the
    other, a loop of writes with no transaction or checkpoint.
12. **Concurrency bounds.** `Effect.all`/`forEach` unbounded over
    user-sized input [`unbounded-parallelism`], sequential where the code
    assumes parallel (`forEach` defaults to sequential).

## Find absences

The bugs reviews miss are lines that are not there.

- **Exit parity.** For each `Ref.set`, acquire, `fork`, or subscribe, list
  every exit after it: failure of each `yield*`, early `return`, `orDie`,
  timeout, interruption. Mark each as restoring or not.
- **Interruption parity.** Every `yield*` is an interruption point. Check
  what is half-done if the fiber is interrupted there, and whether
  `uninterruptible`/`ensuring` covers it.
- **Sibling parity.** List every writer of the same `Ref` (`--ref-map` does
  this and flags the simple cases). A writer that
  skips a companion call its siblings make (publish to a `PubSub`, invalidate
  a `Cache`, bump a version) is a finding by default.
- **Pair parity.** `fork`/`interrupt`, `acquire`/`release`,
  `offer`/`take`, `Ref.update(+1)`/`(-1)`: every path that runs one side runs
  the other.
- **Case parity.** For a new tagged error or state, check every
  `catchTag(s)`, `Match`, label, and serializer of its siblings.
- **Implementation parity.** Every `Layer` that implements the same service
  tag (Live, Test, a second backend) holds its own copy of the lifecycle;
  check each.

## Evidence for a finding

Without all of these it is a question:

- **State:** the phase or combination, in the product's words, and the Refs
  or fields holding it.
- **Event:** what triggers it (a failure from `getUploadUrl`, a second
  concurrent `pay`, interruption from a timeout).
- **Sequence:** numbered steps from a reachable entry point (an exported
  program, a handler, an `HttpApi` endpoint, a scheduled job), each with
  `path:line`.
- **Acting line:** the line that acts without the check, reset, or companion.
- **Consequence:** what the user, data, or system ends up with.

## The lead ledger

Every lead ends as one of:

- **Finding** with the evidence above.
- **Cleared** with the `path:line` you read that blocks the sequence (the
  `ensuring`, the `withPermits(1)`, the `Ref.modify`).
- **Question** when a step rests on code or behavior you could not confirm
  (a caller in another package, a delivery guarantee). Name that step.
- **Not checked** with the reason.

Never return "nothing found" without the ledger. Not reasons to clear: "the
analyzer didn't flag it", "only one caller today" (exported programs and
services have callers you cannot see), "the timing is unlikely" (fibers,
retries and users produce it), "a test covers it" (only if the test drives the
same sequence), "the callee handles it" (open the callee).

After closing a lead, re-read its site once for a second problem.
