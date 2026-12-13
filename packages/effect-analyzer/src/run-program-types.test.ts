/**
 * A run* entrypoint returns a Promise or Exit, so a program's types come from
 * the effect it runs: a local constant, an inline pipe, or the input of a
 * pipe's run terminator.
 */
import { Effect } from "effect"
import { resolve } from "path"
import { describe, expect, it } from "vitest"
import { analyze } from "./analyze"

const analyzeFixture = (name: string) => Effect.runPromise(analyze(resolve(__dirname, "__fixtures__", name)).all)

describe("run* program types", () => {
  it("reads each run* entrypoint's error type from the effect it runs", { timeout: 30_000 }, async () => {
    const irs = await analyzeFixture("run-entrypoints.ts")
    const errorTypes = irs.filter((ir) => ir.root.source === "run").map((ir) => ir.root.errorTypes)

    expect(errorTypes).toEqual([["ImageRejected"], ["PaymentsDown"], [], ["G"]])
  })

  it("reads the handled error channel before a pipe's run terminator", { timeout: 30_000 }, async () => {
    const irs = await analyzeFixture("run-pipe-terminator.ts")
    const runs = irs.filter((ir) => ir.root.source === "run")

    expect(runs).toHaveLength(1)
    expect(runs[0]!.root.errorTypes).toEqual([])
    expect(runs[0]!.root.typeSignature?.errorType).toBe("never")
  })

  it("reads handled errors before a configured run terminator", { timeout: 30_000 }, async () => {
    const irs = await analyzeFixture("run-configured-terminator.ts")
    const runs = irs.filter((ir) => ir.root.source === "run")

    expect(runs.length).toBeGreaterThan(0)
    for (const run of runs) expect(run.root.errorTypes).toEqual([])
  })

  it("keeps the handled program type when its body contains a nested run call", { timeout: 30_000 }, async () => {
    const irs = await analyzeFixture("run-nested-run-call.ts")
    const program = irs.find((ir) => ir.root.programName === "recovered")

    expect(program).toBeDefined()
    expect(program!.root.errorTypes).toEqual([])
    expect(program!.root.typeSignature?.errorType).toBe("never")
    expect(irs.filter((ir) => ir.root.source === "run")).toHaveLength(1)
  })

  it("reads required services from R, including before a run terminator", { timeout: 30_000 }, async () => {
    const irs = await analyzeFixture("run-with-services.ts")
    const services = (name: string | undefined) =>
      irs.find((ir) => ir.root.programName === name)?.root.requiredServices.map((service) => service.serviceType)
    const unnamedGenerator = irs.find((ir) => ir.root.source === "generator" && ir.root.programName !== "query")

    expect(services("query")).toEqual(["Db"])
    expect(services(unnamedGenerator?.root.programName)).toEqual(["Db"])
    expect(services("withLogging") ?? []).toEqual([])
  })
})
