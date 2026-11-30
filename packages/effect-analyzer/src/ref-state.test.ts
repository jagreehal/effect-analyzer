/**
 * Ref state analysis: the stuck-flag and check-then-act rules, the Ref map,
 * review state leads, and interruption regions in railway diagrams.
 */
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { railwayStepsOf } from "./output/railway-steps"
import { buildReview } from "./pr-review"
import { buildRefMap } from "./ref-map"
import { lintSourceCode } from "./source-linter"
import { analyzeEffectSource } from "./static-analyzer"
import { loadTsMorph } from "./ts-morph-loader"

describe("Ref state: cleanup, permits and piped regions", () => {
  it("does not let unrelated cleanup suppress a stuck flag warning", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* Ref.set(busy, true);
        yield* upload.pipe(Effect.ensuring(Effect.log("upload finished")));
        yield* Ref.set(busy, false);
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("recognizes a semaphore protecting a generator through pipe", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref, Semaphore } from "effect";
      declare const count: Ref.Ref<number>;
      declare const mutex: Semaphore.Semaphore;
      declare const fetchNext: (n: number) => Effect.Effect<number>;
      export const update = Effect.gen(function* () {
        const current = yield* Ref.get(count);
        const next = yield* fetchNext(current);
        yield* Ref.set(count, next);
      }).pipe(mutex.withPermits(1));
    `)
    expect(issues.filter((i) => i.rule === "ref-check-then-act")).toEqual([])
  })

  it("maps a data-last Ref.set to the Ref rather than the value", () => {
    const { Project } = loadTsMorph()
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile(
      "/state.ts",
      `
      import { Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      export const read = Ref.get(busy);
      export const reset = busy.pipe(Ref.set(false));
    `
    )
    const map = buildRefMap([sf], "/")
    expect(map.refs.map((r) => r.name)).toEqual(["busy"])
    expect(map.refs[0]?.writes.map((w) => w.owner)).toEqual(["reset"])
  })

  it("marks the subject of piped Effect.uninterruptible", async () => {
    const programs = await Effect.runPromise(analyzeEffectSource(
      `
      import { Effect } from "effect";
      declare const charge: Effect.Effect<void>;
      export const pay = Effect.gen(function* () {
        yield* charge.pipe(Effect.uninterruptible);
      });
    `,
      "payment.ts"
    ))
    const program = programs.find((p) => p.root.programName === "pay")!
    expect(railwayStepsOf(program.root.children).some((s) => s.uninterruptible)).toBe(true)
  })
})

describe("Ref state: multiline leads, cleanup coverage and semaphore capacity", () => {
  it("includes multiline sibling writers in review state leads", async () => {
    const root = mkdtempSync(join(tmpdir(), "effect-second-review-"))
    const git = (...args: Array<string>) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
    try {
      git("init", "-q")
      writeFileSync(
        join(root, "state.ts"),
        `
        import { Effect, Ref } from "effect";
        export const busy = Effect.runSync(Ref.make(false));
        export const reset = Ref.set(
          busy,
          false
        );
      `
      )
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
        import { busy } from "./state";
        export const send = Effect.succeed(0);`
      )
      git("add", ".")
      git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
        import { busy } from "./state";
        export const send = Ref.set(busy, true);`
      )
      const report = await Effect.runPromise(buildReview({ base: "HEAD", cwd: root }))
      expect(report.stateLeads.find((l) => l.ref === "busy")?.writers).toContainEqual({
        file: "state.ts",
        line: 4,
        op: "set"
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("still warns when onInterrupt cleanup cannot restore a flag on failure", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      }).pipe(Effect.onInterrupt(() => Ref.set(busy, false)));
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not treat a read of the flag in cleanup as restoration", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      }).pipe(Effect.ensuring(Ref.get(busy)));
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not suppress a race for a semaphore that permits two callers", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref, Semaphore } from "effect";
      declare const count: Ref.Ref<number>;
      declare const fetchNext: (n: number) => Effect.Effect<number>;
      export const make = Effect.gen(function* () {
        const semaphore = yield* Semaphore.make(2);
        return Effect.gen(function* () {
          const current = yield* Ref.get(count);
          const next = yield* fetchNext(current);
          yield* Ref.set(count, next);
        }).pipe(semaphore.withPermits(1));
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-check-then-act")).toHaveLength(1)
  })

  it("marks all steps when uninterruptible wraps the exported generator", async () => {
    const programs = await Effect.runPromise(analyzeEffectSource(
      `
      import { Effect } from "effect";
      declare const charge: Effect.Effect<void>;
      declare const notify: Effect.Effect<void>;
      export const pay = Effect.gen(function* () {
        yield* charge;
        yield* notify;
      }).pipe(Effect.uninterruptible);
    `,
      "payment.ts"
    ))
    const program = programs.find((p) => p.root.programName === "pay")!
    const steps = railwayStepsOf(program.root.children)
    expect(steps.map((s) => s.label)).toEqual(["charge", "notify"])
    expect(steps.every((s) => s.uninterruptible)).toBe(true)
  })
})

describe("Ref state: interruptible programs, cleanup scope and getUnsafe", () => {
  it("keeps the steps of an interruptible exported generator", async () => {
    const programs = await Effect.runPromise(analyzeEffectSource(
      `
      import { Effect } from "effect";
      declare const charge: Effect.Effect<void>;
      declare const notify: Effect.Effect<void>;
      export const pay = Effect.gen(function* () {
        yield* charge;
        yield* notify;
      }).pipe(Effect.interruptible);
    `,
      "payment.ts"
    ))
    const program = programs.find((p) => p.root.programName === "pay")!
    expect(railwayStepsOf(program.root.children).map((s) => s.label)).toEqual(["charge", "notify"])
  })

  it("does not accept cleanup that finishes before the flag is set", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* Effect.void.pipe(Effect.ensuring(Ref.set(busy, false)));
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not accept onError cleanup for a successful early return", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const skip: boolean;
      export const send = Effect.gen(function* () {
        yield* Ref.set(busy, true);
        if (skip) return;
        yield* Ref.set(busy, false);
      }).pipe(Effect.onError(() => Ref.set(busy, false)));
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("records Ref.getUnsafe as a reader of its argument", () => {
    const { Project } = loadTsMorph()
    const project = new Project({ useInMemoryFileSystem: true })
    const source = project.createSourceFile(
      "/state.ts",
      `
      import { Ref } from "effect";
      declare const count: Ref.Ref<number>;
      export const reset = Ref.set(count, 0);
      export const peek = () => Ref.getUnsafe(count);
    `
    )
    const map = buildRefMap([source], "/")
    expect(map.refs).toHaveLength(1)
    expect(map.refs[0]?.reads).toEqual([
      expect.objectContaining({ owner: "peek", op: "getUnsafe" })
    ])
  })
})

describe("Ref state: nested regions, acquisition and returned reads", () => {
  it("keeps an explicit interruptible region interruptible inside an uninterruptible program", async () => {
    const programs = await Effect.runPromise(analyzeEffectSource(
      `
      import { Effect } from "effect";
      declare const charge: Effect.Effect<void>;
      declare const notify: Effect.Effect<void>;
      export const pay = Effect.gen(function* () {
        yield* charge;
        yield* Effect.interruptible(notify);
      }).pipe(Effect.uninterruptible);
    `,
      "payment.ts"
    ))
    const program = programs.find((p) => p.root.programName === "pay")!
    const steps = railwayStepsOf(program.root.children)
    expect(steps.map((s) => s.label)).toEqual(["charge", "notify"])
    expect(steps.map((s) => s.uninterruptible)).toEqual([true, false])
  })

  it("warns when acquireRelease cannot release a failed acquisition", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.scoped(Effect.acquireRelease(
        Effect.gen(function* () {
          yield* Ref.set(busy, true);
          yield* upload;
          yield* Ref.set(busy, false);
          return "resource";
        }),
        () => Ref.set(busy, false)
      ));
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not connect a returned Ref read to a write on another branch", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const count: Ref.Ref<number>;
      declare const readOnly: boolean;
      declare const pause: Effect.Effect<void>;
      export const update = Effect.gen(function* () {
        if (readOnly) return yield* Ref.get(count);
        yield* pause;
        yield* Ref.set(count, 0);
        return 0;
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-check-then-act")).toEqual([])
  })
})

describe("Ref state: finalizer registration and writer identity", () => {
  it("does not count a finalizer in an unexecuted generator as registered", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        const unused = Effect.gen(function* () {
          yield* Effect.addFinalizer(() => Ref.set(busy, false));
        });
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not assume conditional finalizer registration always executes", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const installCleanup: boolean;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        if (installCleanup) yield* Effect.addFinalizer(() => Ref.set(busy, false));
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("keeps distinct writer functions separate when each binds the same local name", () => {
    const { Project } = loadTsMorph()
    const project = new Project({ useInMemoryFileSystem: true })
    const source = project.createSourceFile(
      "/state.ts",
      `
      import { Effect, Ref, PubSub } from "effect";
      declare const count: Ref.Ref<number>;
      declare const changes: PubSub.PubSub<number>;
      export const inc = Effect.gen(function* () {
        const previous = yield* Ref.getAndSet(count, 1);
        yield* PubSub.publish(changes, previous);
        return previous;
      });
      export const dec = Effect.gen(function* () {
        const previous = yield* Ref.getAndSet(count, -1);
        yield* PubSub.publish(changes, previous);
        return previous;
      });
      export const reset = Effect.gen(function* () {
        const previous = yield* Ref.getAndSet(count, 0);
        return previous;
      });
    `
    )
    const map = buildRefMap([source], "/")
    expect(map.refs[0]?.writes).toHaveLength(3)
    expect(map.parity).toEqual([
      expect.objectContaining({ missing: ["PubSub.publish(changes)"], siblings: 2 })
    ])
  })
})

describe("Ref state: data-last writes and parsed leads", () => {
  it("detects a stuck flag written using data-last Ref.set", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* busy.pipe(Ref.set(true));
        yield* upload;
        yield* busy.pipe(Ref.set(false));
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("detects a check-then-act race with a data-last write", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        const current = yield* Ref.get(busy);
        if (current) return;
        yield* upload;
        yield* busy.pipe(Ref.set(true));
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-check-then-act")).toHaveLength(1)
  })

  it("does not report Ref calls in comments or strings as repository writers", async () => {
    const root = mkdtempSync(join(tmpdir(), "effect-sixth-review-"))
    const git = (...args: Array<string>) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
    try {
      git("init", "-q")
      writeFileSync(
        join(root, "state.ts"),
        `import { Ref } from "effect";
export const busy = Ref.makeUnsafe(false);
// Previously: Ref.set(busy, true)
export const example = "Ref.set(busy, false)";
`
      )
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
import { busy } from "./state";
export const send = Effect.void;
`
      )
      git("add", ".")
      git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
import { busy } from "./state";
export const send = Ref.set(busy, true);
`
      )
      const report = await Effect.runPromise(buildReview({ base: "HEAD", cwd: root }))
      expect(report.stateLeads.find((l) => l.ref === "busy")?.writers).toEqual([
        { file: "send.ts", line: 3, op: "set" }
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("Ref state: renamed imports and piped reads", () => {
  it("retains writers when an earlier candidate imports the Ref under another name", async () => {
    const root = mkdtempSync(join(tmpdir(), "effect-seventh-review-"))
    const git = (...args: Array<string>) => execFileSync("git", args, { cwd: root, encoding: "utf8" })
    try {
      git("init", "-q")
      writeFileSync(
        join(root, "state.ts"),
        `import { Ref } from "effect";
export const busy = Ref.makeUnsafe(false);
`
      )
      writeFileSync(
        join(root, "a.ts"),
        `import { Ref } from "effect";
import { busy as flag } from "./state";
export const reset = Ref.set(flag, false);
`
      )
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
import { busy } from "./state";
export const send = Effect.void;
`
      )
      git("add", ".")
      git("-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "base")
      writeFileSync(
        join(root, "send.ts"),
        `import { Effect, Ref } from "effect";
import { busy } from "./state";
export const send = Ref.set(busy, true);
`
      )
      const report = await Effect.runPromise(buildReview({ base: "HEAD", cwd: root }))
      // Even name-based lookup must retain the exact-name access in the changed file.
      expect(report.stateLeads.find((l) => l.ref === "busy")?.writers).toContainEqual({
        file: "send.ts",
        line: 3,
        op: "set"
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("records uncalled Ref.get passed to a pipe as a read", () => {
    const { Project } = loadTsMorph()
    const project = new Project({ useInMemoryFileSystem: true })
    const sf = project.createSourceFile(
      "/state.ts",
      `
      import { Ref, pipe } from "effect";
      export const busy = Ref.makeUnsafe(false);
      export const reset = Ref.set(busy, false);
      export const read = busy.pipe(Ref.get);
      export const readAgain = pipe(busy, Ref.get);
    `
    )
    const map = buildRefMap([sf], "/")
    expect(map.refs).toHaveLength(1)
    expect(map.refs[0]?.reads.map((r) => r.owner)).toEqual(["read", "readAgain"])
  })
})

describe("Ref state: restored value and conditional registration", () => {
  const flagProgram = (cleanup: string) => `
    import { Effect, Ref } from "effect";
    declare const busy: Ref.Ref<boolean>;
    declare const upload: Effect.Effect<void, Error>;
    export const send = Effect.gen(function* () {
      yield* Ref.set(busy, true);
      yield* upload;
      yield* Ref.set(busy, false);
    }).pipe(Effect.ensuring(${cleanup}));
  `

  it("does not treat writing the stuck value as restoring the flag", () => {
    const { issues } = lintSourceCode(flagProgram("Ref.set(busy, true)"))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not treat a quoted Ref write in a log finalizer as restoration", () => {
    const { issues } = lintSourceCode(flagProgram("Effect.log(\"Ref.set(busy, false)\")"))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not treat a short-circuited finalizer registration as unconditional", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const installCleanup: boolean;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        installCleanup && (yield* Effect.addFinalizer(() => Ref.set(busy, false)));
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      });
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })
})

describe("Ref state: cleanup that runs the reset", () => {
  const program = (cleanup: string) => `
    import { Effect, Ref } from "effect";
    declare const busy: Ref.Ref<boolean>;
    declare const shouldRestore: boolean;
    declare const upload: Effect.Effect<void, Error>;
    export const send = Effect.gen(function* () {
      yield* Ref.set(busy, true);
      yield* upload;
      yield* Ref.set(busy, false);
    }).pipe(Effect.ensuring(${cleanup}));
  `

  it("does not count an Effect merely constructed inside Effect.sync as executed cleanup", () => {
    const { issues } = lintSourceCode(program(`Effect.sync(() => {
      Ref.set(busy, false);
    })`))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })

  it("does not count a conditional cleanup write as restoring every exit", () => {
    const { issues } = lintSourceCode(program(`Effect.gen(function* () {
      if (shouldRestore) yield* Ref.set(busy, false);
    })`))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })
})

describe("Ref state: traced resets and failing cleanup", () => {
  const program = (cleanup: string) => `
    import { Effect, Ref } from "effect";
    declare const busy: Ref.Ref<boolean>;
    declare const cleanupFailed: boolean;
    declare const upload: Effect.Effect<void, Error>;
    export const send = Effect.gen(function* () {
      yield* Ref.set(busy, true);
      yield* upload;
      yield* Ref.set(busy, false);
    }).pipe(Effect.ensuring(${cleanup}));
  `

  it("recognizes a reset wrapped in a tracing span as restoring the flag", () => {
    const { issues } = lintSourceCode(program("Ref.set(busy, false).pipe(Effect.withSpan(\"reset busy\"))"))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toEqual([])
  })

  it("does not treat a reset after a possible defect as guaranteed restoration", () => {
    const { issues } = lintSourceCode(program(`Effect.gen(function* () {
      if (cleanupFailed) yield* Effect.die("cleanup failed");
      yield* Ref.set(busy, false);
    })`))
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })
})

describe("Ref state: resets undone later in cleanup", () => {
  it("does not treat a reset overwritten later in cleanup as restoration", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Ref } from "effect";
      declare const busy: Ref.Ref<boolean>;
      declare const upload: Effect.Effect<void, Error>;
      export const send = Effect.gen(function* () {
        yield* Ref.set(busy, true);
        yield* upload;
        yield* Ref.set(busy, false);
      }).pipe(Effect.ensuring(Effect.gen(function* () {
        yield* Ref.set(busy, false);
        yield* Ref.set(busy, true);
      })));
    `)
    expect(issues.filter((i) => i.rule === "ref-flag-not-restored")).toHaveLength(1)
  })
})

describe("Ref state: data-last companion calls", () => {
  it.each(["data-first", "data-last"])("finds a missing publish with %s companion calls", (form) => {
    const { Project } = loadTsMorph()
    const project = new Project({ useInMemoryFileSystem: true })
    const publish = (value: number) =>
      form === "data-first"
        ? `PubSub.publish(changes, ${String(value)})`
        : `changes.pipe(PubSub.publish(${String(value)}))`
    const source = project.createSourceFile(
      "/state.ts",
      `
      import { Effect, Ref, PubSub } from "effect";
      declare const count: Ref.Ref<number>;
      declare const changes: PubSub.PubSub<number>;
      export const inc = Effect.gen(function* () {
        yield* Ref.update(count, (n) => n + 1);
        yield* ${publish(1)};
      });
      export const dec = Effect.gen(function* () {
        yield* Ref.update(count, (n) => n - 1);
        yield* ${publish(-1)};
      });
      export const reset = Effect.gen(function* () {
        yield* Ref.set(count, 0);
      });
    `
    )
    const map = buildRefMap([source], "/")
    expect(map.parity).toEqual([
      expect.objectContaining({ owner: "reset", missing: ["PubSub.publish(changes)"], siblings: 2 })
    ])
  })
})
