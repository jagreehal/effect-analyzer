import { describe, expect, it } from "vitest"
import { lintSourceCode } from "./source-linter"
import { RULE_DOCS } from "./source-linter-docs"

const lintWithBarrel = (code: string, filePath?: string) =>
  lintSourceCode(code, filePath, { enableRules: ["barrel-import-from-effect"] })

describe("source-linter: untagged-throw", () => {
  it("does NOT flag throw inside Effect.try({ try, catch }) — idiomatic", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       class MyError extends Error {}
       export const p = Effect.try({
         try: () => { throw new Error('boom'); },
         catch: (cause) => new MyError(),
       });`
    )
    expect(issues.filter((i) => i.rule === "untagged-throw")).toEqual([])
  })

  it("does NOT flag throw inside Effect.tryPromise({ try, catch }) — idiomatic", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.tryPromise({
         try: async () => { throw new Error('boom'); },
         catch: (e) => e,
       });`
    )
    expect(issues.filter((i) => i.rule === "untagged-throw")).toEqual([])
  })

  it("flags throw inside Effect.sync (becomes a defect)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.sync(() => { throw new Error('boom'); });`
    )
    expect(issues.filter((i) => i.rule === "untagged-throw").length).toBe(1)
  })

  it("flags throw inside Effect.gen body", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         throw new Error('escape');
       });`
    )
    expect(issues.filter((i) => i.rule === "untagged-throw").length).toBe(1)
  })

  it("does not flag throw outside Effect context", () => {
    const { issues } = lintSourceCode(
      `export function noop() {
         throw new Error('outside effect');
       }`
    )
    expect(issues.filter((i) => i.rule === "untagged-throw").length).toBe(0)
  })
})

describe("source-linter: mutable-in-concurrent", () => {
  it("flags let mutation inside Effect.all", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         let counter = 0;
         yield* Effect.all([
           Effect.sync(() => { counter = counter + 1; }),
           Effect.sync(() => { counter = counter + 1; }),
         ], { concurrency: 'unbounded' });
         return counter;
       });`
    )
    expect(issues.filter((i) => i.rule === "mutable-in-concurrent").length).toBeGreaterThan(0)
  })
})

describe("source-linter: ref-flag-not-restored", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")

  it("flags a flag reset only at the end of the happy path", () => {
    const issues = only(
      `import { Effect, Ref } from 'effect';
       declare const upload: Effect.Effect<void, Error>;
       export const p = (busy: Ref.Ref<boolean>) => Effect.gen(function* () {
         yield* Ref.set(busy, true);
         yield* upload;
         yield* Ref.set(busy, false);
       });`
    )
    expect(issues.length).toBe(1)
    expect(issues[0]?.location?.line).toBe(4)
  })

  it("does NOT flag when Effect.ensuring wraps the program", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const upload: Effect.Effect<void, Error>;
       declare const busy: Ref.Ref<boolean>;
       export const p = Effect.gen(function* () {
         yield* Ref.set(busy, true);
         yield* upload;
         yield* Ref.set(busy, false);
       }).pipe(Effect.ensuring(Ref.set(busy, false)));`
    )).toEqual([])
  })

  it("does NOT flag adjacent sets with no effect between", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const busy: Ref.Ref<boolean>;
       export const p = Effect.gen(function* () {
         yield* Ref.set(busy, true);
         yield* Ref.set(busy, false);
       });`
    )).toEqual([])
  })
})

describe("source-linter: ref-flag-not-restored (exits and Effect.fn)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")

  it("flags an early return between the set and the reset", () => {
    const issues = only(
      `import { Effect, Ref } from 'effect';
       declare const url: string | undefined;
       export const p = (busy: Ref.Ref<boolean>) => Effect.gen(function* () {
         yield* Ref.set(busy, true);
         if (!url) return;
         yield* Ref.set(busy, false);
       });`
    )
    expect(issues.length).toBe(1)
    expect(issues[0]?.message).toContain("early return at line 5")
  })

  it("checks Effect.fn(\"name\")(function* ...) bodies", () => {
    expect(
      only(
        `import { Effect, Ref } from 'effect';
       declare const upload: Effect.Effect<void, Error>;
       declare const busy: Ref.Ref<boolean>;
       export const p = Effect.fn("p")(function* () {
         yield* Ref.set(busy, true);
         yield* upload;
         yield* Ref.set(busy, false);
       });`
      ).length
    ).toBe(1)
  })
})

describe("source-linter: ref-flag-not-restored (finalizer must restore the same Ref)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")
  const program = (wrapper: string) =>
    `import { Effect, Ref } from 'effect';
     declare const upload: Effect.Effect<void, Error>;
     declare const busy: Ref.Ref<boolean>;
     declare const other: Ref.Ref<boolean>;
     export const p = Effect.gen(function* () {
       yield* Ref.set(busy, true);
       yield* upload;
       yield* Ref.set(busy, false);
     }).pipe(${wrapper});`

  it("still flags when the only finalizer is unrelated cleanup", () => {
    expect(only(program("Effect.ensuring(Effect.log('done'))")).length).toBe(1)
    expect(only(program("Effect.ensuring(Ref.set(other, false))")).length).toBe(1)
  })

  it("does NOT flag when the finalizer resets the same Ref", () => {
    expect(only(program("Effect.ensuring(Ref.set(busy, false))"))).toEqual([])
    expect(only(program("Effect.onExit(() => Ref.set(busy, false))"))).toEqual([])
  })

  it("does not count the guarded effect of a data-first finalizer as cleanup", () => {
    expect(
      only(
        `import { Effect, Ref } from 'effect';
       declare const upload: Effect.Effect<void, Error>;
       declare const busy: Ref.Ref<boolean>;
       export const p = Effect.ensuring(
         Effect.gen(function* () {
           yield* Ref.set(busy, true);
           yield* upload;
           yield* Ref.set(busy, false);
         }),
         Effect.log('done'),
       );`
      ).length
    ).toBe(1)
  })
})

describe("source-linter: ref-flag-not-restored (cleanup must guard the exits)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")
  const head = `import { Effect, Ref } from 'effect';
     declare const upload: Effect.Effect<void, Error>;
     declare const prepare: Effect.Effect<void, Error>;
     declare const url: string | undefined;
     declare const busy: Ref.Ref<boolean>;`

  it("ignores cleanup that guards an earlier step, before the flag is set", () => {
    expect(
      only(`${head}
       export const p = Effect.gen(function* () {
         yield* prepare.pipe(Effect.ensuring(Ref.set(busy, false)));
         yield* Ref.set(busy, true);
         yield* upload;
         yield* Ref.set(busy, false);
       });`).length
    ).toBe(1)
  })

  it("accepts cleanup applied to every failing step between the set and the reset", () => {
    expect(only(`${head}
       export const p = Effect.gen(function* () {
         yield* Ref.set(busy, true);
         yield* upload.pipe(Effect.ensuring(Ref.set(busy, false)));
         yield* Ref.set(busy, false);
       });`)).toEqual([])
  })

  it("does not let onError cover a successful early return", () => {
    const program = (finalizer: string) =>
      `${head}
       export const p = Effect.gen(function* () {
         yield* Ref.set(busy, true);
         if (!url) return;
         yield* upload;
         yield* Ref.set(busy, false);
       }).pipe(${finalizer});`
    expect(only(program("Effect.onError(() => Ref.set(busy, false))")).length).toBe(1)
    expect(only(program("Effect.ensuring(Ref.set(busy, false))"))).toEqual([])
  })

  it("lets onError cover failures when there is no early return", () => {
    expect(only(`${head}
       export const p = Effect.gen(function* () {
         yield* Ref.set(busy, true);
         yield* upload;
         yield* Ref.set(busy, false);
       }).pipe(Effect.onError(() => Ref.set(busy, false)));`)).toEqual([])
  })
})

describe("source-linter: ref-flag-not-restored (acquisition is not protected)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")
  const head = `import { Effect, Ref } from 'effect';
     declare const connect: Effect.Effect<void, Error>;
     declare const busy: Ref.Ref<boolean>;`
  const acquire = `Effect.gen(function* () {
           yield* Ref.set(busy, true);
           yield* connect;
           yield* Ref.set(busy, false);
         })`

  it("flags a flag set inside acquireRelease's acquisition", () => {
    expect(
      only(`${head}
       export const p = Effect.acquireRelease(${acquire}, () => Ref.set(busy, false));`).length
    ).toBe(1)
  })

  it("flags a flag set inside acquireUseRelease's acquisition but not inside its use", () => {
    expect(
      only(`${head}
       export const p = Effect.acquireUseRelease(${acquire}, () => Effect.void, () => Ref.set(busy, false));`).length
    ).toBe(1)
    expect(only(`${head}
       export const p = Effect.acquireUseRelease(Effect.void, () => ${acquire}, () => Ref.set(busy, false));`)).toEqual(
      []
    )
  })

  it("accepts a yielded addFinalizer registered before the failing steps, not after", () => {
    const program = (before: string, after: string) =>
      `${head}
       export const p = Effect.gen(function* () {
         ${before}
         yield* Ref.set(busy, true);
         yield* connect;
         ${after}
         yield* Ref.set(busy, false);
       });`
    const finalizer = "yield* Effect.addFinalizer(() => Ref.set(busy, false));"
    expect(only(program(finalizer, ""))).toEqual([])
    expect(only(program("", finalizer)).length).toBe(1)
  })
})

describe("source-linter: ref-flag-not-restored (registration and restored value)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")
  const program = (register: string, finalizer = "") =>
    `import { Effect, Ref } from 'effect';
     declare const busy: Ref.Ref<boolean>;
     declare const installCleanup: boolean;
     declare const upload: Effect.Effect<void, Error>;
     export const p = Effect.gen(function* () {
       ${register}
       yield* Ref.set(busy, true);
       yield* upload;
       yield* Ref.set(busy, false);
     })${finalizer};`
  const add = "Effect.addFinalizer(() => Ref.set(busy, false))"

  it("does not count a registration a ternary or ?? can skip", () => {
    expect(only(program(`installCleanup ? yield* ${add} : undefined;`)).length).toBe(1)
    expect(only(program(`const r = installCleanup ?? (yield* ${add});`)).length).toBe(1)
  })

  it("counts an unconditional registration bound to a name", () => {
    expect(only(program(`const registered = yield* ${add};`))).toEqual([])
  })

  it("accepts a data-last reset to the success-path value, not another value", () => {
    expect(only(program("", ".pipe(Effect.ensuring(busy.pipe(Ref.set(false))))"))).toEqual([])
    expect(only(program("", ".pipe(Effect.ensuring(busy.pipe(Ref.set(true))))")).length).toBe(1)
  })
})

describe("source-linter: ref-flag-not-restored (cleanup must run the reset)", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-flag-not-restored")
  const program = (finalizer: string) =>
    `import { Effect, Ref } from 'effect';
     declare const busy: Ref.Ref<boolean>;
     declare const done: boolean;
     declare const upload: Effect.Effect<void, Error>;
     export const p = Effect.gen(function* () {
       yield* Ref.set(busy, true);
       yield* upload;
       yield* Ref.set(busy, false);
     }).pipe(${finalizer});`

  it("accepts a gen cleanup that yields the reset unconditionally, and callbacks that return it", () => {
    expect(
      only(
        program("Effect.ensuring(Effect.gen(function* () { yield* Effect.log('x'); yield* Ref.set(busy, false); }))")
      )
    ).toEqual([])
    expect(only(program("Effect.onExit(() => { return Ref.set(busy, false) })"))).toEqual([])
    expect(only(program("Effect.onExit(() => (Ref.set(busy, false)))"))).toEqual([])
  })

  it("rejects a gen cleanup that can fail before the reset", () => {
    expect(
      only(program("Effect.ensuring(Effect.gen(function* () { yield* upload; yield* Ref.set(busy, false); }))")).length
    ).toBe(1)
    expect(
      only(
        program(
          "Effect.ensuring(Effect.gen(function* () { if (done) throw new Error('x'); yield* Ref.set(busy, false); }))"
        )
      ).length
    ).toBe(1)
  })

  it("accepts a traced reset, data-last or data-first, also inside a gen cleanup", () => {
    expect(only(program("Effect.ensuring(Effect.withSpan(Ref.set(busy, false), 'reset'))"))).toEqual([])
    expect(
      only(
        program(
          "Effect.ensuring(Effect.gen(function* () { yield* Ref.set(busy, false).pipe(Effect.withSpan('reset')); }))"
        )
      )
    ).toEqual([])
  })

  it("rejects a reset undone later in the cleanup, even conditionally, but not a repeated reset", () => {
    expect(
      only(
        program(
          "Effect.ensuring(Effect.gen(function* () { yield* Ref.set(busy, false); if (done) yield* Ref.update(busy, (b) => !b); }))"
        )
      ).length
    ).toBe(1)
    expect(
      only(
        program(
          "Effect.ensuring(Effect.gen(function* () { yield* Ref.set(busy, false); yield* Effect.log('x'); yield* Ref.set(busy, false); }))"
        )
      )
    ).toEqual([])
  })

  it("rejects a gen cleanup with an early return before the reset", () => {
    expect(
      only(program("Effect.ensuring(Effect.gen(function* () { if (done) return; yield* Ref.set(busy, false); }))"))
        .length
    ).toBe(1)
  })

  it("rejects a callback that builds the reset without returning it", () => {
    expect(only(program("Effect.onExit(() => { Ref.set(busy, false) })")).length).toBe(1)
  })
})

describe("source-linter: data-last Ref calls", () => {
  const rule = (code: string, name: string) => lintSourceCode(code).issues.filter((i) => i.rule === name)
  const head = `import { Effect, Ref, pipe } from 'effect';
     declare const upload: Effect.Effect<void, Error>;
     declare const busy: Ref.Ref<boolean>;`

  it("flags a stuck flag written with busy.pipe(Ref.set(...)), pipe(...) or a curried call", () => {
    for (
      const [on, off] of [
        ["busy.pipe(Ref.set(true))", "busy.pipe(Ref.set(false))"],
        ["pipe(busy, Ref.set(true))", "pipe(busy, Ref.set(false))"],
        ["Ref.set(true)(busy)", "Ref.set(false)(busy)"]
      ]
    ) {
      const issues = rule(
        `${head}
         export const p = Effect.gen(function* () {
           yield* ${on};
           yield* upload;
           yield* ${off};
         });`,
        "ref-flag-not-restored"
      )
      expect(issues.length, on).toBe(1)
      expect(issues[0]?.message).toContain("Ref busy is set to true")
    }
  })

  it("flags check-then-act through a data-last read and write", () => {
    expect(
      rule(
        `${head}
       export const p = Effect.gen(function* () {
         const already = yield* busy.pipe(Ref.get);
         if (already) return;
         yield* upload;
         yield* busy.pipe(Ref.set(true));
       });`,
        "ref-check-then-act"
      ).length
    ).toBe(1)
  })

  it("accepts a data-last reset in Effect.ensuring", () => {
    expect(rule(
      `${head}
       export const p = Effect.gen(function* () {
         yield* busy.pipe(Ref.set(true));
         yield* upload;
         yield* busy.pipe(Ref.set(false));
       }).pipe(Effect.ensuring(busy.pipe(Ref.set(false))));`,
      "ref-flag-not-restored"
    )).toEqual([])
  })
})

describe("source-linter: ref-check-then-act", () => {
  const only = (code: string) => lintSourceCode(code).issues.filter((i) => i.rule === "ref-check-then-act")

  it("flags get, then an effect, then set on the same Ref", () => {
    expect(
      only(
        `import { Effect, Ref } from 'effect';
       declare const charge: Effect.Effect<void>;
       export const p = (paid: Ref.Ref<boolean>) => Effect.gen(function* () {
         const already = yield* Ref.get(paid);
         if (already) return;
         yield* charge;
         yield* Ref.set(paid, true);
       });`
      ).length
    ).toBe(1)
  })

  it("treats withPermits(n) as exclusive only when n covers the semaphore's capacity", () => {
    const program = (capacity: number, permits: string) =>
      `import { Effect, Ref, Semaphore } from 'effect';
       declare const charge: Effect.Effect<void>;
       declare const paid: Ref.Ref<boolean>;
       export const make = Effect.gen(function* () {
         const sem = yield* Semaphore.make(${capacity});
         return Effect.gen(function* () {
           const already = yield* Ref.get(paid);
           if (already) return;
           yield* charge;
           yield* Ref.set(paid, true);
         }).pipe(sem.${permits});
       });`
    expect(only(program(1, "withPermits(1)"))).toEqual([])
    expect(only(program(1, "withPermit"))).toEqual([])
    expect(only(program(2, "withPermits(2)"))).toEqual([])
    expect(only(program(2, "withPermits(1)")).length).toBe(1)
    expect(only(program(3, "withPermit")).length).toBe(1)
  })

  it("does NOT flag a gen piped through withPermits(1), method or function pipe", () => {
    const body = `Effect.gen(function* () {
         const already = yield* Ref.get(paid);
         if (already) return;
         yield* charge;
         yield* Ref.set(paid, true);
       })`
    const head = `import { Effect, Ref, pipe } from 'effect';
       declare const charge: Effect.Effect<void>;
       declare const paid: Ref.Ref<boolean>;
       declare const mutex: { withPermits: (n: number) => <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> };`
    expect(only(`${head} export const p = ${body}.pipe(mutex.withPermits(1));`)).toEqual([])
    expect(only(`${head} export const p = pipe(${body}, mutex.withPermits(1));`)).toEqual([])
  })

  it("does NOT flag a section serialized with withPermits(1), or an atomic Ref.update", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const charge: Effect.Effect<void>;
       declare const mutex: { withPermits: (n: number) => <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> };
       export const p = (paid: Ref.Ref<boolean>) => mutex.withPermits(1)(Effect.gen(function* () {
         const already = yield* Ref.get(paid);
         if (already) return;
         yield* charge;
         yield* Ref.set(paid, true);
       }));
       export const q = (n: Ref.Ref<number>) => Effect.gen(function* () {
         const v = yield* Ref.get(n);
         yield* charge;
         yield* Ref.update(n, (latest) => latest + 1);
       });`
    )).toEqual([])
  })

  it("does NOT count an early return or an Effect.sync step as a gap", () => {
    expect(only(
      `import { Effect, Ref, Deferred } from 'effect';
       declare const done: Deferred.Deferred<void>;
       export const p = (started: Ref.Ref<boolean>) => Effect.gen(function* () {
         const already = yield* Ref.get(started);
         if (already) { return yield* Deferred.await(done); }
         const v = yield* Effect.sync(() => 1);
         yield* Ref.set(started, true);
         return v;
       });`
    )).toEqual([])
  })

  it("does NOT pair a returned read with a later write", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const fetchNext: Effect.Effect<number>;
       declare const readOnly: boolean;
       export const p = (count: Ref.Ref<number>) => Effect.gen(function* () {
         if (readOnly) return yield* Ref.get(count);
         const next = yield* fetchNext;
         yield* Ref.set(count, next);
         return next;
       });`
    )).toEqual([])
  })

  it("does NOT pair a read in a nested gen with a write in the outer gen", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const charge: Effect.Effect<void>;
       export const p = (flag: Ref.Ref<boolean>) => Effect.gen(function* () {
         const isOn = Effect.gen(function* () { return yield* Ref.get(flag); });
         yield* charge;
         yield* Ref.set(flag, true);
         return isOn;
       });`
    )).toEqual([])
  })

  it("does NOT flag Ref.modify or a write with no effect between", () => {
    expect(only(
      `import { Effect, Ref } from 'effect';
       declare const charge: Effect.Effect<void>;
       export const p = (paid: Ref.Ref<boolean>, n: Ref.Ref<number>) => Effect.gen(function* () {
         const v = yield* Ref.get(n);
         yield* Ref.set(n, v + 1);
         const first = yield* Ref.modify(paid, (p) => [!p, true] as const);
         if (first) yield* charge;
       });`
    )).toEqual([])
  })
})

describe("source-linter: runPromise-then-chain", () => {
  it("flags .then on Effect.runPromise", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const main = () => Effect.runPromise(Effect.succeed(1)).then((n) => n + 1);`
    )
    expect(issues.filter((i) => i.rule === "runPromise-then-chain").length).toBe(1)
  })
})

describe("source-linter: runSync-on-async", () => {
  it("flags Effect.runSync directly on Effect.tryPromise", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.runSync(Effect.tryPromise({ try: () => fetch('/x'), catch: (e) => e }));`
    )
    expect(issues.filter((i) => i.rule === "runSync-on-async").length).toBe(1)
  })

  it("flags Effect.runSync on a tainted identifier", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       const asyncEff = Effect.tryPromise({ try: () => fetch('/x'), catch: (e) => e });
       export const x = Effect.runSync(asyncEff);`
    )
    expect(issues.filter((i) => i.rule === "runSync-on-async").length).toBe(1)
  })

  it("does not flag Effect.runSync on a pure effect", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.runSync(Effect.succeed(1));`
    )
    expect(issues.filter((i) => i.rule === "runSync-on-async")).toEqual([])
  })

  it("flags Effect.runSyncExit directly on Effect.tryPromise", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.runSyncExit(Effect.tryPromise({ try: () => fetch('/x'), catch: (e) => e }));`
    )
    expect(issues.filter((i) => i.rule === "runSyncExit-on-async").length).toBe(1)
  })

  it("flags Effect.runSyncExit on a tainted identifier", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       const asyncEff = Effect.tryPromise({ try: () => fetch('/x'), catch: (e) => e });
       export const x = Effect.runSyncExit(asyncEff);`
    )
    expect(issues.filter((i) => i.rule === "runSyncExit-on-async").length).toBe(1)
  })
})

describe("source-linter: live-layer-in-test", () => {
  it("flags references to *Live in .test.ts files", () => {
    const { issues } = lintSourceCode(
      `import { UserRepoLive } from './user-repo';
       export const test = UserRepoLive;`,
      "foo.test.ts"
    )
    expect(issues.filter((i) => i.rule === "live-layer-in-test").length).toBeGreaterThan(0)
  })

  it("does not flag in non-test files", () => {
    const { issues } = lintSourceCode(
      `import { UserRepoLive } from './user-repo';
       export const x = UserRepoLive;`,
      "foo.ts"
    )
    expect(issues.filter((i) => i.rule === "live-layer-in-test")).toEqual([])
  })

  it("does not flag camelCase helpers ending in Live (e.g. runLive)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare const runLive: <A>(eff: Effect.Effect<A>) => Promise<A>;
       export const t = runLive(Effect.succeed(1));`,
      "foo.test.ts"
    )
    expect(issues.filter((i) => i.rule === "live-layer-in-test")).toEqual([])
  })

  it("does not flag AWS TimeToLive API methods", () => {
    const { issues } = lintSourceCode(
      `declare const dynamodb: { describeTimeToLive: () => Promise<unknown>; updateTimeToLive: () => Promise<unknown> };
       export const t = async () => {
         await dynamodb.describeTimeToLive();
         await dynamodb.updateTimeToLive();
       };`,
      "ttl.test.ts"
    )
    expect(issues.filter((i) => i.rule === "live-layer-in-test")).toEqual([])
  })

  it("flags in __tests__ directory files without .test suffix", () => {
    const { issues } = lintSourceCode(
      `import { UserRepoLive } from './user-repo';
       export const x = UserRepoLive;`,
      "src/__tests__/user-repo.ts"
    )
    expect(issues.filter((i) => i.rule === "live-layer-in-test").length).toBeGreaterThan(0)
  })

  it("downgrades live-layer-in-test to info for integration tests", () => {
    const { issues } = lintSourceCode(
      `import { UserRepoLive } from './user-repo';
       export const layer = UserRepoLive;`,
      "integration/user-repo.integration.test.ts"
    )
    const found = issues.find((i) => i.rule === "live-layer-in-test")
    expect(found?.severity).toBe("info")
  })
})

describe("source-linter: deterministic ordering", () => {
  it("sorts issues canonically by location then rule/message", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const b = Math.random();
         const a = Date.now();
         return yield* Effect.succeed([a, b]);
       });`,
      "order.test.ts"
    )
    const raw = issues.filter((i) => i.rule === "nondeterministic-test-api")
    expect(raw.length).toBe(2)
    expect(raw[0]?.location?.line).toBeLessThan(raw[1]?.location?.line ?? Number.MAX_SAFE_INTEGER)
    expect(raw[0]?.message).toMatch(/Math\.random|Date\.now/)
    expect(raw[1]?.message).toMatch(/Math\.random|Date\.now/)
  })
})

describe("source-linter: nondeterministic-test-api", () => {
  it("flags Date.now, new Date() and Math.random in test files", () => {
    const { issues } = lintSourceCode(
      `export const t = () => {
        const now = Date.now();
        const r = Math.random();
        const d = new Date();
        return { now, r, d };
      };`,
      "time.spec.ts"
    )
    const flagged = issues.filter((i) => i.rule === "nondeterministic-test-api")
    expect(flagged.length).toBe(3)
  })

  it("does not flag deterministic Date construction in tests", () => {
    const { issues } = lintSourceCode(
      `export const t = () => new Date('2020-01-01T00:00:00.000Z');`,
      "time.test.ts"
    )
    expect(issues.filter((i) => i.rule === "nondeterministic-test-api")).toEqual([])
  })

  it("does not flag these APIs in non-test files", () => {
    const { issues } = lintSourceCode(
      `export const t = Date.now() + Math.random();`,
      "runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "nondeterministic-test-api")).toEqual([])
  })

  it("flags in test directory files without .test suffix", () => {
    const { issues } = lintSourceCode(
      `export const t = Date.now();`,
      "test/runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "nondeterministic-test-api").length).toBe(1)
  })

  it("flags in tests directory files without .test suffix", () => {
    const { issues } = lintSourceCode(
      `export const t = Date.now();`,
      "tests/runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "nondeterministic-test-api").length).toBe(1)
  })
})

describe("source-linter: detached-fiber-in-test", () => {
  it("flags Effect.runFork in test files", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const t = () => Effect.runFork(Effect.never);`,
      "fork.test.ts"
    )
    expect(issues.filter((i) => i.rule === "detached-fiber-in-test").length).toBe(1)
  })

  it("flags Runtime.runFork in test files", () => {
    const { issues } = lintSourceCode(
      `import { Runtime, Effect } from 'effect';
       declare const rt: Runtime.Runtime<never>;
       export const t = () => Runtime.runFork(rt)(Effect.never);`,
      "fork.spec.ts"
    )
    expect(issues.filter((i) => i.rule === "detached-fiber-in-test").length).toBe(1)
  })

  it("does not flag in non-test files", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const main = () => Effect.runFork(Effect.never);`,
      "main.ts"
    )
    expect(issues.filter((i) => i.rule === "detached-fiber-in-test")).toEqual([])
  })
})

describe("source-linter: unsafe-api-usage", () => {
  it("flags Effect.unsafe* calls", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const s = Effect.unsafeMakeSemaphore(1);`,
      "runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "unsafe-api-usage").length).toBe(1)
  })

  it("flags Runtime.unsafe* calls", () => {
    const { issues } = lintSourceCode(
      `import { Runtime, Effect } from 'effect';
       declare const rt: Runtime.Runtime<never>;
       export const x = Runtime.unsafeRunSync(rt)(Effect.succeed(1));`,
      "runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "unsafe-api-usage").length).toBe(2)
  })

  it("does not flag safe APIs", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.runPromise(Effect.succeed(1));`,
      "runtime.ts"
    )
    expect(issues.filter((i) => i.rule === "unsafe-api-usage")).toEqual([])
  })
})

describe("source-linter: promise-api-in-gen", () => {
  it("flags Promise.all inside Effect.gen", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const xs = Promise.all([Promise.resolve(1), Promise.resolve(2)]);
         return yield* Effect.succeed(xs);
       });`
    )
    const flagged = issues.filter((i) => i.rule === "promise-api-in-gen")
    expect(flagged.some((i) => i.message.includes("Promise.all"))).toBe(true)
  })

  it("flags Promise.race inside Effect.gen", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const x = Promise.race([Promise.resolve(1)]);
         return yield* Effect.succeed(x);
       });`
    )
    expect(
      issues.some(
        (i) => i.rule === "promise-api-in-gen" && i.message.includes("Promise.race")
      )
    ).toBe(true)
  })

  it("does not flag Promise.all outside Effect.gen", () => {
    const { issues } = lintSourceCode(
      `export const main = () => Promise.all([Promise.resolve(1)]);`
    )
    expect(issues.filter((i) => i.rule === "promise-api-in-gen")).toEqual([])
  })

  it("does not flag Promise.all wrapped in Effect.tryPromise", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const xs = yield* Effect.tryPromise({
           try: () => Promise.all([Promise.resolve(1)]),
           catch: (e) => e,
         });
         return xs;
       });`
    )
    expect(issues.filter((i) => i.rule === "promise-api-in-gen")).toEqual([])
  })
})

describe("source-linter: forEach-without-concurrency", () => {
  it("flags Effect.forEach with no options", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.forEach([1, 2, 3], (n) => Effect.succeed(n + 1));`
    )
    expect(issues.filter((i) => i.rule === "forEach-without-concurrency").length).toBe(1)
  })

  it("does not flag Effect.forEach with options object", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.forEach(
         [1, 2, 3],
         (n) => Effect.succeed(n + 1),
         { concurrency: 'unbounded' },
       );`
    )
    expect(issues.filter((i) => i.rule === "forEach-without-concurrency")).toEqual([])
  })

  it("flags Stream.runForEach with no options", () => {
    const { issues } = lintSourceCode(
      `import { Stream, Effect } from 'effect';
       export const p = Stream.runForEach(Stream.make(1, 2, 3), (n) => Effect.succeed(n));`
    )
    expect(issues.filter((i) => i.rule === "forEach-without-concurrency").length).toBe(1)
  })
})

describe("source-linter: identity-catch", () => {
  it("flags Effect.catch(e => Effect.fail(e))", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.catch(Effect.succeed(1), (e) => Effect.fail(e));`
    )
    expect(issues.filter((i) => i.rule === "identity-catch").length).toBe(1)
  })

  it("flags Effect.catchCause(c => Effect.failCause(c))", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.catchCause(Effect.succeed(1), (c) => Effect.failCause(c));`
    )
    expect(issues.filter((i) => i.rule === "identity-catch").length).toBe(1)
  })

  it("flags Effect.catchTag(\"Foo\", e => Effect.fail(e))", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.catchTag(Effect.succeed(1), 'Foo', (e) => Effect.fail(e));`
    )
    expect(issues.filter((i) => i.rule === "identity-catch").length).toBe(1)
  })

  it("does not flag a real recovery handler", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.catch(Effect.succeed(1), () => Effect.succeed(0));`
    )
    expect(issues.filter((i) => i.rule === "identity-catch")).toEqual([])
  })

  it("does not flag when handler re-fails a different value", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.catch(Effect.succeed(1), (e) => Effect.fail(\`wrap:\${String(e)}\`));`
    )
    expect(issues.filter((i) => i.rule === "identity-catch")).toEqual([])
  })
})

describe("source-linter: empty-effect-all", () => {
  it("flags Effect.all([])", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.all([]);`
    )
    expect(issues.filter((i) => i.rule === "empty-effect-all").length).toBe(1)
  })

  it("flags Effect.all({})", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.all({});`
    )
    expect(issues.filter((i) => i.rule === "empty-effect-all").length).toBe(1)
  })

  it("does not flag a non-empty array", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.all([Effect.succeed(1)]);`
    )
    expect(issues.filter((i) => i.rule === "empty-effect-all")).toEqual([])
  })
})

describe("source-linter: layer-duplicate-merge", () => {
  it("flags Layer.merge(A, A)", () => {
    const { issues } = lintSourceCode(
      `import { Layer } from 'effect';
       declare const A: Layer.Layer<never>;
       export const L = Layer.merge(A, A);`
    )
    expect(issues.filter((i) => i.rule === "layer-duplicate-merge").length).toBe(1)
  })

  it("flags Layer.mergeAll(A, B, A)", () => {
    const { issues } = lintSourceCode(
      `import { Layer } from 'effect';
       declare const A: Layer.Layer<never>;
       declare const B: Layer.Layer<never>;
       export const L = Layer.mergeAll(A, B, A);`
    )
    expect(issues.filter((i) => i.rule === "layer-duplicate-merge").length).toBe(1)
  })

  it("does not flag distinct layers", () => {
    const { issues } = lintSourceCode(
      `import { Layer } from 'effect';
       declare const A: Layer.Layer<never>;
       declare const B: Layer.Layer<never>;
       export const L = Layer.merge(A, B);`
    )
    expect(issues.filter((i) => i.rule === "layer-duplicate-merge")).toEqual([])
  })

  it("does not flag inline expressions even if identical", () => {
    // Inline Layer.succeed calls produce non-identifier text — we intentionally
    // skip those to avoid false positives.
    const { issues } = lintSourceCode(
      `import { Layer, Context } from 'effect';
       class S extends Context.Tag('S')<S, { readonly x: number }>() {}
       export const L = Layer.merge(Layer.succeed(S, { x: 1 }), Layer.succeed(S, { x: 1 }));`
    )
    expect(issues.filter((i) => i.rule === "layer-duplicate-merge")).toEqual([])
  })
})

describe("source-linter: schedule-unbounded", () => {
  it("flags bare Schedule.forever passed to retry", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule } from 'effect';
       export const p = Effect.retry(Effect.succeed(1), Schedule.forever);`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded").length).toBe(1)
  })

  it("flags bare Schedule.spaced(...) passed to retry", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule, Duration } from 'effect';
       export const p = Effect.retry(Effect.succeed(1), Schedule.spaced(Duration.seconds(1)));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded").length).toBe(1)
  })

  it("does not flag Schedule.forever composed with upTo via pipe", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule, Duration, pipe } from 'effect';
       export const s = pipe(Schedule.forever, Schedule.upTo(Duration.seconds(30)));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded")).toEqual([])
  })

  it("does not flag Schedule.spaced composed with recurs", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule, Duration, pipe } from 'effect';
       export const s = pipe(Schedule.spaced(Duration.seconds(1)), Schedule.intersect(Schedule.recurs(3)));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded")).toEqual([])
  })

  it("does not flag a repeat that runs in its own fiber", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule } from 'effect';
       declare const sweep: () => Promise<void>;
       export const piped = Effect.promise(sweep).pipe(Effect.repeat(Schedule.spaced(1000)), Effect.forkScoped);
       export const nested = Effect.forkDaemon(Effect.repeat(Effect.promise(sweep), Schedule.spaced(1000)));
       export const wrapped = Effect.forkScoped(Effect.promise(sweep).pipe(Effect.repeat(Schedule.spaced(1000))));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded")).toEqual([])
  })

  it("flags a repeat that the program waits on", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule } from 'effect';
       declare const sweep: () => Promise<void>;
       export const p = Effect.promise(sweep).pipe(Effect.repeat(Schedule.spaced(1000)));
       export const forkedFirst = Effect.promise(sweep).pipe(Effect.forkScoped, Effect.repeat(Schedule.spaced(1000)));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded").length).toBe(2)
  })
})

describe("source-linter: config-secret-without-redacted", () => {
  it("flags Config.String(\"DATABASE_PASSWORD\")", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.String('DATABASE_PASSWORD');`
    )
    const flagged = issues.filter((i) => i.rule === "config-secret-without-redacted")
    expect(flagged.length).toBe(1)
    expect(flagged[0]?.suggestion).toMatch(/Config\.Redacted/)
  })

  it("flags Config.String(\"API_TOKEN\")", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.String('API_TOKEN');`
    )
    expect(issues.filter((i) => i.rule === "config-secret-without-redacted").length).toBe(1)
  })

  it("flags Config.NonEmptyString(\"CLIENT_SECRET\")", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.NonEmptyString('CLIENT_SECRET');`
    )
    expect(issues.filter((i) => i.rule === "config-secret-without-redacted").length).toBe(1)
  })

  it("does not flag Config.Redacted(\"PASSWORD\")", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.Redacted('PASSWORD');`
    )
    expect(issues.filter((i) => i.rule === "config-secret-without-redacted")).toEqual([])
  })

  it("does not flag Config.String for non-secret names", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.String('PORT');`
    )
    expect(issues.filter((i) => i.rule === "config-secret-without-redacted")).toEqual([])
  })
})

describe("source-linter: return-effect-from-sync", () => {
  it("flags Effect.sync(() => Effect.succeed(...))", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.sync(() => Effect.succeed(1));`
    )
    const flagged = issues.filter((i) => i.rule === "return-effect-from-sync")
    expect(flagged.length).toBe(1)
    expect(flagged[0]?.message).toMatch(/Effect\.succeed/)
  })

  it("flags Effect.sync(() => { return Effect.fail(...); })", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.sync(() => { return Effect.fail('boom'); });`
    )
    expect(issues.filter((i) => i.rule === "return-effect-from-sync").length).toBe(1)
  })

  it("flags Effect.try({ try: () => Effect.flatMap(...) })", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.try({
         try: () => Effect.flatMap(Effect.succeed(1), () => Effect.succeed(2)),
         catch: (e) => e,
       });`
    )
    expect(issues.filter((i) => i.rule === "return-effect-from-sync").length).toBe(1)
  })

  it("does not flag Effect.sync(() => plainValue)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.sync(() => 42);`
    )
    expect(issues.filter((i) => i.rule === "return-effect-from-sync")).toEqual([])
  })

  it("does not flag Effect.sync returning a non-Effect call", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare function compute(): number;
       export const p = Effect.sync(() => compute());`
    )
    expect(issues.filter((i) => i.rule === "return-effect-from-sync")).toEqual([])
  })
})

describe("source-linter: yield-promise", () => {
  it("flags yield* new Promise(...)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const x = yield* new Promise((r) => r(1));
         return x;
       });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise").length).toBe(1)
  })

  it("flags yield* Promise.resolve(...)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const x = yield* Promise.resolve(1);
         return x;
       });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise").length).toBe(1)
  })

  it("flags yield* fetch(...)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const r = yield* fetch('/x');
         return r;
       });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise").length).toBe(1)
  })

  it("does not flag yield* fetch where fetch is a local destructure", () => {
    // Real alchemy-effect pattern: a container helper returns { fetch }
    // where the local `fetch` is an Effect-returning HTTP client method.
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare const container: { getTcpPort: (n: number) => Effect.Effect<{ fetch: (url: string) => Effect.Effect<Response> }> };
       export const p = Effect.gen(function* () {
         const { fetch } = yield* container.getTcpPort(3000);
         const r = yield* fetch('/x');
         return r;
       });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise")).toEqual([])
  })

  it("does not flag yield* fetch where fetch is a local parameter", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const paginate = <T>(fetch: (t?: string) => Effect.Effect<T>) =>
         Effect.gen(function* () {
           const page = yield* fetch(undefined);
           return page;
         });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise")).toEqual([])
  })

  it("does not flag yield* Effect.tryPromise(...)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         const x = yield* Effect.tryPromise({ try: () => fetch('/x'), catch: (e) => e });
         return x;
       });`
    )
    expect(issues.filter((i) => i.rule === "yield-promise")).toEqual([])
  })
})

describe("source-linter: barrel-import-from-effect", () => {
  it("is off by default: import { Effect } from \"effect\" is idiomatic in Effect v4", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })

  it("flags import { Effect } from \"effect\"", () => {
    const { issues } = lintWithBarrel(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`
    )
    const flagged = issues.filter((i) => i.rule === "barrel-import-from-effect")
    expect(flagged.length).toBe(1)
    expect(flagged[0]?.suggestion).toMatch(/import \* as Effect from "effect\/Effect"/)
  })

  it("flags each named specifier separately", () => {
    const { issues } = lintWithBarrel(
      `import { Effect, Layer, Context } from 'effect';
       export const x = Effect.succeed(1);`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect").length).toBe(3)
  })

  it("flags @effect/platform barrel imports", () => {
    const { issues } = lintWithBarrel(
      `import { HttpClient } from '@effect/platform';
       declare const x: typeof HttpClient;`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect").length).toBe(1)
  })

  it("respects aliased imports in the suggestion", () => {
    const { issues } = lintWithBarrel(
      `import { Effect as E } from 'effect';
       export const x = E.succeed(1);`
    )
    const flagged = issues.find((i) => i.rule === "barrel-import-from-effect")
    expect(flagged?.suggestion).toMatch(/import \* as E from "effect\/Effect"/)
  })

  it("does not flag namespace imports", () => {
    const { issues } = lintWithBarrel(
      `import * as Effect from 'effect/Effect';
       export const x = Effect.succeed(1);`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })

  it("does not flag type-only imports", () => {
    const { issues } = lintWithBarrel(
      `import type { Effect } from 'effect';
       declare const x: Effect.Effect<number>;`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })

  it("does not flag type-only named specifiers", () => {
    const { issues } = lintWithBarrel(
      `import { type Effect, Layer } from 'effect';
       declare const x: Effect.Effect<number>;
       export const y = Layer.empty;`
    )
    const flagged = issues.filter((i) => i.rule === "barrel-import-from-effect")
    expect(flagged.length).toBe(1)
    expect(flagged[0]?.message).toMatch(/Layer/)
  })

  it("does not flag non-Effect packages", () => {
    const { issues } = lintWithBarrel(
      `import { describe } from 'vitest';
       describe('x', () => {});`
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })
})

describe("source-linter: array-push-spread", () => {
  it("flags arr.push(...xs)", () => {
    const { issues } = lintSourceCode(
      `export function append(arr: number[], xs: number[]) {
         arr.push(...xs);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread").length).toBe(1)
  })

  it("flags arr.push(a, ...xs) (mixed args)", () => {
    const { issues } = lintSourceCode(
      `export function append(arr: number[], xs: number[]) {
         arr.push(1, ...xs);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread").length).toBe(1)
  })

  it("does not flag arr.push(x) without spread", () => {
    const { issues } = lintSourceCode(
      `export function append(arr: number[], x: number) {
         arr.push(x);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread")).toEqual([])
  })

  it("does not flag other methods with spread", () => {
    const { issues } = lintSourceCode(
      `export function combine(xs: number[], ys: number[]) {
         return xs.concat(...ys);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread")).toEqual([])
  })
})

describe("source-linter: tryPromise-without-catch", () => {
  it("does not flag a short form whose pipe drops the error", () => {
    const { issues } = lintSourceCode(
      `import { Effect, pipe } from 'effect';
       declare const load: () => Promise<string>;
       export const a = Effect.tryPromise(load).pipe(Effect.map((s) => s.length), Effect.orElseSucceed(() => 0));
       export const b = Effect.tryPromise(load).pipe(Effect.ignore);
       export const c = pipe(Effect.tryPromise(load), Effect.option);`
    )
    expect(issues.filter((i) => i.rule === "tryPromise-without-catch")).toEqual([])
  })

  it("flags a short form whose pipe keeps the error", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare const load: () => Promise<string>;
       export const p = Effect.tryPromise(load).pipe(Effect.mapError((e) => new Error(String(e))));
       export const rethrown = Effect.tryPromise(load).pipe(Effect.catch((error) => Effect.fail(error)));`
    )
    expect(issues.filter((i) => i.rule === "tryPromise-without-catch").length).toBe(2)
  })

  it("flags Effect.tryPromise(fn) short form", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare const load: () => Promise<string>;
       export const p = Effect.tryPromise(load);`
    )
    const flagged = issues.filter((i) => i.rule === "tryPromise-without-catch")
    expect(flagged.length).toBe(1)
    expect(flagged[0]?.message).toMatch(/UnknownException/)
  })

  it("flags Effect.tryPromise(() => fn()) short form", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.tryPromise(() => fetch('/x'));`
    )
    expect(issues.filter((i) => i.rule === "tryPromise-without-catch").length).toBe(1)
  })

  it("flags Effect.try(fn) short form", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       declare const compute: () => number;
       export const p = Effect.try(compute);`
    )
    expect(issues.filter((i) => i.rule === "tryPromise-without-catch").length).toBe(1)
  })

  it("does not flag Effect.tryPromise({ try, catch })", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.tryPromise({
         try: () => fetch('/x'),
         catch: (e) => e,
       });`
    )
    expect(issues.filter((i) => i.rule === "tryPromise-without-catch")).toEqual([])
  })
})

describe("source-linter: schedule-unbounded (Stream context suppression)", () => {
  it("does not flag Schedule.spaced inside Stream.repeat", () => {
    const { issues } = lintSourceCode(
      `import { Schedule, Stream, Duration } from 'effect';
       export const heartbeat = Stream.repeat(
         Stream.succeed(1),
         Schedule.spaced(Duration.seconds(30)),
       );`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded")).toEqual([])
  })

  it("does not flag Schedule.forever inside Stream.fromSchedule", () => {
    const { issues } = lintSourceCode(
      `import { Schedule, Stream } from 'effect';
       export const s = Stream.fromSchedule(Schedule.forever);`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded")).toEqual([])
  })

  it("still flags Schedule.spaced in Effect.retry context", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule, Duration } from 'effect';
       export const p = Effect.retry(Effect.succeed(1), Schedule.spaced(Duration.seconds(1)));`
    )
    expect(issues.filter((i) => i.rule === "schedule-unbounded").length).toBe(1)
  })
})

describe("source-linter: sleep-without-testclock", () => {
  it("flags Effect.sleep in test files when TestClock is not used", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Duration } from 'effect';
       export const t = Effect.sleep(Duration.seconds(1));`,
      "sleep.test.ts"
    )
    expect(issues.filter((i) => i.rule === "sleep-without-testclock").length).toBe(1)
  })

  it("does not flag when TestClock is present", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Duration, TestClock } from 'effect';
       export const t = Effect.gen(function* () {
         yield* TestClock.adjust(Duration.seconds(1));
         return yield* Effect.sleep(Duration.seconds(1));
       });`,
      "sleep.spec.ts"
    )
    expect(issues.filter((i) => i.rule === "sleep-without-testclock")).toEqual([])
  })
})

describe("source-linter: docs + example enrichment", () => {
  it("attaches docsUrl + example to untagged-throw", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.sync(() => { throw new Error('boom'); });`
    )
    const flagged = issues.find((i) => i.rule === "untagged-throw")
    expect(flagged?.docsUrl).toBe("https://effect.website/docs/error-management/expected-errors/")
    expect(flagged?.example?.bad).toMatch(/throw new Error/)
    expect(flagged?.example?.good).toMatch(/Data\.TaggedError/)
  })

  it("attaches docsUrl + example to config-secret-without-redacted", () => {
    const { issues } = lintSourceCode(
      `import { Config } from 'effect';
       export const c = Config.String('API_TOKEN');`
    )
    const flagged = issues.find((i) => i.rule === "config-secret-without-redacted")
    expect(flagged?.docsUrl).toBe("https://effect.website/docs/configuration/")
    expect(flagged?.example?.good).toMatch(/Config\.Redacted/)
  })

  it("attaches docsUrl + example to schedule-unbounded", () => {
    const { issues } = lintSourceCode(
      `import { Effect, Schedule, Duration } from 'effect';
       export const p = Effect.retry(Effect.succeed(1), Schedule.spaced(Duration.seconds(1)));`
    )
    const flagged = issues.find((i) => i.rule === "schedule-unbounded")
    expect(flagged?.docsUrl).toMatch(/scheduling/)
    expect(flagged?.example?.good).toMatch(/Schedule\.recurs|Schedule\.intersect/)
  })

  it("attaches docsUrl + example to barrel-import-from-effect", () => {
    const { issues } = lintWithBarrel(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`
    )
    const flagged = issues.find((i) => i.rule === "barrel-import-from-effect")
    expect(flagged?.docsUrl).toMatch(/importing-effect/)
    expect(flagged?.example?.good).toMatch(/import \* as Effect/)
  })

  it("every emitted rule id has a docs entry", () => {
    const seenRules = new Set<string>()
    const fixtures = [
      `import { Effect } from 'effect';
       export const a = Effect.fail(new Error('x'));`,
      `import { Effect, Config } from 'effect';
       export const b = Config.String('SECRET');
       export const c = Effect.try(() => 1);
       export const d = pipe(1);`,
      `import { Layer } from 'effect';
       declare const A: Layer.Layer<never>;
       export const L = Layer.merge(A, A);`
    ]
    for (const code of fixtures) {
      for (const i of lintSourceCode(code).issues) seenRules.add(i.rule)
    }
    for (const rule of seenRules) {
      expect(RULE_DOCS, `missing docs for ${rule}`).toHaveProperty(rule)
    }
  })
})

describe("source-linter: noise-reduction scoping", () => {
  it("does not flag barrel-import-from-effect in test files", () => {
    const { issues } = lintWithBarrel(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`,
      "/repo/packages/foo/test/Bar.test.ts"
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })

  it("does not flag barrel-import-from-effect inside __tests__ dirs", () => {
    const { issues } = lintWithBarrel(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`,
      "/repo/src/__tests__/User.ts"
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect")).toEqual([])
  })

  it("still flags barrel-import-from-effect in src files", () => {
    const { issues } = lintWithBarrel(
      `import { Effect } from 'effect';
       export const x = Effect.succeed(1);`,
      "/repo/packages/foo/src/Bar.ts"
    )
    expect(issues.filter((i) => i.rule === "barrel-import-from-effect").length).toBe(1)
  })

  it("emits zero issues for .tst.ts dtslint files", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const x = Effect.all({});
       export const y = Effect.fail(new Error('boom'));`,
      "/repo/effect/dtslint/Effect.tst.ts"
    )
    expect(issues).toEqual([])
  })
})

describe("source-linter: disable pragmas", () => {
  it("honours // eslint-disable-next-line array-push-spread", () => {
    const { issues } = lintSourceCode(
      `export function append(arr: number[], xs: number[]) {
         // eslint-disable-next-line array-push-spread
         arr.push(...xs);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread")).toEqual([])
  })

  it("honours // eslint-disable-next-line no-restricted-syntax as alias for array-push-spread", () => {
    // The Effect team uses ESLint's `no-restricted-syntax` rule name to
    // suppress the same V8 footgun; we accept it as an alias.
    const { issues } = lintSourceCode(
      `export function append(arr: number[], xs: number[]) {
         // eslint-disable-next-line no-restricted-syntax
         arr.push(...xs);
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread")).toEqual([])
  })

  it("honours // effect-analyzer-disable-next-line for any rule", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         // effect-analyzer-disable-next-line promise-api-in-gen
         const r = Promise.all([]);
         return yield* Effect.succeed(1);
       });`
    )
    expect(issues.filter((i) => i.rule === "promise-api-in-gen")).toEqual([])
  })

  it("honours // effect-analyzer-disable-next-line with no rule (disables all)", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         // effect-analyzer-disable-next-line
         const r = Promise.all([]);
         return yield* Effect.succeed(1);
       });`
    )
    expect(issues.filter((i) => i.rule === "promise-api-in-gen")).toEqual([])
  })

  it("honours trailing // eslint-disable-line", () => {
    const { issues } = lintSourceCode(
      `export function append(arr: number[], xs: number[]) {
         arr.push(...xs); // eslint-disable-line array-push-spread
       }`
    )
    expect(issues.filter((i) => i.rule === "array-push-spread")).toEqual([])
  })

  it("does not suppress other rules when a different rule is disabled", () => {
    const { issues } = lintSourceCode(
      `import { Effect } from 'effect';
       export const p = Effect.gen(function* () {
         // eslint-disable-next-line array-push-spread
         const r = Promise.all([]);
         return yield* Effect.succeed(1);
       });`
    )
    expect(issues.filter((i) => i.rule === "promise-api-in-gen").length).toBe(1)
  })
})
