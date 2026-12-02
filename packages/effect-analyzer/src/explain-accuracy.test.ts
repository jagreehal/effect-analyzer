import { Effect } from "effect"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { analyze } from "./analysis-entry"
import { explainNode, renderExplanation } from "./output/explain"
import type { StaticFlowNode } from "./types"

// Real file so the checker resolves `effect`.
const fixture = resolve(__dirname, "__fixtures__/explain-accuracy.ts")
const explain = async (name: string): Promise<string> =>
  renderExplanation(await Effect.runPromise(analyze(fixture).named(name)))

describe("explain accuracy", { timeout: 30_000 }, () => {
  it("keeps the expression a yield is part of", async () => {
    expect(await explain("staleCheck")).toContain("stale = (yield* store.get(key)) !== epoch")
  })

  it("shows a ?? binding as one step, with its branches beneath it", async () => {
    const explained = await explain("cachedOrLoad")
    expect(explained).toMatch(
      /\d\. result = hit \?\? \(yield\* store\.read\(key\)\)\.value\n\s+Unless hit != null:\n\s+Calls store\.read/
    )
    expect(explained).not.toMatch(/\d\. Else:/)
  })

  it("names a returned object's methods instead of running their bodies", async () => {
    const explained = await explain("service")
    expect(explained).toContain(
      "Returns { snapshotOfTheClientWithAVeryLongName, peekAtWhateverTheCacheHoldsForThisClient,"
    )
    expect(explained).not.toContain("Calls lookup")
    expect(explained).not.toContain("store.read")
  })

  it("keeps template literal contents in a multi-line binding", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect } from "effect"
      export const program = Effect.gen(function* () {
        const label = \`a  \${(yield* Effect.succeed(1))} \${\`b  c\`}\` +
          "  d"
        return label
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toContain("label = `a  ${(yield* Effect.succeed(1))} ${`b  c`}` + \"  d\"")
  })

  it("names a returned object's methods even when they make no calls", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect } from "effect"
      export const program = Effect.gen(function* () {
        yield* Effect.log("start")
        return { read: () => 42 }
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toContain("Returns { read }")
  })

  it("names shorthand method members", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect } from "effect"
      export const program = Effect.gen(function* () {
        yield* Effect.log("start")
        const read = () => 42
        const size = 1
        return { read, size }
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toContain("Returns { read, size }")
  })

  it("drops comments from a binding", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect } from "effect"
      export const program = Effect.gen(function* () {
        const total = (yield* Effect.succeed(1)) // add
          + /* one */ 1
        return total
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toContain("total = (yield* Effect.succeed(1)) + 1")
  })

  it("keeps regex literal contents in a binding", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect } from "effect"
      export const program = Effect.gen(function* () {
        const hit = /a  b/.test(yield* Effect.succeed("a  b"))
        return hit
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toContain("hit = /a  b/.test(yield* Effect.succeed(\"a  b\"))")
  })

  it("renders each nested binding once", () => {
    let leafRenders = 0
    const leaf = {
      id: "leaf",
      type: "generator",
      get yields() {
        leafRenders++
        return [{ variableName: "x", bindingExpression: "leaf", effect: { id: "e", type: "generator", yields: [] } }]
      }
    }
    let node: unknown = leaf
    for (let i = 1; i <= 10; i++) {
      node = {
        id: `g${i}`,
        type: "generator",
        yields: [{ variableName: `v${i}`, bindingExpression: `f(v${i - 1})`, effect: node }]
      }
    }
    explainNode(node as StaticFlowNode, 0)
    expect(leafRenders).toBe(1)
  })

  it("shows a forked repeat as background work with its schedule", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect, Schedule } from "effect"
      export const program = Effect.gen(function* () {
        yield* Effect.promise(() => Promise.resolve()).pipe(Effect.repeat(Schedule.spaced(1000)), Effect.forkScoped)
        return 1
      })
    `).named("program")
    )
    const explained = renderExplanation(ir)
    expect(explained).toContain("Calls repeat(Schedule.spaced(1000))")
    expect(explained).toContain("Runs the above in a background fiber (forkScoped)")
    expect(explained).toContain("Concurrency: runs work in a background fiber")
  })

  it("names a returned object's members and keeps the steps that build its values", async () => {
    const ir = await Effect.runPromise(
      analyze.source(`
      import { Effect, PubSub } from "effect"
      export const program = Effect.gen(function* () {
        const hub = yield* PubSub.unbounded<number>()
        return { publish: (n: number) => PubSub.publish(hub, n), subscribe: PubSub.subscribe(hub) }
      })
    `).named("program")
    )
    expect(renderExplanation(ir)).toMatch(/Returns \{ publish, subscribe \}:\n\s+pubsub\.subscribe/)
  })

  it("marks a type it had to cut", async () => {
    const type = (await explain("service")).split("\n").find((line) => line.trimStart().startsWith("Type:"))
    expect(type).toMatch(/…, never, Store>$/)
  })
})
