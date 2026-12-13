---
"effect-analyzer": patch
---

Read error types and required services from the effect a `run*` entrypoint runs. This covers `Effect.runPromise(localEffect)`, inline pipes, and pipes that end in `Effect.runPromise` or `Effect.runPromiseWith(context)`. Run detection matches the invoked method name, and required services also come from requirement types such as `Db | Mailer`.
