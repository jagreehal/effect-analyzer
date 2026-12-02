import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { extractProjectArchitecture, renderProjectArchitecture } from "./project-architecture"

describe("project architecture extraction", () => {
  it("detects foldkit-style runtimes and command definitions", () => {
    const root = mkdtempSync(join(tmpdir(), "effect-analyze-architecture-"))

    try {
      const srcDir = join(root, "src")
      mkdirSync(srcDir, { recursive: true })

      writeFileSync(
        join(srcDir, "commands.ts"),
        `
import * as Command from "./runtime";

export const Refresh = Command.define("Refresh");
export const Save = Command.define("Save");
`,
        "utf8"
      )

      writeFileSync(
        join(srcDir, "main.ts"),
        `
import * as Runtime from "./runtime";
import { Refresh, Save } from "./commands";
import { Layer } from "effect";

declare const Model: unknown;
declare const Flags: unknown;
declare const flags: unknown;
declare const init: unknown;
declare const update: unknown;
declare const view: unknown;
declare const resources: unknown;
declare const managedResources: unknown;
declare const makeSubscriptions: unknown;
declare const container: HTMLElement;
declare const RuntimeServices: unknown;
declare const ProviderServices: unknown;

export const program = Runtime.makeProgram({
  Model,
  Flags,
  flags,
  init,
  update,
  view,
  container,
  subscriptions: makeSubscriptions,
  resources,
  managedResources,
  routing: {
    onUrlRequest: request => request,
    onUrlChange: url => url,
  },
  crash: {
    view: context => context,
    report: context => context,
  },
  slowView: false,
  title: model => String(model),
  devtools: false,
});

export const LayerLive = Layer.empty.pipe(
  Layer.provideMerge(RuntimeServices),
  Layer.provideMerge(ProviderServices),
);

void Refresh;
void Save;
`,
        "utf8"
      )

      writeFileSync(
        join(srcDir, "main.test.ts"),
        `
import { Layer } from "effect";

declare const TestDb: unknown;

export const TestLayer = Layer.succeed(TestDb, {});
`,
        "utf8"
      )

      const summary = extractProjectArchitecture([
        join(srcDir, "commands.ts"),
        join(srcDir, "main.ts"),
        join(srcDir, "main.test.ts")
      ])

      expect(summary.runtimes).toHaveLength(1)
      expect(summary.commandDefinitions.map((command) => command.commandName)).toEqual([
        "Refresh",
        "Save"
      ])
      expect(summary.layerAssemblies).toHaveLength(2)
      expect(summary.layerAssemblies[0]?.operations).toEqual([
        "empty.pipe",
        "provideMerge",
        "provideMerge"
      ])
      expect(summary.layerAssemblies[0]?.references).toContain("RuntimeServices")

      const runtime = summary.runtimes[0]!
      expect(runtime.runtimeName).toBe("program")
      expect(runtime.capabilities).toEqual([
        "flags",
        "routing",
        "subscriptions",
        "resources",
        "managedResources",
        "crash",
        "slowView",
        "title",
        "devtools"
      ])
      expect(runtime.routingHandlers).toEqual(["onUrlRequest", "onUrlChange"])
      expect(runtime.crashHandlers).toEqual(["view", "report"])

      const rendered = renderProjectArchitecture(summary, srcDir)
      expect(rendered).toContain("Flags -> init -> Model + Commands")
      expect(rendered).toContain("Message -> update -> Model + Commands")
      expect(rendered).toContain("Routing:")
      expect(rendered).toContain("Command definitions:")
      expect(rendered).toContain("Layer assemblies:")
      expect(rendered).toContain("Test layer assemblies:")
      expect(rendered).toContain("provideMerge")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("finds layers built by factories and class fields, and the runtime that assembles them", () => {
    const root = mkdtempSync(join(tmpdir(), "effect-analyze-architecture-"))
    try {
      const file = join(root, "layers.ts")
      writeFileSync(
        file,
        `
import { Context, Effect, Layer, ManagedRuntime } from "effect";

class Cache extends Context.Service<Cache, { readonly get: () => Effect.Effect<number> }>()("Cache") {}
class Store extends Context.Service<Store, { readonly read: () => Effect.Effect<number> }>()("Store") {
  static readonly layer = Layer.effect(Store, Effect.gen(function* () {
    const cache = yield* Cache;
    return { read: () => cache.get() };
  }));
}

export const memoryCache = (start = 0) => Layer.succeed(Cache, { get: () => Effect.succeed(start) });

export const runtime = ManagedRuntime.make(Store.layer.pipe(Layer.provide(memoryCache())));
`,
        "utf8"
      )
      const layers = extractProjectArchitecture([file]).layerAssemblies
      expect(layers.map((layer) => layer.name)).toEqual(["Store.layer", "memoryCache", "runtime"])
      expect(layers[2]?.references).toEqual(expect.arrayContaining(["Store.layer", "memoryCache"]))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
