import { Context, Effect } from "effect"

class Db extends Context.Service<Db, { readonly query: Effect.Effect<string> }>()("app/Db") {}

declare const context: Context.Context<Db>

export const query = Effect.gen(function* () {
  const db = yield* Db
  return yield* db.query
})

Effect.gen(function* () {
  const db = yield* Db
  return yield* db.query
}).pipe(Effect.runPromiseWith(context))

export const withLogging = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.tap(() => Effect.log("done")))
