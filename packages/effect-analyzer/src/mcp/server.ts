/**
 * `effect-analyze mcp`: an MCP server over stdio for coding agents.
 *
 * Read-only tools wrap the analyzer's own entry points (the CLI's analysis,
 * `review`, the source linter, the Ref map, the rule registry), and the
 * `effect-analyze` skill ships over the Skills extension, so an agent gets
 * the tools and the guidance for them from one install.
 *
 * The SDK and zod are optional dependencies, required here on first use: the
 * CLI bundle must not import them where they are not installed.
 */

import type * as McpServerModule from "@modelcontextprotocol/server"
import type * as StdioModule from "@modelcontextprotocol/server/stdio"
import { Effect } from "effect"
import { stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import type * as ZodModule from "zod"
import { runAnalysis } from "../cli-mode-analysis"
import { parseArgs } from "../cli-options"
import { runSourceLintScan, walk } from "../lint-session"
import { buildReview, renderReviewMarkdown } from "../pr-review"
import { buildRefMapFromPaths, renderRefMapJson, renderRefMapMarkdown } from "../ref-map"
import { explainRule } from "../rule-registry"
import {
  findSkill,
  SKILL_CATALOG,
  skillEntry,
  skillFileMimeType,
  skillFileUri,
  SKILLS_CACHE_HINT,
  SKILLS_EXTENSION
} from "./skills"

type Sdk = typeof McpServerModule
type Z = typeof ZodModule.z

/** The revision this server speaks. */
export const MCP_PROTOCOL_VERSION = "2026-07-28"

const SERVER_NAME = "effect-analyzer"

/** Every tool reads source and writes nothing. */
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const

/** The tool catalog is fixed for a build and the same for every caller. */
const CATALOG_CACHE_HINT = { ttlMs: 300_000, cacheScope: "public" } as const

/** `-32602`, as `resources/read` answers a URI it does not serve. */
const INVALID_PARAMS = -32_602

export const ANALYZE_FORMATS = [
  "auto",
  "summary",
  "explain",
  "json",
  "mermaid",
  "mermaid-railway",
  "mermaid-errors",
  "mermaid-services",
  "mermaid-decisions",
  "mermaid-concurrency",
  "mermaid-retry"
] as const

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] })
const failure = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true })
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

/** Paths resolve against the directory the client started the server in. */
const resolvePath = (path: string): string => resolve(process.cwd(), path)

const registerTools = (server: McpServerModule.McpServer, z: Z): void => {
  server.registerTool(
    "analyze",
    {
      description:
        "Analyze one TypeScript file's Effect programs and render them: summary (one row per program), explain (plain-language walk), json (the IR), or a Mermaid diagram (railway: happy path and error exits with finalizer branches; errors; services; decisions; concurrency; retry). auto picks the clearest views. program selects one program by name. Writes nothing.",
      annotations: READ_ONLY,
      inputSchema: z.object({
        path: z.string().min(1),
        format: z.enum(ANALYZE_FORMATS).default("auto"),
        program: z.string().min(1).optional()
      })
    },
    async (input: { path: string; format: (typeof ANALYZE_FORMATS)[number]; program?: string | undefined }) => {
      const path = resolvePath(input.path)
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile()) return failure(`Not a file: ${input.path}. Use lint or ref_map for a directory.`)
      const { options, errors } = parseArgs([
        path,
        "--format",
        input.format,
        "--no-colocate",
        "--quiet",
        "--no-tsgo",
        "--no-color",
        ...(input.program === undefined ? [] : ["--program", input.program])
      ])
      if (errors.length > 0) return failure(errors.join("\n"))
      const chunks: Array<string> = []
      const exit = await Effect.runPromiseExit(runAnalysis(path, options, (rendered) =>
        Effect.sync(() => {
          chunks.push(rendered)
        })))
      return exit._tag === "Success"
        ? text(chunks.join("\n\n") || "No Effect programs found.")
        : failure(String(exit.cause))
    }
  )

  server.registerTool(
    "review",
    {
      description:
        "Review the Effect programs a git change touched: structural diff per program against base, regressions, new lint findings, railway diagrams, state leads (each Ref the change reads or writes, with its writers and readers across the repository), and a merge-risk verdict. head omitted means the working tree. Runs in the server's working directory.",
      annotations: READ_ONLY,
      inputSchema: z.object({
        base: z.string().min(1).default("HEAD"),
        head: z.string().min(1).optional(),
        paths: z.array(z.string().min(1)).optional(),
        includeTests: z.boolean().default(false),
        format: z.enum(["markdown", "json"]).default("markdown")
      })
    },
    async (input: {
      base: string
      head?: string | undefined
      paths?: ReadonlyArray<string> | undefined
      includeTests: boolean
      format: "markdown" | "json"
    }) => {
      const exit = await Effect.runPromiseExit(buildReview({
        base: input.base,
        head: input.head,
        paths: input.paths,
        includeTests: input.includeTests,
        cwd: process.cwd()
      }))
      if (exit._tag === "Failure") return failure(String(exit.cause))
      return text(input.format === "json" ? JSON.stringify(exit.value, null, 2) : renderReviewMarkdown(exit.value))
    }
  )

  server.registerTool(
    "lint",
    {
      description:
        "Run the analyzer's source rules over a file or directory and return the findings as JSON, each with rule, severity, file, line, message and suggestion. typeAware also runs the Effect language service, which is slower.",
      annotations: READ_ONLY,
      inputSchema: z.object({ path: z.string().min(1).default("."), typeAware: z.boolean().default(false) })
    },
    async (input: { path: string; typeAware: boolean }) => {
      try {
        const scan = await runSourceLintScan(resolvePath(input.path), { autoTsgo: input.typeAware })
        return text(JSON.stringify({ filesScanned: scan.filesScanned, findings: scan.findings }, null, 2))
      } catch (error) {
        return failure(messageOf(error))
      }
    }
  )

  server.registerTool(
    "ref_map",
    {
      description:
        "Map every Ref, SynchronizedRef and SubscriptionRef under a path with the functions that read and write it, keyed by declaration, and list each writer that skips a companion call (a publish, a scope close) every other writer makes.",
      annotations: READ_ONLY,
      inputSchema: z.object({
        path: z.string().min(1).default("."),
        format: z.enum(["markdown", "json"]).default("markdown")
      })
    },
    async (input: { path: string; format: "markdown" | "json" }) => {
      try {
        const map = buildRefMapFromPaths(await walk(resolvePath(input.path)), process.cwd())
        return text(input.format === "json" ? renderRefMapJson(map, true) : renderRefMapMarkdown(map))
      } catch (error) {
        return failure(messageOf(error))
      }
    }
  )

  server.registerTool(
    "explain_rule",
    {
      description:
        "Explain one analyzer rule by code (for example ref-flag-not-restored): severity, what it flags, why, and a bad/good example.",
      annotations: READ_ONLY,
      inputSchema: z.object({ code: z.string().min(1) })
    },
    async (input: { code: string }) => {
      const rule = explainRule(input.code)
      return rule === undefined ? failure(`No rule named ${input.code}`) : text(JSON.stringify(rule, null, 2))
    }
  )
}

/** Each skill file as a `skill://` resource, plus the extension's `skills/list` and `skills/get`. */
const registerSkills = (server: McpServerModule.McpServer, sdk: Sdk, z: Z): void => {
  for (const skill of SKILL_CATALOG) {
    for (const file of skill.files) {
      const uri = skillFileUri(skill, file.path)
      const mimeType = skillFileMimeType(file.path)
      server.registerResource(
        file.path === "SKILL.md" ? skill.name : `${skill.name}/${file.path}`,
        uri,
        file.path === "SKILL.md" ? { description: skill.frontmatter.description, mimeType } : { mimeType },
        async () => ({ contents: [{ uri, mimeType, text: file.text }] })
      )
    }
  }
  // The SDK has no Skills API: both methods are request handlers on the underlying Server.
  server.server.setRequestHandler(
    "skills/list",
    { params: z.looseObject({ cursor: z.string().optional() }), result: z.looseObject({}) },
    async () => ({ skills: SKILL_CATALOG.map(skillEntry), ...SKILLS_CACHE_HINT })
  )
  server.server.setRequestHandler(
    "skills/get",
    { params: z.looseObject({ uri: z.string() }), result: z.looseObject({}) },
    async (params: { uri: string }) => {
      const skill = findSkill(params.uri)
      if (!skill) throw new sdk.ProtocolError(INVALID_PARAMS, `No skill at ${params.uri}`)
      return { skill: skillEntry(skill), ...SKILLS_CACHE_HINT }
    }
  )
}

/** A factory for server instances: stdio calls it once per connection. */
export const createServerFactory = (sdk: Sdk, z: Z, version: string): McpServerModule.McpServerFactory => () => {
  const server = new sdk.McpServer(
    { name: SERVER_NAME, version },
    {
      capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXTENSION]: {} } },
      cacheHints: { "tools/list": CATALOG_CACHE_HINT, "resources/list": CATALOG_CACHE_HINT }
    }
  )
  registerTools(server, z)
  registerSkills(server, sdk, z)
  return server
}

const loadSdk = (): { sdk: Sdk; stdio: typeof StdioModule; z: Z } => {
  const require = createRequire(import.meta.url)
  try {
    return {
      sdk: require("@modelcontextprotocol/server") as Sdk,
      stdio: require("@modelcontextprotocol/server/stdio") as typeof StdioModule,
      z: (require("zod") as typeof ZodModule).z
    }
  } catch (cause) {
    throw new Error(
      "effect-analyze mcp needs @modelcontextprotocol/server and zod, which install with effect-analyzer unless optional dependencies are skipped.\nInstall them with: npm install @modelcontextprotocol/server zod",
      { cause }
    )
  }
}

/** Serves MCP on stdin/stdout until the client disconnects. */
export const startMcpServer = async (version: string): Promise<void> => {
  const { sdk, stdio, z } = loadSdk()
  // oxlint-disable-next-line eslint/no-console -- stdout carries the protocol, so anything the analyzer logs goes to stderr
  Object.assign(console, { log: console.error, info: console.error })
  const handle = stdio.serveStdio(createServerFactory(sdk, z, version), {
    onerror: (error) => process.stderr.write(`[effect-analyze mcp] ${error.message}\n`)
  })
  process.stderr.write(`effect-analyze mcp running on stdio (MCP ${MCP_PROTOCOL_VERSION})\n`)
  await Effect.runPromise(Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void)
    process.stdin.once("end", done)
    process.stdin.once("close", done)
  }))
  await handle.close()
}
