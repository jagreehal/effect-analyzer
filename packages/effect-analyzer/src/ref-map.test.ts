import { describe, expect, it } from "vitest"
import { buildRefMap } from "./ref-map"
import { loadTsMorph } from "./ts-morph-loader"

const mapOf = (files: Record<string, string>) => {
  const { Project } = loadTsMorph()
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true } })
  const sfs = Object.entries(files).map(([path, code]) => project.createSourceFile(path, code))
  return buildRefMap(sfs, "/")
}

const SERVICE = `import { Effect, Ref, PubSub } from 'effect';
declare const changes: PubSub.PubSub<number>;
export const make = Effect.gen(function* () {
  const count = yield* Ref.make(0);
  const inc = Effect.gen(function* () {
    yield* Ref.update(count, (n) => n + 1);
    yield* PubSub.publish(changes, 1);
  });
  const dec = Effect.gen(function* () {
    yield* Ref.update(count, (n) => n - 1);
    yield* PubSub.publish(changes, -1);
  });
  const reset = Effect.gen(function* () {
    yield* Ref.set(count, 0);
  });
  const read = Ref.get(count);
  return { inc, dec, reset, read };
});`

describe("buildRefMap", () => {
  it("keys every access to one Ref by its declaration, across closures", () => {
    const map = mapOf({ "/svc.ts": SERVICE })
    expect(map.refs.length).toBe(1)
    const ref = map.refs[0]!
    expect(ref.declaredAt).toEqual({ file: "svc.ts", line: 4 })
    expect(ref.writes.map((w) => w.owner)).toEqual(["inc", "dec", "reset"])
    expect(ref.reads.map((r) => r.owner)).toEqual(["read"])
  })

  it("flags the writer that skips a companion every other writer makes", () => {
    const map = mapOf({ "/svc.ts": SERVICE })
    expect(map.parity).toEqual([
      expect.objectContaining({ owner: "reset", missing: ["PubSub.publish(changes)"], siblings: 2 })
    ])
  })

  it("keys a function-pipe companion like the data-first call", () => {
    const map = mapOf({
      "/svc.ts": SERVICE.replace("yield* PubSub.publish(changes, 1);", "yield* pipe(changes, PubSub.publish(1));")
        .replace("import { Effect, Ref, PubSub } from 'effect';", "import { Effect, Ref, PubSub, pipe } from 'effect';")
    })
    expect(map.parity).toEqual([
      expect.objectContaining({ owner: "reset", missing: ["PubSub.publish(changes)"], siblings: 2 })
    ])
  })

  it("does not compare fewer than three writers", () => {
    const map = mapOf({
      "/a.ts": `import { Effect, Ref } from 'effect';
        declare const notify: Effect.Effect<void>;
        export const flag = Ref.unsafeMake(false);
        export const on = Effect.gen(function* () { yield* Ref.set(flag, true); yield* notify; });
        export const off = Effect.gen(function* () { yield* Ref.set(flag, false); });`
    })
    expect(map.parity).toEqual([])
  })

  it("attributes a data-last write to the piped Ref, not to its value", () => {
    const map = mapOf({
      "/a.ts": `import { Effect, Ref, pipe } from 'effect';
        export const busy = Ref.unsafeMake(false);
        export const off = busy.pipe(Ref.set(false));
        export const on = pipe(busy, Ref.set(true));
        export const flip = Ref.update((b: boolean) => !b)(busy);`
    })
    expect(map.refs.map((r) => r.name)).toEqual(["busy"])
    expect(map.refs[0]!.writes.map((w) => w.owner)).toEqual(["off", "on", "flip"])
  })

  it("labels a yielded result binding with its function and keeps same-named locals apart", () => {
    const writer = (name: string, value: number) => `
      export const ${name} = Effect.gen(function* () {
        const previous = yield* Ref.getAndSet(count, ${value});
        return previous;
      });`
    const map = mapOf({
      "/a.ts": `import { Effect, Ref } from 'effect';
        declare const count: Ref.Ref<number>;${writer("inc", 1)}${writer("dec", -1)}${writer("reset", 0)}`
    })
    expect(map.refs[0]!.writes.map((w) => w.owner)).toEqual(["inc", "dec", "reset"])
    expect(new Set(map.refs[0]!.writes.map((w) => w.scope)).size).toBe(3)
  })

  it("keeps the name each access used when an import renames the Ref", () => {
    const map = mapOf({
      "/state.ts": `import { Ref } from 'effect'; export const busy = Ref.makeUnsafe(false);`,
      "/a.ts": `import { Ref } from 'effect'; import { busy as flag } from './state';
        export const reset = Ref.set(flag, false);`,
      "/b.ts": `import { Ref } from 'effect'; import { busy } from './state';
        export const start = Ref.set(busy, true);`
    })
    expect(map.refs).toHaveLength(1)
    expect(map.refs[0]!.writes.map((w) => [w.owner, w.name])).toEqual([["reset", "flag"], ["start", "busy"]])
  })

  it("counts Ref.getUnsafe as a read and Ref.makeUnsafe as no access", () => {
    const map = mapOf({
      "/a.ts": `import { Effect, Ref } from 'effect';
        export const busy = Ref.makeUnsafe(false);
        export const peek = () => Ref.getUnsafe(busy);
        export const on = Ref.set(busy, true);`
    })
    expect(map.refs.map((r) => r.name)).toEqual(["busy"])
    expect(map.refs[0]!.reads.map((r) => [r.owner, r.op])).toEqual([["peek", "getUnsafe"]])
    expect(map.refs[0]!.writes.map((w) => w.owner)).toEqual(["on"])
  })

  it("resolves a Ref imported from another file to the same entry", () => {
    const map = mapOf({
      "/state.ts": `import { Ref, Effect } from 'effect'; export const flag = Effect.runSync(Ref.make(false));`,
      "/use.ts": `import { Ref, Effect } from 'effect'; import { flag } from './state';
        export const on = Effect.gen(function* () { yield* Ref.set(flag, true); });`,
      "/use2.ts": `import { Ref, Effect } from 'effect'; import { flag } from './state';
        export const read = Ref.get(flag);`
    })
    const ids = new Set(map.refs.map((r) => r.id))
    expect(ids.size).toBe(1)
    expect([...ids][0]).toBe("state.ts:1:flag")
  })
})
