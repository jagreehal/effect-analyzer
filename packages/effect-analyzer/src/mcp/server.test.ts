/**
 * The MCP server end to end against a real client: tools, skills and the
 * Skills extension methods, over an in-memory transport.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import * as sdk from "@modelcontextprotocol/server"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { z } from "zod"
import { buildCatalog } from "../../scripts/sync-skills.mjs"
import { createServerFactory, MCP_PROTOCOL_VERSION } from "./server"
import { findSkill, SKILL_CATALOG, skillEntry, skillFileUri } from "./skills"

const connect = async (): Promise<Client> => {
  const server = createServerFactory(sdk, z, "0.0.0-test")()
  const [clientSide, serverSide] = sdk.InMemoryTransport.createLinkedPair()
  await server.connect(serverSide)
  const client = new Client({ name: "effect-analyzer-tests", version: "0.0.0" })
  await client.connect(clientSide)
  return client
}

const textOf = (result: unknown): string =>
  ((result as { content?: Array<{ text?: string }> }).content ?? []).map((c) => c.text ?? "").join("")

describe("effect-analyze mcp", () => {
  let client: Client
  let dir: string

  beforeAll(async () => {
    client = await connect()
    dir = mkdtempSync(join(tmpdir(), "effect-analyze-mcp-"))
    writeFileSync(
      join(dir, "send.ts"),
      `import { Effect, Ref } from "effect";
declare const busy: Ref.Ref<boolean>;
declare const upload: Effect.Effect<void, Error>;
export const send = Effect.gen(function* () {
  yield* Ref.set(busy, true);
  yield* upload;
  yield* Ref.set(busy, false);
});
`
    )
  })

  afterAll(async () => {
    await client.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it("speaks MCP ${MCP_PROTOCOL_VERSION} to a client pinned to it", async () => {
    // The protocol era is chosen by the entry (stdio or HTTP), not by McpServer, so this
    // drives the factory through the HTTP handler with the client's fetch routed straight in.
    const handler = sdk.createMcpHandler(createServerFactory(sdk, z, "0.0.0-test"))
    const pinned = new Client(
      { name: "effect-analyzer-tests", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: MCP_PROTOCOL_VERSION } } }
    )
    await pinned.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: (url, init) => handler.fetch(new Request(url, init))
      })
    )
    expect(pinned.getProtocolEra()).toBe("modern")
    expect((await pinned.listTools()).tools).toHaveLength(5)
    await pinned.close()
  })

  it("lists five read-only tools", async () => {
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual(["analyze", "explain_rule", "lint", "ref_map", "review"])
    for (const tool of tools) expect(tool.annotations?.readOnlyHint).toBe(true)
  })

  it("renders a file's programs with the CLI's own analysis", async () => {
    const result = await client.callTool({
      name: "analyze",
      arguments: { path: join(dir, "send.ts"), format: "mermaid-railway" }
    })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain("flowchart LR")
  })

  it("answers a directory passed to analyze with an error naming the tools that take one", async () => {
    const result = await client.callTool({ name: "analyze", arguments: { path: dir } })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain("lint or ref_map")
  })

  it("lints a directory and reports the stuck flag", async () => {
    const result = await client.callTool({ name: "lint", arguments: { path: dir } })
    const { findings } = JSON.parse(textOf(result)) as { findings: Array<{ rule: string }> }
    expect(findings.map((f) => f.rule)).toContain("ref-flag-not-restored")
  })

  it("maps the Refs under a path", async () => {
    const result = await client.callTool({ name: "ref_map", arguments: { path: dir, format: "json" } })
    const map = JSON.parse(textOf(result)) as { refs: Array<{ name: string; writes: Array<unknown> }> }
    expect(map.refs.map((r) => [r.name, r.writes.length])).toEqual([["busy", 2]])
  })

  it("explains a rule and rejects an unknown one", async () => {
    expect(textOf(await client.callTool({ name: "explain_rule", arguments: { code: "ref-check-then-act" } })))
      .toContain("ref-check-then-act")
    expect((await client.callTool({ name: "explain_rule", arguments: { code: "no-such-rule" } })).isError).toBe(true)
  })

  it("publishes the effect-analyze skill as resources and over skills/list and skills/get", async () => {
    const uri = "skill://effect-analyze/SKILL.md"
    const read = await client.readResource({ uri })
    expect(read.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" })

    const list = await client.request(
      { method: "skills/list", params: {} } as never,
      z.looseObject({ skills: z.array(z.looseObject({ uri: z.string() })) })
    )
    expect(list.skills.map((s) => s.uri)).toEqual([uri])

    const got = await client.request(
      { method: "skills/get", params: { uri } } as never,
      z.looseObject({ skill: z.looseObject({ uri: z.string(), resources: z.array(z.unknown()) }) })
    )
    expect(got.skill.uri).toBe(uri)
    expect(got.skill.resources.length).toBe(SKILL_CATALOG[0]!.files.length)

    await expect(
      client.request({ method: "skills/get", params: { uri: "skill://made-up/SKILL.md" } } as never, z.looseObject({}))
    ).rejects.toThrow()
  })
})

describe("published skills", () => {
  it("match the repository skills/ they were generated from", () => {
    // Run `pnpm sync:skills` when this fails after editing a published skill.
    expect(SKILL_CATALOG).toEqual(buildCatalog())
  })

  it("list every file with its digest and size, under the skill's URI", () => {
    for (const skill of SKILL_CATALOG) {
      const entry = skillEntry(skill)
      expect(entry.uri).toBe(`skill://${skill.frontmatter.name}/SKILL.md`)
      for (const file of skill.files) {
        const bytes = Buffer.from(file.text, "utf8")
        expect(file.size).toBe(bytes.length)
        expect(file.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`)
      }
    }
  })

  it("finds a skill only by the URI of its SKILL.md", () => {
    const [first] = SKILL_CATALOG
    expect(findSkill(skillFileUri(first!, "SKILL.md"))).toBe(first)
    expect(findSkill(`skill://${first!.name}`)).toBeUndefined()
  })
})
