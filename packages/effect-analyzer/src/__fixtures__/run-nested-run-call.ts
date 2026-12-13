import { Data, Effect } from "effect"

class Rejected extends Data.TaggedError("Rejected") {}

export const recovered = Effect.gen(function* () {
  yield* Effect.promise(() => Effect.runPromise(Effect.succeed(1)))
  return yield* Effect.fail(new Rejected())
}).pipe(Effect.catchTag("Rejected", () => Effect.succeed("recovered")))
