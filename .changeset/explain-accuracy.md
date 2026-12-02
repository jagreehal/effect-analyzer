---
"effect-analyzer": patch
---

Explain output follows what the program runs

- A binding shows the whole expression around its yield, such as `stale = (yield* store.get(key)) !== epoch`, and nests the yielded effect's steps beneath it. Comments drop out; string, template and regex literals keep their spacing. A branch with no steps reads as `Unless <condition>:` above the steps that do run.
- A returned object with methods shows as `Returns { read, write }`. Methods, accessors, shorthand members and callable properties count; their bodies stay out of the step list.
- Types cut for length end in `…`.
