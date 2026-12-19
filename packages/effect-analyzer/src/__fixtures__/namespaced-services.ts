/**
 * What is and is not a required service: `HttpClient.HttpClient` from `effect/http` is one.
 * A namespace's function, a class's static or own method, and a still-generic R are not.
 */
import { Effect, Layer, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import * as Renders from "./namespaced-services-repo"

const makeClient = Effect.gen(function*() {
  const client = yield* HttpClient.HttpClient
  return client.pipe(HttpClient.filterStatusOk)
})

export const layerDashboard = Layer.effect(HttpClient.HttpClient, makeClient).pipe(
  Layer.provide(FetchHttpClient.layer)
)

export const layerRender = Layer.effect(HttpClient.HttpClient, makeClient).pipe(
  Layer.provide(layerDashboard)
)

// a layer held in a variable still says what it provides in its type
const clientDependency = FetchHttpClient.layer
export const layerAliased = Layer.effect(HttpClient.HttpClient, makeClient).pipe(Layer.provide(clientDependency))

export const readStatus = Effect.gen(function*() {
  const client = yield* HttpClient.HttpClient
  return yield* client.get("/renders/42")
})

export const findRender = Effect.gen(function*() {
  return yield* Renders.find(42)
})

// function-shaped: requires what its result does
export const lookup = (id: number) => readStatus.pipe(Effect.map((response) => ({ id, status: response.status })))

export class Render {
  static decode(body: string) {
    return Effect.succeed(body.length)
  }
  size() {
    return Effect.succeed(1)
  }
  readonly ready = Effect.succeed(1)
  doubled() {
    return this.size().pipe(Effect.map((n) => n * 2))
  }
  sizeTwice() {
    return Effect.gen({ self: this }, function*() {
      return (yield* this.size()) * 2
    })
  }
  readyTwice() {
    return Effect.flatMap(this.ready, () => this.ready)
  }
}

// not an Effect program: it requires what its Stream does, not the `Renders.Sizes` its body calls
export const sizesTwice = (n: number) => Renders.Sizes(n).pipe(Stream.concat(Renders.Sizes(n)))

export const decoded = Effect.gen(function*() {
  return yield* Render.decode("body")
})

// R is still generic here, as `R` and as `Exclude<R, HttpClient>`: not a service yet
export const withClient = <A, E, R>(self: Effect.Effect<A, E, R | HttpClient.HttpClient>) =>
  self.pipe(Effect.provide(layerDashboard))

export const twice = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    yield* self
    return yield* self
  })

export const readExportedConfig = Effect.gen(function*() {
  return yield* Renders.Config
})
