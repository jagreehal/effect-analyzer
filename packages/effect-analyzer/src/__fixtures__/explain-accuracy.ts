import { Context, Effect } from "effect"

class Store extends Context.Service<Store, {
  readonly get: (key: string) => Effect.Effect<string | undefined>
  readonly read: (key: string) => Effect.Effect<{ readonly key: string; readonly value: string }>
}>()("Store") {}

// The comparison is the step that matters: the read is only fresh when the epoch did not move.
export const staleCheck = (key: string, epoch: string | undefined) =>
  Effect.gen(function* () {
    const store = yield* Store
    const stale = (yield* store.get(key)) !== epoch
    return stale
  })

// `??` with a yield on the right: one binding, not an If/Else pair of steps.
export const cachedOrLoad = (key: string) =>
  Effect.gen(function* () {
    const store = yield* Store
    const hit = yield* store.get(key)
    const result = hit ?? (yield* store.read(key)).value
    return result
  })

// A service built in a generator: its methods run later, when called, not while the service is built.
export const service = Effect.gen(function* () {
  const store = yield* Store
  const lookup = (key: string) => store.get(key)

  return {
    snapshotOfTheClientWithAVeryLongName: (key: string) => store.read(key),
    peekAtWhateverTheCacheHoldsForThisClient: (key: string) => lookup(key).pipe(Effect.map((value) => value ?? "empty")),
    readTheTruthDirectlyFromTheSourceOfRecord: (key: string) => store.read(key),
    refreshTheSnapshotAfterAFlushHasHappened: (key: string) => store.read(key)
  }
})
