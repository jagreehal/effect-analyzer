import { Context, Effect, Layer, PubSub, pipe, Stream } from "effect"

// A service that hands out a stream: `bus.changes` is typed `Stream`.
export class Bus extends Context.Service<Bus, { readonly changes: Stream.Stream<string> }>()("Bus") {}

// Listens in the background for as long as the layer's scope lives.
export const listener = Layer.effectDiscard(
  Effect.gen(function*() {
    const bus = yield* Bus
    yield* bus.changes.pipe(
      Stream.runForEach((change) => Effect.log(change)),
      Effect.forkScoped
    )
  })
)

export const drainInBackground = Effect.gen(function*() {
  const hub = yield* PubSub.unbounded<string>()
  yield* Stream.fromPubSub(hub).pipe(Stream.runDrain, Effect.forkChild)
  return hub
})

export const drainWithSpan = Effect.gen(function*() {
  yield* Stream.make(1).pipe(Stream.runDrain, Effect.withSpan("drain"))
})

export const drainIgnoringErrors = Effect.gen(function*() {
  yield* Stream.fail("boom").pipe(Stream.runDrain, Effect.ignore)
})

export const chainedForkTrace = Effect.gen(function*() {
  yield* Stream.make(1).pipe(Stream.runDrain, Effect.forkChild).pipe(Effect.withSpan("forked-drain"))
})

export const chainedSpanTrace = Effect.gen(function*() {
  yield* Stream.make(1).pipe(Stream.runDrain, Effect.withSpan("inner")).pipe(Effect.withSpan("outer"))
})

export const forkThenWork = Effect.gen(function*() {
  yield* Effect.log("tick").pipe(Effect.forkScoped)
  return 1
})

export const detached = Effect.gen(function*() {
  yield* Effect.forkDetach(Effect.log("fire and forget"))
})

// Returns the fork operator as a value.
export const forkAsValue = Effect.sync(() => Effect.forkChild)

// `pipe` with one argument returns that argument.
export const forkAsPipeInput = Effect.sync(() => pipe(Effect.forkChild))

export const assertedForkOnVariable = Effect.gen(function*() {
  const task = Effect.log("wrapped")
  yield* task.pipe(Effect.forkChild as typeof Effect.forkChild)
})
