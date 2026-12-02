import { Effect } from "effect"
import { expect, it } from "vitest"
import { analyze } from "./analysis-entry"
import { explainNode, renderExplanation } from "./output/explain"
import type { StaticFlowNode } from "./types"

const explain = async (body: string) =>
  renderExplanation(
    await Effect.runPromise(
      analyze.source(`
  import { Effect } from "effect"
  export const program = Effect.gen(function* () {
    ${body}
  })
`).named("program")
    )
  )

it("preserves parallel steps when the yielded result is transformed", async () => {
  const direct = await explain(`
    const count = yield* Effect.all([Effect.succeed(1), Effect.succeed(2)])
    return count
  `)
  expect(direct).toContain("Runs 2 effects")
  const output = await explain(`
    const count = (yield* Effect.all([Effect.succeed(1), Effect.succeed(2)])).length
    return count
  `)
  expect(output).toContain("Runs 2 effects")
})

it("does not execute a returned getter's body", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    return { get read() { return Effect.log("later") } }
  `)
  expect(output).toContain("Returns { read }")
})

it("does not execute a parenthesized returned arrow property", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    return { read: (() => Effect.log("later")) }
  `)
  expect(output).toContain("Returns { read }")
})

it("names methods when the returned object has a const assertion", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    return { read: () => Effect.log("later") } as const
  `)
  expect(output).toContain("Returns { read }")
})

it("keeps calls in computed method names, which run during construction", async () => {
  const property = await explain(`
    yield* Effect.log("construct")
    return { [Effect.runSync(Effect.succeed("read"))]: 1 }
  `)
  expect(property).toContain("Calls succeed")
  const output = await explain(`
    yield* Effect.log("construct")
    return { [Effect.runSync(Effect.succeed("read"))]() { return 1 } }
  `)
  expect(output).toContain("Calls succeed")
})

it("preserves spaces inside string literals in a binding", async () => {
  const output = await explain(`
    const result = (yield* Effect.succeed("x")) + "a  b"
    return result
  `)
  expect(output).toContain("+ \"a  b\"")
})

it("names returned methods even when their bodies contain no calls", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    return { read: () => 42 }
  `)
  expect(output).toContain("Returns { read }")
})

it("preserves significant spaces in regular expression literals", async () => {
  const output = await explain(`
    const matches = /a  b/.test(yield* Effect.succeed("a  b"))
    return matches
  `)
  expect(output).toContain("/a  b/.test")
})

it("does not multiply rendering work at each nested transformed binding", () => {
  let reads = 0
  let node: StaticFlowNode = {
    id: "leaf",
    type: "effect",
    get callee() {
      reads++
      return "Effect.succeed"
    }
  }
  explainNode(node, 0)
  const singleVisitReads = reads
  reads = 0
  for (let depth = 0; depth < 10; depth++) {
    node = {
      id: `level-${depth}`,
      type: "generator",
      yields: [{ variableName: "value", bindingExpression: "transform(yield* task)", effect: node }]
    }
  }
  expect(explainNode(node, 0).join("\n")).toContain("Calls Effect.succeed")
  expect(reads).toBe(singleVisitReads)
})

it("names shorthand methods in a returned service object", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    const read = () => Effect.succeed(42)
    return { read }
  `)
  expect(output).toContain("Returns { read }")
})

it("does not let a line comment swallow the rest of a compacted binding", async () => {
  const output = await explain(`
    const total = (yield* Effect.succeed(1)) // add
      + 1
    return total
  `)
  expect(output).not.toContain("// add + 1")
  expect(output).toContain("+ 1")
})

it("names a method assigned from an existing function", async () => {
  const output = await explain(`
    yield* Effect.log("construct")
    const lookup = () => Effect.succeed(42)
    return { read: lookup }
  `)
  expect(output).toContain("Returns { read }")
})
