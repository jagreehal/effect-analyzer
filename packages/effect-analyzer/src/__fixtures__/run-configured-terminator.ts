import { Context, Data, Effect } from "effect"

class ImageRejected extends Data.TaggedError("ImageRejected") {}

Effect.fail(new ImageRejected()).pipe(
  Effect.catchTag("ImageRejected", () => Effect.succeed("rejected")),
  Effect.runPromiseWith(Context.empty())
)
