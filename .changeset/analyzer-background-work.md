---
"effect-analyzer": patch
---

Explain, lint and architecture follow background work and layer factories

- Explain shows a fork at the end of a pipe as `Runs the above in a background fiber (forkScoped)` and reports `Concurrency: runs work in a background fiber`. `Effect.repeat` shows its schedule, and a returned object with methods names every member.
- `tryPromise-without-catch` skips a short form whose pipe drops the error. `schedule-unbounded` skips a repeat forked into its own fiber.
- Architecture finds layers returned from factory functions, layers on static class fields, and `ManagedRuntime.make` compositions.
