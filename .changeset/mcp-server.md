---
"effect-analyzer": minor
---

Add `effect-analyze mcp`, an MCP server for coding agents. It serves read-only `analyze`, `review`, `lint`, `ref_map` and `explain_rule` tools over stdio and publishes the `effect-analyze` skill over the Skills extension, so the guidance ships and updates with the analyzer. The server speaks MCP 2026-07-28 and answers 2025-era clients too. `@modelcontextprotocol/server` and `zod` install as optional dependencies.
