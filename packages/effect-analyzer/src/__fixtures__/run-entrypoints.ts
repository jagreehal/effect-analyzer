import { Data, Effect } from "effect"

class ImageRejected extends Data.TaggedError("ImageRejected") {}
class PaymentsDown extends Data.TaggedError("PaymentsDown") {}
class G extends Data.TaggedError("G") {}

export async function uploadAvatar() {
  const validateImage = Effect.sleep("5 millis").pipe(Effect.andThen(Effect.fail(new ImageRejected())))
  return Effect.runPromise(validateImage)
}

export async function chargeCard() {
  return Effect.runPromiseExit(Effect.succeed(1).pipe(Effect.flatMap(() => Effect.fail(new PaymentsDown()))))
}

export async function uploadWithFallback() {
  const validateImage = Effect.fail(new ImageRejected())
  return Effect.runPromise(validateImage.pipe(Effect.catchTag("ImageRejected", () => Effect.succeed("rejected"))))
}

export async function singleLetterError() {
  return Effect.runPromise(Effect.sleep("5 millis").pipe(Effect.andThen(Effect.fail(new G()))))
}
