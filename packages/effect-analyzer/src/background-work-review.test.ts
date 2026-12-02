import { describe, expect, it } from "vitest"
import { lintSourceCode } from "./source-linter"

describe("background work review regressions", () => {
  it("recognizes a piped fork with options", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Schedule } from "effect"
      const program = Effect.succeed(1).pipe(
        Effect.repeat(Schedule.spaced(1000)),
        Effect.forkScoped({ startImmediately: true })
      )
    `)
    expect(issues.filter((issue) => issue.rule === "schedule-unbounded")).toHaveLength(0)
  })

  it("recognizes an outer fork around a piped repeat", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Schedule } from "effect"
      const program = Effect.forkScoped(
        Effect.succeed(1).pipe(Effect.repeat(Schedule.spaced(1000)))
      )
    `)
    expect(issues.filter((issue) => issue.rule === "schedule-unbounded")).toHaveLength(0)
  })

  it("keeps the short-form warning when catch rethrows the unknown error", () => {
    const { issues } = lintSourceCode(`
      import { Effect } from "effect"
      const program = Effect.tryPromise(() => Promise.reject("failure")).pipe(
        Effect.catch((error) => Effect.fail(error))
      )
    `)
    expect(issues.filter((issue) => issue.rule === "tryPromise-without-catch")).toHaveLength(1)
  })

  it("flags a foreground repeat when only its individual iterations are forked", () => {
    const { issues } = lintSourceCode(`
      import { Effect, Schedule } from "effect"
      const program = Effect.succeed(1).pipe(
        Effect.forkScoped,
        Effect.repeat(Schedule.spaced(1000))
      )
    `)
    expect(issues.filter((issue) => issue.rule === "schedule-unbounded")).toHaveLength(1)
  })
})
