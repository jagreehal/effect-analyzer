import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { renderLayersMermaid, renderProgramsLayersMermaid } from "./output/mermaid-layers"
import { analyzeEffectSource } from "./static-analyzer"
import type { StaticEffectIR, StaticLayerNode } from "./types"

const makeMetadata = () => ({
  analyzedAt: Date.now(),
  filePath: "test.ts",
  stats: {
    totalEffects: 0,
    parallelCount: 0,
    raceCount: 0,
    errorHandlerCount: 0,
    retryCount: 0,
    timeoutCount: 0,
    resourceCount: 0,
    loopCount: 0,
    conditionalCount: 0,
    layerCount: 0,
    unknownCount: 0,
    interruptionCount: 0,
    decisionCount: 0,
    switchCount: 0
  }
})

const makeLayerNode = (overrides: Partial<StaticLayerNode> & { id: string }): StaticLayerNode => ({
  type: "layer",
  operations: [],
  isMerged: false,
  ...overrides
})

const makeIR = (layers: Array<StaticLayerNode>): StaticEffectIR => ({
  root: {
    id: "prog-1",
    type: "program",
    programName: "test",
    source: "generator",
    children: layers,
    dependencies: [],
    errorTypes: []
  },
  metadata: makeMetadata(),
  references: new Map()
})

describe("renderLayersMermaid", () => {
  it("renders provides edge for a layer that provides a service", () => {
    const ir = makeIR([
      makeLayerNode({
        id: "layer-db",
        name: "DbLayer",
        provides: ["DbService"],
        lifecycle: "memoized"
      })
    ])

    const result = renderLayersMermaid(ir)
    expect(result).toContain("flowchart TB")
    expect(result).toContain("DbLayer")
    expect(result).toContain("memoized")
    expect(result).toContain("DbService")
    expect(result).toContain("-->|provides|")
    expect(result).toContain("fill:#E8EAF6")
    expect(result).toContain("fill:#E3F2FD")
  })

  it("renders requires edges as dashed arrows", () => {
    const ir = makeIR([
      makeLayerNode({
        id: "layer-app",
        name: "AppLayer",
        provides: ["AppService"],
        requires: ["DbService", "LogService"]
      })
    ])

    const result = renderLayersMermaid(ir)
    expect(result).toContain("-.->|requires|")
    expect(result).toContain("DbService")
    expect(result).toContain("LogService")
  })

  it("renders merge edge for merged layers", () => {
    const childLayer = makeLayerNode({
      id: "layer-child",
      name: "ChildLayer",
      provides: ["ChildService"]
    })
    const parentLayer = makeLayerNode({
      id: "layer-parent",
      name: "ParentLayer",
      provides: ["ParentService"],
      isMerged: true,
      operations: [childLayer]
    })

    const ir = makeIR([parentLayer, childLayer])

    const result = renderLayersMermaid(ir, { detail: "verbose" })
    expect(result).toContain("-->|merge|")
    expect(result).toContain("fill:#F3E5F5")
  })

  it("folds the calls inside a layer into it, and joins it to a layer written elsewhere", () => {
    const location = { filePath: "layers.ts", line: 1, column: 0, offset: 10 }
    const child = makeLayerNode({ id: "layer-child", name: "ChildLayer", provides: ["ChildService"], location })
    const parent = makeLayerNode({
      id: "layer-parent",
      name: "ParentLayer",
      provides: ["ParentService"],
      isMerged: true,
      operations: [
        { ...child, id: "layer-child-use" },
        makeLayerNode({ id: "layer-inline", operation: "succeed", provides: ["ParentService"] })
      ]
    })

    const result = renderLayersMermaid(makeIR([parent, child]))
    expect(result).toContain("layer_parent -->|merge| layer_child")
    expect(result).not.toMatch(/layer_inline|layer_child_use/)
    expect(renderLayersMermaid(makeIR([parent, child]), { detail: "verbose" })).toContain("layer_inline")
  })

  it("draws each call of a layer factory as its own layer", () => {
    const factoryLocation = { filePath: "layers.ts", line: 1, column: 0, offset: 10 }
    const first = makeLayerNode({
      id: "first-dependency",
      provides: ["FirstService"],
      location: { ...factoryLocation, offset: 20 }
    })
    const second = makeLayerNode({
      id: "second-dependency",
      provides: ["SecondService"],
      location: { ...factoryLocation, offset: 30 }
    })
    const result = renderLayersMermaid(makeIR([
      first,
      second,
      makeLayerNode({
        id: "first-invocation",
        provides: ["FirstService"],
        location: factoryLocation,
        operations: [{ ...first, id: "first-dependency-use" }]
      }),
      makeLayerNode({
        id: "second-invocation",
        provides: ["SecondService"],
        location: factoryLocation,
        operations: [{ ...second, id: "second-dependency-use" }]
      })
    ]))

    expect(result.match(/^ {2}\w+\["/gm)).toHaveLength(4)
    expect(result).toContain("first_invocation -->|uses| first_dependency")
    expect(result).toContain("second_invocation -->|uses| second_dependency")
    expect(result).toContain("second_invocation -->|provides| SecondService")
  })

  it("links a merge to the factory invocation it uses", () => {
    const location = { filePath: "layers.ts", line: 1, column: 0, offset: 10 }
    const first = makeLayerNode({ id: "first-invocation", location, provides: ["FirstService"] })
    const second = makeLayerNode({ id: "second-invocation", location, provides: ["SecondService"] })
    const parent = makeLayerNode({
      id: "parent",
      isMerged: true,
      provides: ["SecondService"],
      operations: [{ ...second, id: "second-invocation-use" }]
    })

    const result = renderLayersMermaid(makeIR([first, second, parent]))

    expect(result).toContain("parent -->|merge| second_invocation")
  })

  it("keeps merge edges for each invocation of a piped merge factory", () => {
    const location = { filePath: "layers.ts", line: 1, column: 0, offset: 10 }
    const dependency = (id: string, offset: number) =>
      makeLayerNode({ id, location: { ...location, offset }, provides: [`Service${offset}`] })
    const first = dependency("first-member", 20)
    const second = dependency("second-member", 30)
    const invocation = (id: string, member: typeof first) =>
      makeLayerNode({
        id,
        location,
        provides: member.provides,
        operations: [makeLayerNode({
          id: `${id}-merge`,
          location,
          isMerged: true,
          provides: member.provides,
          operations: [{ ...member, id: `${id}-member` }]
        })]
      })

    const result = renderLayersMermaid(makeIR([
      first,
      second,
      invocation("first-invocation", first),
      invocation("second-invocation", second)
    ]))

    expect(result).toContain("first_invocation -->|merge| first_member")
    expect(result).toContain("second_invocation -->|merge| second_member")
  })

  it("does not link independent invocations of a piped layer factory", () => {
    const location = { filePath: "layers.ts", line: 1, column: 0, offset: 10 }
    const invocation = (id: string, service: string) =>
      makeLayerNode({
        id,
        location,
        provides: [service],
        operations: [makeLayerNode({
          id: `${id}-succeed`,
          operation: "succeed",
          location,
          provides: [service]
        })]
      })

    const result = renderLayersMermaid(makeIR([
      invocation("first-invocation", "FirstService"),
      invocation("second-invocation", "SecondService")
    ]))

    expect(result).not.toContain("-->|uses|")
  })

  it("renders graceful empty output when no layers", () => {
    const ir = makeIR([])
    const result = renderLayersMermaid(ir)
    expect(result).toContain("flowchart TB")
    expect(result).toContain("NoLayers")
    expect(result).toContain("No layers")
  })

  it("respects direction option", () => {
    const ir = makeIR([
      makeLayerNode({
        id: "layer-1",
        name: "MyLayer",
        provides: ["Svc"]
      })
    ])

    const result = renderLayersMermaid(ir, { direction: "LR" })
    expect(result).toContain("flowchart LR")
  })

  it("renders full graph with multiple layers and dependencies", () => {
    const ir = makeIR([
      makeLayerNode({
        id: "layer-db",
        name: "DbLayer",
        provides: ["DbService"],
        lifecycle: "memoized"
      }),
      makeLayerNode({
        id: "layer-log",
        name: "LogLayer",
        provides: ["LogService"],
        lifecycle: "default"
      }),
      makeLayerNode({
        id: "layer-app",
        name: "AppLayer",
        provides: ["AppService"],
        requires: ["DbService", "LogService"],
        lifecycle: "scoped"
      })
    ])

    const result = renderLayersMermaid(ir)

    // All layers present
    expect(result).toContain("DbLayer")
    expect(result).toContain("LogLayer")
    expect(result).toContain("AppLayer")

    // All services present
    expect(result).toContain("DbService")
    expect(result).toContain("LogService")
    expect(result).toContain("AppService")

    // Provides edges
    expect(result).toContain("-->|provides|")

    // Requires edges (dashed)
    expect(result).toContain("-.->|requires|")

    // Styling classes present
    expect(result).toContain("layerStyle")
    expect(result).toContain("serviceStyle")
  })
})

describe("renderProgramsLayersMermaid", () => {
  it("draws factory-built layers from every program in one diagram, named after the program", async () => {
    // A service whose layer comes from a factory function that takes its dependency.
    const irs = await Effect.runPromise(analyzeEffectSource(`
      import { Context, Effect, Layer } from 'effect';
      export type Mailer = { send(to: string): Promise<void> };
      export class OrderNotifier extends Context.Service<OrderNotifier, {
        readonly notify: (id: string) => Effect.Effect<void>
      }>()('OrderNotifier') {}
      export const OrderNotifierLive = (mailer: Mailer): Layer.Layer<OrderNotifier> =>
        Layer.succeed(OrderNotifier, { notify: (id: string) => Effect.promise(() => mailer.send(id)) });
      export const notify = Effect.gen(function* () {
        const notifier = yield* OrderNotifier;
        yield* notifier.notify('o-1');
      });
    `))
    const out = renderProgramsLayersMermaid(irs)
    expect(out.match(/flowchart/g)).toHaveLength(1)
    expect(out).toContain("[\"OrderNotifierLive\"]")
    expect(out).toMatch(/-->\|provides\| OrderNotifier/)
  })

  it("renders one empty diagram when no program builds a layer", () => {
    expect(renderProgramsLayersMermaid([])).toContain("NoLayers")
  })
})
