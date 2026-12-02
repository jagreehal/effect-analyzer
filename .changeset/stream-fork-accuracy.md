---
"effect-analyzer": patch
---

Streams and forks now read as they run:

- `.pipe` on a stream or layer stays out of "Services required"
- a fork operator applied by a pipe (`Effect.forkScoped`, `Effect.forkChild`, with or without a type assertion) records a fork, and explain marks the program as concurrent
- operators piped after a stream's sink (`Effect.forkChild`, `Effect.withSpan`, `Effect.ignore`) keep their fork, span and error-handler meaning, across chained pipes too, and the stream keeps its sink
- `Effect.forkDetach` reads as a daemon fork, like `forkDaemon`
