import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { renderRailwayMermaid } from "./output/mermaid-railway"
import { railwayStepsOf } from "./output/railway-steps"
import { analyzeEffectSource } from "./static-analyzer"

const source = `
  import { Context, Effect, Ref } from 'effect';

  class Store extends Context.Service<Store, {
    readonly reserve: Effect.Effect<void>
    readonly release: Effect.Effect<void>
    readonly charge: Effect.Effect<void>
    readonly notify: Effect.Effect<void>
  }>()('Store') {}

  declare const busy: Ref.Ref<boolean>;

  export const piped = Effect.gen(function* () {
    const store = yield* Store;
    yield* store.reserve.pipe(Effect.onInterrupt(() => store.release));
    yield* Effect.uninterruptible(store.charge);
    yield* store.notify;
  }).pipe(Effect.ensuring(Ref.set(busy, false)));

  export const pipedUninterruptible = Effect.gen(function* () {
    const store = yield* Store;
    yield* store.charge.pipe(Effect.uninterruptible);
    yield* store.notify;
  });

  export const wholeInterruptible = Effect.gen(function* () {
    const store = yield* Store;
    yield* store.charge;
    yield* store.notify;
  }).pipe(Effect.interruptible);

  export const nestedRegions = Effect.gen(function* () {
    const store = yield* Store;
    yield* Effect.uninterruptible(store.charge);
    yield* Effect.uninterruptible(Effect.interruptible(store.notify));
    yield* Effect.uninterruptible(store.reserve.pipe(Effect.interruptible));
  });

  export const pipedOverInner = Effect.gen(function* () {
    const store = yield* Store;
    yield* Effect.interruptible(store.notify).pipe(Effect.uninterruptible);
    yield* store.charge.pipe(Effect.interruptible);
  }).pipe(Effect.uninterruptible);

  export const dataFirst = Effect.gen(function* () {
    const store = yield* Store;
    yield* Effect.ensuring(store.reserve, store.release);
    yield* store.notify;
  });
`

const programs = () => Effect.runPromise(analyzeEffectSource(source, "finalizers.ts"))
const named = async (name: string) => (await programs()).find((p) => p.root.programName === name)!

describe("railway finalizers and uninterruptible regions", () => {
  it("keeps an uninterruptible step on the rail and marks it", async () => {
    const ir = await named("piped")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.map((s) => s.label)).toContain("store.charge")
    expect(steps.find((s) => s.label === "store.charge")?.uninterruptible).toBe(true)
    const mermaid = renderRailwayMermaid(ir)
    expect(mermaid).toMatch(/class \w+ uninterruptible/)
  })

  it("hangs piped onInterrupt and a root-level ensuring off their steps instead of drawing them as steps", async () => {
    const ir = await named("piped")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.map((s) => s.label)).not.toContain("Resource")
    expect(steps.find((s) => s.label === "store.reserve")?.finalizers).toEqual([
      { op: "onInterrupt", label: "store.release" }
    ])
    expect(steps.at(-1)?.finalizers.map((f) => f.op)).toEqual(["ensuring"])
    expect(renderRailwayMermaid(ir)).toContain("-.->|onInterrupt|")
  })

  it("marks a step piped through Effect.uninterruptible, like the data-first form", async () => {
    const ir = await named("pipedUninterruptible")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.find((s) => s.label === "store.charge")?.uninterruptible).toBe(true)
    expect(steps.find((s) => s.label === "store.notify")?.uninterruptible).toBe(false)
    expect(steps.map((s) => s.label)).not.toContain("Effect.uninterruptible")
  })

  it("keeps the steps of a program piped through Effect.interruptible, unmarked", async () => {
    const ir = await named("wholeInterruptible")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.map((s) => s.label)).toEqual(["Store", "store.charge", "store.notify"])
    expect(steps.some((s) => s.uninterruptible)).toBe(false)
  })

  it("lets an inner interruptible region win over an outer uninterruptible one", async () => {
    const ir = await named("nestedRegions")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.find((s) => s.label === "store.charge")?.uninterruptible).toBe(true)
    expect(steps.find((s) => s.label === "store.notify")?.uninterruptible).toBe(false)
    expect(steps.find((s) => s.label === "store.reserve")?.uninterruptible).toBe(false)
  })

  it("applies a piped region over regions outside it, not inside it", async () => {
    const ir = await named("pipedOverInner")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.find((s) => s.label === "store.notify")?.uninterruptible).toBe(false)
    expect(steps.find((s) => s.label === "store.charge")?.uninterruptible).toBe(false)
    expect(steps.find((s) => s.label === "Store")?.uninterruptible).toBe(true)
  })

  it("reads data-first Effect.ensuring(effect, cleanup) with the effect as the step", async () => {
    const ir = await named("dataFirst")
    const steps = railwayStepsOf(ir.root.children)
    expect(steps.map((s) => s.label)).toEqual(["Store", "store.reserve", "store.notify"])
    expect(steps[1]?.finalizers).toEqual([{ op: "ensuring", label: "store.release" }])
  })
})
