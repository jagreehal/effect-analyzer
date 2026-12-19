import { Context, Effect as Fx } from "effect"

// A service that shares its name with the module, which is imported under another name.
export class Effect extends Context.Service<Effect, { readonly run: () => string }>()("Effect") {}

export const useEffectService = Fx.gen(function*() {
  return (yield* Effect).run()
})
