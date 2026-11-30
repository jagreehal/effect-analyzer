# Review a change for Effect state bugs

Use for a diff, branch, commit range, or PR. Report bugs the change introduces
or makes reachable, with replayable evidence.

A line-by-line review misses this, because no line is wrong:

```ts
Effect.gen(function*() {
  yield* Ref.set(uploading, true)
  const url = yield* getUploadUrl(file) // the change made this fail with NoUrl
  yield* put(url, file)
  yield* Ref.set(uploading, false)
})
```

The new failure is a new exit from "uploading" that never resets it.

## Steps

1. **Get the change.** `BASE=$(git merge-base origin/main HEAD)`. Read the PR
   description for intent.
2. **Run the analyzer.**

   ```sh
   npx effect-analyze review --base "$BASE" --head HEAD --format json -o review.json
   npx effect-analyze review --base "$BASE" --head HEAD            # markdown, with railway diagrams
   ```

   Leads come from: each `stateLeads` entry (a Ref the change touches, with
   every writer and reader of that name in the repo; matched by name, so drop
   same-named Refs from other owners after reading them), each program with
   structural changes (added/removed handlers, retries, forks, services), each
   regression, each new lint finding, any widened error channel, and `typeAwareSkipped` files (unseen by
   the language service, so read them yourself). Add leads the analyzer cannot
   see: a new tagged error, a changed Schema for persisted data, a reordered
   `yield*`, a `Ref` the change starts writing. For one file,
   `npx effect-analyze BASE:path path --diff` gives the same structural diff.
3. **Check each lead** against every kind in [effect-bugs.md](effect-bugs.md)
   and run the parity checks for leads that set a Ref, fork, acquire, add a
   case, or add a path. Follow the sequence into unchanged code as far as it
   needs.
4. **Close the ledger** as in [effect-bugs.md](effect-bugs.md#the-lead-ledger).
5. **Verify.** Re-trace each finding from its cited lines with fresh reads;
   drop any whose step fails. Re-read every clear whose deciding line is in
   another module. When the diff is large or touches payments, persistence,
   queues or sync, run a second independent pass and merge ledgers.
6. **Report.**

## Scope

Report what the change introduces, makes reachable, or makes worse.
Pre-existing bugs on touched lines go in a short separate list. Don't sweep
the repo; offer [implicit-machines.md](implicit-machines.md) for that.

## Report

One line first: leads checked, findings kept, findings dropped, and the
analyzer's merge-risk verdict. Then, most consequential first:

```text
[kind] state: <phase or combination>
event: <trigger>
1. <entry point> (path:line)
n. <acting line> (path:line): <what it does without the check>
consequence: <what the user or data ends up with>
introduced by: <diff line or "pre-existing">
fix: <smallest change, e.g. move the reset into Effect.ensuring>
test: <sketch in the repo's runner, marked "sketch, not run">
```

For up to three high-consequence findings, add a Mermaid `stateDiagram-v2` of
the bug path with the bad state marked `classDef breaks fill:#fdd,stroke:#c00`,
labeled "estimated from source". Then questions (unconfirmed step marked
`assumed`), then the ledger table: lead, kinds checked, result, deciding
`path:line`. Then **Other defects**, one line each.

A test sketch for Effect code drives the real program with test layers and
`TestClock`, forks two fibers for a race, or interrupts with
`Fiber.interrupt` at the step in question, and asserts the consequence does
not happen. A sketch that passes against the head means the finding is wrong.
