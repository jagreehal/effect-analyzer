import { Context, Effect, Layer } from "effect"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import { analyze } from "./analyze"
import {
  buildLayerDependencyGraph,
  detectDiamondDependencies,
  detectLayerCycles,
  renderLayerGraphMermaid
} from "./layer-graph"
import { renderExplanation } from "./output/explain"
import { renderLayersMermaid, renderProgramsLayersMermaid } from "./output/mermaid-layers"
import { analyzeServiceHealth, buildServiceRegistry } from "./service-health"
import { analyzeEffectSource } from "./static-analyzer"
import type { StaticEffectIR } from "./types"

// The programs and layers below are analyzed from this file on disk, where `effect` resolves
// and types are read. In-memory source (`analyzeEffectSource`) has no types to read.

// A service's identifier is whatever type it was declared with, not always a class name.
const Keyed = Context.Service<"app/database", { query: () => string }>("app/database")
export const keyedLive = Layer.succeed(Keyed, { query: () => "ready" })
export const queryKeyed = Effect.gen(function*() {
  return (yield* Keyed).query()
})
const EmptyKey = Context.Service<"", { query: () => string }>("")
export const emptyKeyLive = Layer.succeed(EmptyKey, { query: () => "ready" })
export const queryEmptyKey = Effect.gen(function*() {
  return (yield* EmptyKey).query()
})
// `<` also opens type arguments, which a type's name is cut at
const Angled = Context.Service<"app/db<primary>", { query: () => string }>("app/db<primary>")
export const angledLive = Layer.succeed(Angled, { query: () => "ready" })
export const queryAngled = Effect.gen(function*() {
  return (yield* Angled).query()
})
const Inline = Context.Service<{ query: (sql: string) => string }>("Inline")
export const inlineLive = Layer.succeed(Inline, { query: (sql) => sql })
export const queryInline = Effect.gen(function*() {
  return (yield* Inline).query("SELECT 1")
})
const Coordinates = Context.Service<readonly [number, number]>("Coordinates")
export const coordinatesLive = Layer.succeed(Coordinates, [0, 0])
export const queryCoordinates = Effect.gen(function*() {
  return yield* Coordinates
})
// two keys that differ only in punctuation
const Dashed = Context.Service<"app-database", number>("app-database")
export const separateDatabases = Layer.mergeAll(
  Layer.succeed(Keyed, { query: () => "ready" }),
  Layer.succeed(Dashed, 2)
)

// Named like an Effect module: a bare `yield* Schedule` is still the user's own service
class Schedule
  extends Context.Service<Schedule, { readonly next: (after: number) => Effect.Effect<number> }>()("Schedule")
{}
export const readSchedule = Effect.gen(function*() {
  const schedule = yield* Schedule
  return yield* schedule.next(0)
})

// an Effect value that only shares the name: capitalised, but not a tag
export const loadConfigValue = Effect.gen(function*() {
  const Config = Effect.succeed({ url: "/" })
  return yield* Config
})

// A legacy effect with an untyped environment widens the generator's inferred R to any.
class ReportStore extends Context.Service<ReportStore, { readonly count: number }>()("ReportStore") {}
// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the any requirements type is the case under test
const legacyEffect = Effect.succeed(1) as Effect.Effect<number, never, any>
export const countWithLegacyEffect = Effect.gen(function*() {
  const store = yield* ReportStore
  // oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- as above
  return store.count + (yield* legacyEffect)
})

interface ReportReadEffect extends Effect.Effect<number, never, ReportStore> {
  readonly reportName?: string
}

export const readTypedReport = (cached: boolean): ReportReadEffect => {
  if (cached) return Effect.succeed(0)
  return Effect.gen(function*() {
    return (yield* ReportStore).count
  })
}

// A factory whose branches return different effects
class BranchDatabase extends Context.Service<BranchDatabase, number>()("BranchDatabase") {}
export const readBranch = (cached: boolean) => {
  if (cached) return Effect.succeed("cached")
  return Effect.gen(function*() {
    return yield* BranchDatabase
  })
}

// A service whose value is a class: `driver.read(id)` is a call on what the service handed over
class DatabaseDriver {
  readonly name = "driver"
  static read(id: number) {
    return Effect.succeed(`row ${id}`)
  }
}
class DriverService extends Context.Service<DriverService, typeof DatabaseDriver>()("DriverService") {}
export const readThroughDriver = Effect.gen(function*() {
  const driver = yield* DriverService
  return yield* driver.read(1)
})

// named like Effect's own Config module, which a bare `yield* Config` can never be
class Config extends Context.Service<Config, { readonly url: string }>()("Config") {}
export const readLocalConfig = Effect.gen(function*() {
  const config = yield* Config
  return config.url
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- providing locally is the case under test
}).pipe(Effect.provide(Layer.succeed(Config, { url: "/" })))

// Layers that need each other, and layers each fed what they need
const Left = Context.Service<"Left", number>("Left")
const Right = Context.Service<"Right", number>("Right")
export const independentLayers = Layer.mergeAll(
  Layer.effect(Left, Right).pipe(Layer.provide(Layer.succeed(Right, 1))),
  Layer.effect(Right, Left).pipe(Layer.provide(Layer.succeed(Left, 2)))
)
// oxlint-disable-next-line effecttsgo/layer-merge-all-with-dependencies -- the cycle is the point
export const cyclicLayers = Layer.mergeAll(Layer.effect(Left, Right), Layer.effect(Right, Left))
export const cyclicProvide = Layer.provide(Layer.effect(Left, Right), Layer.effect(Right, Left))
export const curriedProvides = Layer.mergeAll(
  Layer.provide(Layer.succeed(Right, 1))(Layer.effect(Left, Right)),
  Layer.provide(Layer.succeed(Right, 2))(Layer.effect(Left, Right)),
  Layer.provide(Layer.succeed(Right, 3))(Layer.effect(Left, Right)),
  Layer.provide(Layer.succeed(Right, 4))(Layer.effect(Left, Right))
)

// Effect.provide reached through a destructured binding
const { provide } = Effect
export const locallyProvided = Effect.succeed(1).pipe(
  provide(Layer.succeed(Left, 1)),
  provide(Layer.succeed(Right, 2)),
  provide(Layer.succeed(Left, 3)),
  provide(Layer.succeed(Right, 4))
)

// One service, made once or twice
export const providedTwice = Layer.mergeAll(Layer.succeed(Left, 1), Layer.succeed(Left, 2))
export const provideMergedTwice = Layer.provideMerge(
  Layer.succeed(Config, { url: "/a" }),
  Layer.succeed(Config, { url: "/b" })
)
export const decoratedConfig = Layer.effect(Config, Effect.map(Config, (config) => ({ url: config.url + "/api" })))
  .pipe(Layer.orDie)
export const unwrappedConfig = Layer.unwrap(Effect.sync(() => Layer.succeed(Config, { url: "/" })))
export const configDecoratedInEffect = Layer.effect(
  Config,
  Effect.map(
    Layer.build(Layer.succeed(Config, { url: "/base" })),
    (context) => ({ url: Context.get(context, Config).url + "/api" })
  )
)
class Reports extends Context.Service<Reports, string>()("Reports") {}
class Billing extends Context.Service<Billing, string>()("Billing") {}
// a layer merged with one that is built on it, either way round
export const baseLive = Layer.succeed(Config, { url: "/" })
export const wrappedLive = Layer.succeed(Reports, "weekly").pipe(Layer.provide(baseLive))
// oxlint-disable-next-line effecttsgo/layer-merge-all-with-dependencies -- merging a layer with its dependency is the case under test
export const mergedBaseFirst = Layer.merge(baseLive, wrappedLive)
// oxlint-disable-next-line effecttsgo/layer-merge-all-with-dependencies -- as above
export const mergedBaseLast = Layer.merge(wrappedLive, baseLive)
// oxlint-disable-next-line effecttsgo/layer-merge-all-with-dependencies -- the merge edge is the case under test
export const pipedMerge = Layer.merge(baseLive, wrappedLive).pipe(Layer.orDie)
export const pipedInlineMerge = Layer.merge(Layer.succeed(Reports, "daily"), Layer.succeed(Billing, "yearly")).pipe(
  Layer.orDie
)
export const appOverWrapped = Layer.merge(wrappedLive, Layer.succeed(Billing, "monthly"))
// Layer.build gives an Effect; the layer inside it is the one that provides
export const builtBase = Layer.build(baseLive)
export const builtReports = Layer.build(Layer.succeed(Reports, "built"))
const sharedConfig = Layer.effect(Config, Effect.succeed({ url: "postgres://localhost" })).pipe(Layer.orDie)
export const sharedConfigApp = Layer.mergeAll(
  Layer.provide(Layer.effect(Reports, Effect.map(Config, (config) => config.url)), sharedConfig),
  Layer.provide(Layer.effect(Billing, Effect.map(Config, (config) => config.url)), sharedConfig)
)
// the error type is unknown; what the layer provides and requires is not
// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the unknown error type is the case under test
export const freshOf = (layer: Layer.Layer<Config, unknown, Reports>) => Layer.fresh(layer)
// one layer that reads and provides the same service, used twice
const tuned = Layer.effect(Left, Effect.map(Left, (value) => value + 1))
export const sharedTuning = Layer.mergeAll(tuned, tuned)
// oxlint-disable-next-line effecttsgo/any-unknown-in-error-context -- the unknown output type is the case under test
export const freshOfOpaque = (layer: Layer.Layer<unknown, never, Reports>) => Layer.fresh(layer)
const plainConfig = Layer.succeed(Config, { url: "postgres://localhost" })
export const freshConfigs = Layer.mergeAll(Layer.fresh(plainConfig), Layer.fresh(plainConfig))

const programsIn = (file: string) => {
  const all = Effect.runPromise(analyze(file).all)
  const named = async (name: string) => {
    const ir = (await all).find((candidate) => candidate.root.programName === name)
    if (!ir) throw new Error(`no program ${name}`)
    return ir
  }
  return { all, named }
}
const own = programsIn(__filename)

describe("service health", () => {
  it("reports a service required by an Effect interface", async () => {
    expect(renderExplanation(await own.named("readTypedReport"))).toContain("Services required: ReportStore")
  })

  it.each([
    ["queryKeyed", "\"app/database\""],
    ["queryEmptyKey", "\"\""],
    ["queryAngled", "\"app/db<primary>\""],
    ["queryInline", "{ query: (sql: string) => string; }"],
    ["queryCoordinates", "readonly [number, number]"]
  ])("%s requires, and its layer provides, the service identified by %s", async (name, id) => {
    const program = await own.named(name)
    expect(program.root.requiredServices?.map((req) => req.serviceId)).toEqual([id])
    const registry = buildServiceRegistry(await own.all)
    expect(registry.required.has(id)).toBe(true)
    expect(registry.provided.has(id)).toBe(true)
    expect(renderExplanation(program)).toContain(`Services required: ${id}`)
  })

  it("takes a service named like an Effect module as a service", async () => {
    const program = await own.named("readSchedule")
    expect(buildServiceRegistry([program]).consumed.has("Schedule")).toBe(true)
    expect(program.root.dependencies.map((dep) => dep.name)).toEqual(["Schedule"])
    expect((await own.named("loadConfigValue")).root.dependencies).toEqual([])
  })

  it("reads the body's requirements when the type's are widened to any", async () => {
    expect([...buildServiceRegistry([await own.named("countWithLegacyEffect")]).required.keys()]).toEqual([
      "ReportStore"
    ])
  })

  it("lists a service that is itself named Effect", async () => {
    const program = await programsIn(resolve(__dirname, "__fixtures__/service-named-effect.ts")).named(
      "useEffectService"
    )
    expect(renderExplanation(program)).toContain("Services required: Effect")
  })

  it("requires what any branch of an Effect factory does", async () => {
    expect([...buildServiceRegistry([await own.named("readBranch")]).required.keys()]).toEqual(["BranchDatabase"])
  })

  it("shows a call on a class that a service handed over", async () => {
    expect(renderExplanation(await own.named("readThroughDriver"))).toContain("Calls DatabaseDriver.read")
  })

  it("does not report a service as dead when the program that uses it provides it itself", async () => {
    const irs = [await own.named("readLocalConfig")]
    const registry = buildServiceRegistry(
      irs,
      new Map([[__filename, [{ tagId: "Config", methods: [], properties: ["url"] }]]])
    )
    expect(registry.required.size).toBe(0)
    expect(analyzeServiceHealth(registry, irs).issues).toEqual([])
  })

  it("counts curried `Layer.provide(dep)(base)` calls as provides", async () => {
    const irs = [await own.named("curriedProvides")]
    expect(analyzeServiceHealth(buildServiceRegistry(irs), irs).issues).toContainEqual(
      expect.objectContaining({ type: "layer-inefficiency" })
    )
  })

  it("counts Effect.provide calls reached through a destructured binding", async () => {
    const irs = [await own.named("locallyProvided")]
    expect(analyzeServiceHealth(buildServiceRegistry(irs), irs).issues).toContainEqual(
      expect.objectContaining({
        type: "layer-inefficiency",
        description: expect.stringContaining("4 Layer.provide calls")
      })
    )
  })

  it("counts Effect.provide calls using element access", async () => {
    const irs = await Effect.runPromise(analyzeEffectSource(`
      import { Context, Effect, Layer } from "effect"
      const Db = Context.Service<"Db", number>("Db")
      const live = Layer.succeed(Db, 1)
      export const main = Effect.succeed(1).pipe(
        Effect["provide"](live),
        Effect["provide"](live),
        Effect["provide"](live),
        Effect["provide"](live)
      )
    `))
    const ir = irs.find((ir) => ir.root.programName === "main")
    expect(ir).toBeDefined()
    expect(analyzeServiceHealth(buildServiceRegistry(irs), irs).issues).toContainEqual(
      expect.objectContaining({ type: "layer-inefficiency" })
    )
  })

  it("counts services provided by factory-built layers and required by programs", async () => {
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
    const registry = buildServiceRegistry(irs)
    expect([...registry.provided.keys()]).toContain("OrderNotifier")
    expect([...registry.required.keys()]).toContain("OrderNotifier")
    const { summary } = analyzeServiceHealth(registry, irs)
    expect(summary).toMatchObject({ totalServices: 1, satisfiedServices: 1, unsatisfiedServices: 0 })
  })

  // On disk, so `effect/http` resolves and `HttpClient` is a real module namespace.
  describe("namespaced-services fixture", () => {
    const { all: fixture, named } = programsIn(resolve(__dirname, "__fixtures__/namespaced-services.ts"))
    const layerOf = async (name: string) => {
      const [layer] = (await named(name)).root.children
      if (layer?.type !== "layer") throw new Error(`${name} is not a layer`)
      return layer
    }

    it("requires only HttpClient, and finds the piped layers that provide it", async () => {
      const irs = await fixture
      const registry = buildServiceRegistry(irs)
      // not Render (a class), Renders.find (a namespace's function) or R (a type parameter)
      expect([...registry.required.keys()]).toEqual(["HttpClient"])
      expect([...registry.provided.keys()]).toEqual(["HttpClient"])
      expect(analyzeServiceHealth(registry, irs).issues).toEqual([])
    })

    it("reads a function-shaped program's requirements from its result", async () => {
      const required = async (name: string) => (await named(name)).root.requiredServices?.map((req) => req.serviceId)
      expect(await required("lookup")).toEqual(["HttpClient"])
      // `R` and `Exclude<R, HttpClient>` are still generic
      expect(await required("twice")).toEqual([])
      expect(await required("withClient")).toEqual([])
    })

    it("names a namespaced tag by its member, not by the module's file path", async () => {
      const calls = JSON.stringify((await named("readStatus")).root.children)
      expect(calls).toContain("\"serviceId\":\"HttpClient\"")
      expect(calls).not.toMatch(/"service(Id|Type)":"\\"/)
    })

    it("does not call a class's static or own method a service call", async () => {
      const explained = renderExplanation(await named("decoded"))
      expect(explained).not.toContain("Services required")
      expect(explained).not.toContain("service-call")
      for (const method of ["Render.doubled", "Render.sizeTwice", "Render.readyTwice"]) {
        expect(JSON.stringify((await named(method)).root)).not.toContain("\"serviceType\":\"Render\"")
      }
    })

    it("gives a layer what its type provides and requires, not the names of the layers fed to it", async () => {
      // makeClient needs an HttpClient, and FetchHttpClient.layer supplies it
      expect(await layerOf("layerDashboard")).toMatchObject({ operation: "pipe", provides: ["HttpClient"] })
      expect((await layerOf("layerDashboard")).requires).toBeUndefined()
      expect((await layerOf("layerRender")).requires).toBeUndefined()
      // the step that feeds layerDashboard in provides its HttpClient; it requires nothing
      const provideStep = async (name: string) =>
        (await layerOf(name)).operations.find((op) => op.type === "layer" && op.operation === "provide")
      const step = await provideStep("layerRender")
      expect(step).toMatchObject({ provides: ["HttpClient"] })
      // fed through a variable, the layer's type still says what it provides
      expect(await provideStep("layerAliased")).toMatchObject({ provides: ["HttpClient"] })
      expect(step?.type === "layer" ? step.requires : "not a layer").toBeUndefined()
      expect(renderExplanation(await named("layerRender"))).not.toContain("Services required")
    })

    it("does not take a namespace's capitalised Effect value for a service tag", async () => {
      const irs = [await named("readExportedConfig")]
      const registry = buildServiceRegistry(
        irs,
        new Map([[__filename, [{ tagId: "Config", methods: [], properties: [] }]]])
      )
      // `Renders.Config` is an Effect, so the unrelated Config tag is still unused
      expect(analyzeServiceHealth(registry, irs).issues).toContainEqual(
        expect.objectContaining({ type: "dead-service", service: "Config" })
      )
    })

    it("draws the layers that stand on their own, one using the other", async () => {
      const diagram = renderProgramsLayersMermaid([await named("layerDashboard"), await named("layerRender")])
      const idOf = (name: string) => new RegExp(`(\\w+)\\["${name}"\\]`).exec(diagram)?.[1]
      expect(diagram.match(/^ {2}\w+\["/gm)).toHaveLength(2)
      expect(diagram).toContain(`${idOf("layerRender")} -->|uses| ${idOf("layerDashboard")}`)
    })

    it("labels unnamed layers by their call and non-merge edges as uses", async () => {
      const diagram = renderLayersMermaid(await named("layerRender"), { detail: "verbose" })
      expect(diagram).toContain("[\"Layer.effect\"]")
      expect(diagram).toContain("-->|uses|")
      expect(diagram).not.toMatch(/\["effect-\d+"\]|\|merge\||layerDashboard|FetchHttpClient/)
    })
  })

  it("reports a program with more than three provides, and only then", () => {
    const provide = { type: "layer", operation: "provide", operations: [], isMerged: false }
    const program = (name: string, children: ReadonlyArray<unknown>) =>
      ({
        metadata: { filePath: "/p/layers.ts" },
        root: { programName: name, dependencies: [], children }
      }) as unknown as StaticEffectIR
    const irs = [
      program("three", [{ type: "layer", operations: [provide, provide, provide], isMerged: false }]),
      program("four", [{ type: "layer", operations: [provide, provide, provide, provide], isMerged: false }])
    ]
    const issues = analyzeServiceHealth(buildServiceRegistry(irs), irs).issues
    expect(issues.map((issue) => [issue.type, issue.service])).toEqual([["layer-inefficiency", "four"]])
    expect(issues[0]?.description).toContain("4 Layer.provide calls")
  })

  it("takes requirements from a resolved R type and guesses only without one", () => {
    const program = (root: object) =>
      ({ metadata: { filePath: "/p/program.ts" }, root: { children: [], ...root } }) as unknown as StaticEffectIR
    const guessed = [{ name: "Rows", isLayer: false }]
    const required = (root: object) => [...buildServiceRegistry([program(root)]).required.keys()]
    // `rows.map(...)` in a program whose type needs nothing, or needs only Db
    expect(required({ requirementsFromType: true, dependencies: guessed })).toEqual([])
    expect(required({
      requirementsFromType: true,
      requiredServices: [{ serviceId: "Db", serviceType: "Db" }],
      dependencies: guessed
    })).toEqual(["Db"])
    // the type did not resolve: the guess is all there is
    expect(required({ dependencies: guessed })).toEqual(["Rows"])
  })

  it("counts `FileSystem.FileSystem` and `FileSystem` as one service", () => {
    const ir = {
      metadata: { filePath: "/p/program.ts" },
      root: {
        dependencies: [{ name: "FileSystem.FileSystem", isLayer: false }],
        children: [{ type: "layer", operations: [], isMerged: false, provides: ["FileSystem"] }, {
          type: "effect",
          callee: "Effect.log"
        }]
      }
    } as unknown as StaticEffectIR
    const registry = buildServiceRegistry([ir])
    expect([...registry.required.keys()]).toEqual(["FileSystem"])
    expect(analyzeServiceHealth(registry, [ir]).summary).toMatchObject({ satisfiedServices: 1, unsatisfiedServices: 0 })
  })

  it("counts a service required by type and by dependency once", () => {
    const ir = {
      metadata: { filePath: "/p/program.ts" },
      root: {
        requiredServices: [{ serviceId: "FileSystem", serviceType: "FileSystem" }],
        dependencies: [{ name: "FileSystem.FileSystem", isLayer: false }],
        children: []
      }
    } as unknown as StaticEffectIR
    expect([...buildServiceRegistry([ir]).required.keys()]).toEqual(["FileSystem"])
  })
})

describe("layer graph", () => {
  const graphOf = async (name: string) => buildLayerDependencyGraph(await own.named(name))
  const cyclesOf = async (name: string) => detectLayerCycles(await graphOf(name))
  const diamondsOf = async (name: string) =>
    detectDiamondDependencies(await graphOf(name)).map((diamond) => [diamond.serviceId, diamond.providers.length])

  it("reports a cycle between layers that need each other, not between ones fed what they need", async () => {
    expect(await cyclesOf("independentLayers")).toEqual([])
    expect(await cyclesOf("cyclicLayers")).not.toEqual([])
    // the fed layer needs the service its consumer builds
    expect(await cyclesOf("cyclicProvide")).not.toEqual([])
  })

  it("takes a piped layer and its base as one layer: no cycle between them, one provider", async () => {
    expect(await cyclesOf("decoratedConfig")).toEqual([])
    expect(await diamondsOf("decoratedConfig")).toEqual([])
  })

  it("counts the layers that make a service, not the ones that pass it on", async () => {
    expect(await diamondsOf("providedTwice")).toEqual([["\"Left\"", 2]])
    expect(await diamondsOf("provideMergedTwice")).toEqual([["Config", 2]])
    expect(await diamondsOf("unwrappedConfig")).toEqual([])
    // the outer layer makes Config from the one it builds inside its effect
    expect(await diamondsOf("configDecoratedInEffect")).toEqual([["Config", 2]])
  })

  it("counts a layer variable used twice once, unless each use is fresh", async () => {
    expect(await diamondsOf("sharedConfigApp")).toEqual([])
    expect(await cyclesOf("sharedTuning")).toEqual([])
    expect(await diamondsOf("freshConfigs")).toEqual([["Config", 2]])
  })

  it("reads what a layer provides and requires when only its error type is unknown", async () => {
    expect((await own.named("freshOf")).root.children[0]).toMatchObject({ provides: ["Config"], requires: ["Reports"] })
    // an unknown output still leaves the input known
    expect((await own.named("freshOfOpaque")).root.children[0]).toMatchObject({ requires: ["Reports"] })
  })

  it("keeps the composed layer fresh when its pipe starts with Layer.fresh", async () => {
    const irs = await Effect.runPromise(analyzeEffectSource(`
      import { Context, Layer } from "effect"
      class Config extends Context.Service<Config, { url: string }>()("Config") {}
      export const live = Layer.fresh(Layer.succeed(Config, { url: "/" })).pipe(Layer.orDie)
    `))
    const live = irs.find((ir) => ir.root.programName === "live")
    expect(live?.root.children[0]).toMatchObject({ type: "layer", lifecycle: "fresh" })
  })

  it("escapes a string-keyed service's quotes in diagram labels", async () => {
    const keyedLive = await own.named("keyedLive")
    expect(renderLayersMermaid(keyedLive)).toContain("{{\"#quot;app/database#quot;\"}}")
    expect(renderLayerGraphMermaid(await graphOf("keyedLive"))).toContain("[\"#quot;app/database#quot;\"]")
  })

  /** The diagram of these programs, and how it would write an edge between two of their layers. */
  const drawn = async (...names: Array<string>) => {
    const diagram = renderProgramsLayersMermaid(await Promise.all(names.map((name) => own.named(name))))
    const idOf = (layer: string) => new RegExp(`(\\w+)\\["${layer}"\\]`).exec(diagram)?.[1]
    const edge = (from: string, kind: string, to: string) => `${idOf(from)} -->|${kind}| ${idOf(to)}`
    return { diagram, edge, idOf }
  }

  it.each(["mergedBaseFirst", "mergedBaseLast", "pipedMerge"])(
    "%s is drawn as a merge of both its layers",
    async (name) => {
      const { diagram, edge, idOf } = await drawn("baseLive", "wrappedLive", name)
      expect(diagram).toContain(`class ${idOf(name)} mergedStyle`)
      expect(diagram).toContain(edge(name, "merge", "baseLive"))
      expect(diagram).toContain(edge(name, "merge", "wrappedLive"))
      expect(diagram).toContain(edge("wrappedLive", "uses", "baseLive"))
    }
  )

  it("draws a merge with a pipe after it as a merge, whatever it merges", async () => {
    const { diagram, idOf } = await drawn("pipedInlineMerge")
    expect(diagram).toContain(`class ${idOf("pipedInlineMerge")} mergedStyle`)
  })

  it("draws an edge to a layer only from the layer that names it", async () => {
    const { diagram, edge } = await drawn("baseLive", "wrappedLive", "appOverWrapped")
    expect(diagram).toContain(edge("appOverWrapped", "merge", "wrappedLive"))
    expect(diagram).toContain(edge("wrappedLive", "uses", "baseLive"))
    expect(diagram).not.toContain(edge("appOverWrapped", "uses", "baseLive"))
  })

  it("draws the layer inside a call that provides nothing itself", async () => {
    const diagram = renderLayersMermaid(await own.named("builtReports"))
    expect(diagram).toMatch(/\["Layer\.succeed"\]/)
    expect(diagram).toMatch(/-->\|provides\| Reports/)
    expect(diagram).not.toContain("Layer.build")
  })

  it("draws a layer once, however many programs hold it", async () => {
    const { diagram, edge } = await drawn("builtBase", "baseLive", "mergedBaseFirst")
    expect(diagram.match(/^ {2}\w+\["/gm)).toHaveLength(2)
    expect(diagram).toContain(edge("mergedBaseFirst", "merge", "baseLive"))
  })

  it("gives each service its own diagram node when keys differ only in punctuation", async () => {
    const graph = await graphOf("separateDatabases")
    expect(graph.serviceToLayers.size).toBe(2)
    for (const diagram of [renderLayersMermaid(await own.named("separateDatabases")), renderLayerGraphMermaid(graph)]) {
      const serviceNodes = [...diagram.matchAll(/^  (\w+)(?:\{\{"|\[").*database.*$/gim)]
      expect(serviceNodes.map((node) => node[1])).toHaveLength(2)
      expect(new Set(serviceNodes.map((node) => node[1])).size).toBe(2)
    }
  })
})
