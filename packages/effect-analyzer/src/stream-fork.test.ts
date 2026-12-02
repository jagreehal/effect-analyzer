import { Effect } from "effect"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { analyze } from "./analysis-entry"
import { renderExplanation } from "./output/explain"
import type { StaticEffectIR, StaticFiberNode } from "./types"

// Real file so the checker resolves `effect`.
const fixture = resolve(__dirname, "__fixtures__/stream-fork.ts")
const program = (name: string): Promise<StaticEffectIR> => Effect.runPromise(analyze(fixture).named(name))

const nodes = (value: unknown): Array<Record<string, unknown>> =>
  value && typeof value === "object"
    ? [value as Record<string, unknown>, ...Object.values(value).flatMap(nodes)]
    : []
const fibers = (ir: StaticEffectIR) =>
  nodes(ir.root).filter((n) => n.type === "fiber") as unknown as Array<StaticFiberNode>
const spanNames = (ir: StaticEffectIR) =>
  nodes(ir.root).flatMap((n) =>
    Array.isArray(n.spanNames) ? n.spanNames : typeof n.spanName === "string" ? [n.spanName] : []
  )
const sinks = (ir: StaticEffectIR) => nodes(ir.root).filter((n) => n.type === "stream").map((n) => n.sink)

describe("streams and forks", { timeout: 30_000 }, () => {
  it("lists the service, not Stream, when piping a stream a service hands out", async () => {
    const explained = renderExplanation(await program("listener"))
    expect(explained).toMatch(/Services required: Bus\b/)
    expect(explained).not.toMatch(/Services required:.*\bStream\b/)
    expect(explained).not.toContain("Stream.pipe — service-call")
  })

  it("keeps a fork that runs a stream in the background", async () => {
    const ir = await program("listener")
    expect(fibers(ir).map((f) => f.operation)).toContain("forkScoped")
    expect(renderExplanation(ir)).toContain("Concurrency: runs work in a background fiber")
  })

  it("keeps the sink and the fork piped after it", async () => {
    const ir = await program("drainInBackground")
    expect(fibers(ir).map((f) => f.operation)).toContain("fork")
    expect(sinks(ir)).toContain("runDrain")
    expect(renderExplanation(ir)).toContain("Concurrency: runs work in a background fiber")
  })

  it("keeps a span piped after a stream's sink", async () => {
    const ir = await program("drainWithSpan")
    expect(spanNames(ir)).toContain("drain")
    expect(sinks(ir)).toContain("runDrain")
  })

  it("classifies a bare error handler piped after a stream's sink", async () => {
    const ir = await program("drainIgnoringErrors")
    expect(nodes(ir.root).some((n) => n.type === "error-handler" && n.handlerType === "ignore")).toBe(true)
    expect(sinks(ir)).toContain("runDrain")
  })

  it("applies a later pipe to the forked stream effect", async () => {
    const ir = await program("chainedForkTrace")
    expect(spanNames(ir)).toContain("forked-drain")
    expect(fibers(ir)).toHaveLength(1)
  })

  it("keeps spans from chained pipes after a stream's sink", async () => {
    expect(spanNames(await program("chainedSpanTrace"))).toEqual(expect.arrayContaining(["outer", "inner"]))
  })

  it("treats a bare fork operator in a pipe as a fork", async () => {
    const ir = await program("forkThenWork")
    expect(fibers(ir)[0]).toMatchObject({ operation: "forkScoped", isScoped: true })
    expect(renderExplanation(ir)).toContain("Concurrency: runs work in a background fiber")
  })

  it("reads Effect v4's forkDetach as a daemon fork", async () => {
    expect(fibers(await program("detached"))[0]).toMatchObject({ operation: "forkDaemon", isDaemon: true })
  })

  it("reads a fork operator returned as a value as no fork", async () => {
    expect(fibers(await program("forkAsValue"))).toEqual([])
  })

  it("reads a fork operator given as pipe's input as no fork", async () => {
    expect(fibers(await program("forkAsPipeInput"))).toEqual([])
  })

  it("sees a fork operator through a type assertion", async () => {
    expect(fibers(await program("assertedForkOnVariable")).map((f) => f.operation)).toEqual(["fork"])
  })
})
