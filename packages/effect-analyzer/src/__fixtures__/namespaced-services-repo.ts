import { Effect, Stream } from "effect"

export const find = (id: number) => Effect.succeed({ id, status: "encoding" })

export const Sizes = (n: number) => Stream.make(n)

export const Config = Effect.succeed({ url: "/" })
