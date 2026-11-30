/**
 * `parseArgs` is the whole CLI surface and was only ever exercised through
 * subprocess CLI tests, which cover a handful of flags and hide the rest. The
 * tables below are deliberately exhaustive: a flag that is not listed here is
 * a flag nothing checks.
 */
import { afterEach, describe, expect, it, vi } from "vitest"
import { type CLIOptions, parseArgs } from "./cli-options"

const opts = (...args: ReadonlyArray<string>) => parseArgs(args).options
// Lazy: computed at import time, a mutant that guts `parseArgs` would break the
// module instead of failing a test, and mutation testing would score it as survived.
const defaults = () => opts()

/**
 * Each row is the argv that should end with the flag under test. Asserting the
 * prefix as well means a row works whether the flag flips the default (`-c`)
 * or reverses an earlier flag (`--test --no-test`).
 */
type Row = readonly [argv: ReadonlyArray<string>, key: keyof CLIOptions]

const TURNS_ON: ReadonlyArray<Row> = [
  [["--colocate"], "colocate"],
  [["--no-colocate"], "noColocate"],
  [["--watch"], "watch"],
  [["-w"], "watch"],
  [["--migration"], "migration"],
  [["-m"], "migration"],
  [["--cache"], "cache"],
  [["--coverage-audit"], "coverageAudit"],
  [["--show-suspicious-zeros"], "showSuspiciousZeros"],
  [["--show-top-unknown"], "showTopUnknown"],
  [["--show-top-unknown-reasons"], "showTopUnknownReasons"],
  [["--show-by-folder"], "showOkZeroFailByFolder"],
  [["--per-file-timing"], "perFileTiming"],
  [["--coverage-json"], "coverageJson"],
  [["--open"], "open"],
  [["--json-summary"], "jsonSummary"],
  [["--quiet"], "quiet"],
  [["-q"], "quiet"],
  [["--ascii"], "ascii"],
  [["--quality"], "quality"],
  [["--assert-diagram-fidelity"], "assertDiagramFidelity"],
  [["--style-guide"], "styleGuide"],
  [["--diff"], "diff"],
  [["--regression"], "regression"],
  [["--include-trivial"], "includeTrivial"],
  [["--entry-points"], "entryPoints"],
  [["--config-leaks"], "configLeaks"],
  [["--cli-commands"], "cliCommands"],
  [["--list-rules"], "listRules"],
  [["--index-rules"], "indexRules"],
  [["--lint-source"], "lintSource"],
  [["--sarif"], "sarif"],
  [["--fail-on-new"], "failOnNew"],
  [["--require-suppression-reason"], "requireSuppressionReason"],
  [["--fail-on-stale-suppressions"], "failOnStaleSuppressions"],
  [["--service-cycles"], "serviceCycles"],
  [["--scorecard"], "scorecard"],
  [["--agent-report"], "agentReport"],
  [["--error-channel"], "errorChannel"],
  [["--service-health"], "serviceHealth"],
  [["--ref-map"], "refMap"],
  [["--performance"], "performance"],
  [["--coupling"], "coupling"],
  [["--coupling-transitive"], "couplingTransitive"],
  [["--test"], "test"],
  [["--test-overwrite"], "testOverwrite"],
  [["--improve"], "improve"],
  [["--improve-dry-run"], "improve"],
  [["--compact", "--pretty"], "pretty"],
  [["--no-service-map", "--service-map"], "serviceMap"],
  [["--improve", "--improve-dry-run"], "improveDryRun"]
]

const TURNS_OFF: ReadonlyArray<Row> = [
  [["--compact"], "pretty"],
  [["-c"], "pretty"],
  [["--no-metadata"], "includeMetadata"],
  [["--no-colocate-enhanced"], "colocateEnhanced"],
  [["--no-color"], "color"],
  [["--no-service-map"], "serviceMap"],
  [["--test", "--no-test"], "test"],
  [["--style-guide", "--no-style-guide"], "styleGuide"],
  [["--coverage-audit", "--no-show-top-unknown"], "showTopUnknown"],
  [["--coverage-audit", "--no-show-top-unknown-reasons"], "showTopUnknownReasons"],
  [["--improve-dry-run", "--improve"], "improveDryRun"]
]

/** argv, the option it sets, and the value it should end up with. */
type ValueRow = readonly [argv: ReadonlyArray<string>, key: keyof CLIOptions, value: unknown]

const SETS_VALUE: ReadonlyArray<ValueRow> = [
  [["--export", "Transfer"], "openapiExport", "Transfer"],
  [["--output", "out.md"], "output", "out.md"],
  [["-o", "out.md"], "output", "out.md"],
  [["--tsconfig", "a/tsconfig.json"], "tsconfig", "a/tsconfig.json"],
  [["--tsconfig=a/tsconfig.json"], "tsconfig", "a/tsconfig.json"],
  [["--colocate-suffix", "notes"], "colocateSuffix", "notes"],
  [["--colocate-suffix=notes"], "colocateSuffix", "notes"],
  [["--known-effect-internals-root", "/effect"], "knownEffectInternalsRoot", "/effect"],
  [["--quality-eslint", "report.json"], "qualityEslint", "report.json"],
  [["--quality-eslint=report.json"], "qualityEslint", "report.json"],
  [["--search-rules", "retry"], "searchRules", "retry"],
  [["--search-rules=retry"], "searchRules", "retry"],
  [["--explain-rule", "EA001"], "explainRule", "EA001"],
  [["--explain-rule=EA001"], "explainRule", "EA001"],
  [["--export-session", "a.json"], "exportSession", "a.json"],
  [["--export-session=a.json"], "exportSession", "a.json"],
  [["--import-session", "a.json"], "importSession", "a.json"],
  [["--import-session=a.json"], "importSession", "a.json"],
  [["--baseline", "base.json"], "baseline", "base.json"],
  [["--baseline=base.json"], "baseline", "base.json"],
  [["--bundle-output", "bundle"], "bundleOutput", "bundle"],
  [["--bundle-output=bundle"], "bundleOutput", "bundle"],
  [["--tsgo=custom.json"], "tsgoProject", "custom.json"],
  [["--exclude-from-suspicious-zero", "gen"], "excludeFromSuspiciousZeros", ["gen"]],
  [["--improve-rule", "EA001"], "improveRules", ["EA001"]],
  [["--improve-exclude-rule", "EA002"], "improveExcludeRules", ["EA002"]],
  [["--min-meaningful-nodes", "3"], "minMeaningfulNodes", 3],
  [["--min-coverage", "80"], "minCoverage", 80],
  [["--max-audit-failed-files", "5"], "maxAuditFailedFiles", 5],
  [["--max-audit-suspicious-zeros", "7"], "maxAuditSuspiciousZeros", 7],
  [["--min-audit-effect-adoption", "60"], "minAuditEffectAdoption", 0.6],
  [["--min-audit-source-resolution", "90"], "minAuditSourceResolution", 0.9],
  [["--max-files", "10"], "maxFiles", 10],
  [["--max-files=10"], "maxFiles", 10],
  [["--cursor", "4"], "cursor", 4],
  [["--cursor=4"], "cursor", 4],
  [["--improve-max-fixes", "2"], "improveMaxFixes", 2],
  // The inclusive ends of every range, so `>= 0` cannot quietly become `> 0`
  // nor `<= 100` become `< 100`.
  [["--min-meaningful-nodes", "0"], "minMeaningfulNodes", 0],
  [["--min-coverage", "0"], "minCoverage", 0],
  [["--min-coverage", "100"], "minCoverage", 100],
  [["--max-audit-failed-files", "0"], "maxAuditFailedFiles", 0],
  [["--max-audit-suspicious-zeros", "0"], "maxAuditSuspiciousZeros", 0],
  [["--min-audit-effect-adoption", "0"], "minAuditEffectAdoption", 0],
  [["--min-audit-effect-adoption", "100"], "minAuditEffectAdoption", 1],
  [["--min-audit-source-resolution", "0"], "minAuditSourceResolution", 0],
  [["--min-audit-source-resolution", "100"], "minAuditSourceResolution", 1]
]

/** A value the parser must reject, leaving the option at its default. */
const REJECTS: ReadonlyArray<readonly [argv: ReadonlyArray<string>, key: keyof CLIOptions]> = [
  [["--format", "not-a-format"], "format"],
  [["--direction", "sideways"], "direction"],
  [["--detail", "loud"], "detail"],
  [["--profile", "lax"], "profile"],
  [["--profile=lax"], "profile"],
  [["--improve-min-priority", "P9"], "improveMinPriority"],
  [["--colocate-suffix", ""], "colocateSuffix"],
  [["--min-meaningful-nodes", "-1"], "minMeaningfulNodes"],
  [["--min-meaningful-nodes", "abc"], "minMeaningfulNodes"],
  [["--min-coverage", "101"], "minCoverage"],
  [["--min-coverage", "-1"], "minCoverage"],
  [["--max-audit-failed-files", "-1"], "maxAuditFailedFiles"],
  [["--max-audit-suspicious-zeros", "-1"], "maxAuditSuspiciousZeros"],
  [["--min-audit-effect-adoption", "101"], "minAuditEffectAdoption"],
  [["--min-audit-effect-adoption", "-1"], "minAuditEffectAdoption"],
  [["--min-audit-source-resolution", "101"], "minAuditSourceResolution"],
  [["--min-audit-source-resolution", "-1"], "minAuditSourceResolution"],
  [["--max-files", "0"], "maxFiles"],
  [["--max-files=0"], "maxFiles"],
  [["--cursor", "-1"], "cursor"],
  [["--cursor=-1"], "cursor"],
  [["--improve-max-fixes", "0"], "improveMaxFixes"],
  [["--improve-rule", ""], "improveRules"],
  [["--improve-exclude-rule", ""], "improveExcludeRules"]
]

const FORMATS: ReadonlyArray<CLIOptions["format"]> = [
  "auto",
  "json",
  "mermaid",
  "mermaid-paths",
  "mermaid-enhanced",
  "mermaid-railway",
  "mermaid-services",
  "mermaid-errors",
  "mermaid-decisions",
  "mermaid-causes",
  "mermaid-concurrency",
  "mermaid-timeline",
  "mermaid-layers",
  "mermaid-retry",
  "mermaid-testability",
  "mermaid-dataflow",
  "mermaid-statechart",
  "svg-statechart",
  "statechart-html",
  "xstate-config",
  "machine-json",
  "statechart-coverage",
  "stats",
  "migration",
  "showcase",
  "explain",
  "summary",
  "architecture",
  "matrix",
  "api-docs",
  "openapi-paths",
  "json-schema",
  "openapi-runtime"
]

describe("parseArgs", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe.each([
    ["on", TURNS_ON, false, true] as const,
    ["off", TURNS_OFF, true, false] as const
  ])("turns %s", (_label, rows, before, after) => {
    it.each(rows)("%s -> %s", (argv, key) => {
      expect(opts(...argv.slice(0, -1))[key]).toBe(before)
      expect(opts(...argv)[key]).toBe(after)
    })
  })

  it.each(SETS_VALUE)("%s sets %s", (argv, key, value) => {
    expect(defaults()[key]).not.toEqual(value)
    expect(opts(...argv)[key]).toEqual(value)
  })

  it.each([["--cursor", "0"], ["--cursor=0"]])("%s is accepted (the range is inclusive)", (...argv) => {
    expect(opts("--cursor", "4", ...argv).cursor).toBe(0)
  })

  it.each(REJECTS)("%s leaves %s at its default", (argv, key) => {
    expect(opts(...argv)[key]).toEqual(defaults()[key])
  })

  it.each(FORMATS)("--format %s is accepted", (format) => {
    expect(opts("--format", format).format).toBe(format)
    expect(opts("-f", format).format).toBe(format)
  })

  it("leaves direction unset without --direction, so each format keeps its default", () => {
    expect(opts().direction).toBeUndefined()
  })

  it.each(["TB", "LR", "BT", "RL"] as const)("--direction %s is accepted", (direction) => {
    expect(opts("--direction", direction).direction).toBe(direction)
    expect(opts("-d", direction).direction).toBe(direction)
  })

  it.each(["compact", "standard", "verbose"] as const)("--detail %s is accepted", (detail) => {
    expect(opts("--detail", detail).detail).toBe(detail)
  })

  it.each(["strict", "ci", "migration", "docs"] as const)("--profile %s is accepted", (profile) => {
    expect(opts("--profile", profile).profile).toBe(profile)
    expect(opts(`--profile=${profile}`).profile).toBe(profile)
  })

  it.each(["P0", "P1", "P2", "P3"] as const)(
    "--improve-min-priority %s is accepted",
    (priority) => {
      expect(opts("--improve-min-priority", priority).improveMinPriority).toBe(priority)
    }
  )

  it.each(["vitest", "jest", "mocha"] as const)("--test-runner %s is accepted", (runner) => {
    expect(opts("--test-runner", runner).testRunner).toBe(runner)
    expect(opts(`--test-runner=${runner}`).testRunner).toBe(runner)
  })

  it.each(
    [
      ["--exclude-from-suspicious-zero", "excludeFromSuspiciousZeros"],
      ["--improve-rule", "improveRules"],
      ["--improve-exclude-rule", "improveExcludeRules"],
      ["--min-meaningful-nodes", "minMeaningfulNodes"],
      ["--min-coverage", "minCoverage"],
      ["--max-files", "maxFiles"],
      ["--cursor", "cursor"],
      ["--improve-max-fixes", "improveMaxFixes"],
      ["--test-runner", "testRunner"],
      ["--max-audit-failed-files", "maxAuditFailedFiles"],
      ["--max-audit-suspicious-zeros", "maxAuditSuspiciousZeros"],
      ["--min-audit-effect-adoption", "minAuditEffectAdoption"],
      ["--min-audit-source-resolution", "minAuditSourceResolution"]
    ] as const
  )("%s at the end of argv leaves %s alone", (flag, key) => {
    expect(opts(flag)[key]).toEqual(defaults()[key])
  })

  describe("positional arguments", () => {
    it("takes the first non-flag argument as the path", () => {
      expect(parseArgs(["src/a.ts", "src/b.ts"]).pathArg).toBe("src/a.ts")
    })

    it("does not treat a flag value as the path", () => {
      expect(parseArgs(["--output", "out.md"]).pathArg).toBeUndefined()
    })

    it("collects positionals as diff sources only in diff mode", () => {
      expect(parseArgs(["--diff", "HEAD:a.ts", "a.ts"]).options.diffSources).toEqual([
        "HEAD:a.ts",
        "a.ts"
      ])
      expect(parseArgs(["HEAD:a.ts", "a.ts"]).options.diffSources).toEqual([])
    })
  })

  describe("unknown flags", () => {
    it("refuses an unrecognized flag instead of analyzing with the defaults", () => {
      expect(parseArgs(["--nope"]).errors).toEqual([
        "Unknown option: --nope. See --help for the flag list."
      ])
    })

    it("still accepts a known flag", () => {
      expect(parseArgs(["--quiet"]).errors).toEqual([])
    })
  })

  describe("--extensions and --max-depth", () => {
    it("normalizes a comma-separated extension list", () => {
      expect(opts("--extensions", "ts,.tsx, js").extensions).toEqual([".ts", ".tsx", ".js"])
      expect(opts("--extensions=mts").extensions).toEqual([".mts"])
    })

    it("leaves both unset by default, so discovery keeps its own defaults", () => {
      expect(opts().extensions).toBeUndefined()
      expect(opts().maxDepth).toBeUndefined()
    })

    it("rejects an empty list and a depth that cannot walk anything", () => {
      expect(parseArgs(["src", "--extensions", ","]).errors).toHaveLength(1)
      expect(parseArgs(["src", "--max-depth", "0"]).errors).toHaveLength(1)
      expect(parseArgs(["src", "--max-depth", "deep"]).errors).toHaveLength(1)
    })

    it("accepts a depth of one, meaning the directory itself", () => {
      expect(opts("--max-depth", "1").maxDepth).toBe(1)
    })
  })

  describe("--tsgo", () => {
    it("defaults to tsconfig.json", () => {
      expect(opts("--tsgo").tsgoProject).toBe("tsconfig.json")
      expect(opts().tsgo).toBe(true)
      expect(opts("--no-tsgo").tsgo).toBe(false)
    })

    it("consumes a following path only once a path argument has been seen", () => {
      expect(parseArgs(["src", "--tsgo", "custom.json"])).toEqual({
        pathArg: "src",
        pathArgs: ["src"],
        options: expect.objectContaining({ tsgoProject: "custom.json" }),
        errors: []
      })
      // No path yet, so `other.ts` stays the path argument rather than the project.
      expect(parseArgs(["--tsgo", "other.ts"])).toEqual({
        pathArg: "other.ts",
        pathArgs: ["other.ts"],
        options: expect.objectContaining({ tsgoProject: "tsconfig.json" }),
        errors: []
      })
    })
  })

  describe("--coupling-priority", () => {
    it("parses pairs in both argument forms", () => {
      const expected = { "critical-fanin": "P0", "high-fanin": "P1" }
      expect(opts("--coupling-priority", "critical-fanin=P0,high-fanin=P1").couplingPriority)
        .toEqual(expected)
      expect(opts("--coupling-priority=critical-fanin=P0,high-fanin=P1").couplingPriority)
        .toEqual(expected)
    })

    it("ignores trailing separators, blank entries and surrounding whitespace", () => {
      expect(opts("--coupling-priority", " high-fanout = P2 ,").couplingPriority).toEqual({
        "high-fanout": "P2"
      })
      expect(
        opts("--coupling-priority", "critical-fanin=P0, ,high-fanin=P1").couplingPriority
      ).toEqual({ "critical-fanin": "P0", "high-fanin": "P1" })
    })

    it.each(["critical-fanin", "high-fanin", "high-fanout", "hub-without-annotation"] as const)(
      "accepts the %s issue type",
      (type) => {
        expect(opts("--coupling-priority", `${type}=P3`).couplingPriority).toEqual({ [type]: "P3" })
      }
    )

    const failing = () => {
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit")
      })
      const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
      return { exit, error }
    }

    it("exits asking for a value when the flag has none", () => {
      const raw = ""
      const { exit, error } = failing()
      expect(() => opts("--coupling-priority", raw)).toThrow("exit")
      expect(exit).toHaveBeenCalledWith(2)
      expect(error.mock.calls.at(0)?.at(0)).toContain("requires a value")
    })

    it.each([
      [" ", "only whitespace"],
      ["critical-fanin", "a pair with no ="],
      ["not-a-type=P0", "an unknown issue type"],
      ["critical-fanin=P9", "an unknown priority"],
      [",", "no pairs at all"]
    ])("exits reporting the bad value on %s (%s)", (raw) => {
      const { exit, error } = failing()
      expect(() => opts("--coupling-priority", raw)).toThrow("exit")
      expect(exit).toHaveBeenCalledWith(2)
      expect(error.mock.calls.at(0)?.at(0)).toContain(`invalid value "${raw}"`)
    })
  })

  describe("--test-runner", () => {
    it("trims the value of the = form", () => {
      expect(opts("--test-runner=  jest  ").testRunner).toBe("jest")
    })

    // Was `process.exit(1)` from inside the parser. It now reports through the
    // same channel as every other bad enum value, so the caller decides.
    it.each([
      ["--test-runner", "gradle"],
      ["--test-runner=gradle"]
    ])("reports the unknown runner without exiting (%s)", (...argv) => {
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit")
      })
      const { errors, options } = parseArgs(argv)
      expect(exit).not.toHaveBeenCalled()
      expect(errors).toEqual([
        "Unknown value for --test-runner: gradle. Accepted: vitest, jest, mocha."
      ])
      expect(options.testRunner).toBe("vitest")
    })
  })

  describe("--help", () => {
    it.each(["--help", "-h"])("prints help and exits cleanly (%s)", (flag) => {
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("exit")
      })
      const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true)
      expect(() => opts(flag)).toThrow("exit")
      expect(exit).toHaveBeenCalledWith(0)
      expect(write).toHaveBeenCalled()
    })
  })

  describe("derived defaults", () => {
    it("--migration forces the migration format and keeps --format as its output", () => {
      expect(opts("--migration").format).toBe("migration")
      expect(opts("--migration").migrationOutput).toBe("text")
      expect(opts("--format", "json", "--migration").format).toBe("migration")
      expect(opts("--format", "json", "--migration").migrationOutput).toBe("json")
      expect(opts("-m", "--format", "markdown").migrationOutput).toBe("markdown")
    })

    it("accepts --format markdown only with --migration", () => {
      expect(parseArgs(["--format", "markdown"]).errors).toEqual([
        "--format markdown is only accepted with --migration."
      ])
      expect(parseArgs(["--format", "markdown", "--migration"]).errors).toEqual([])
    })

    it("--program selects one program by name", () => {
      expect(defaults().program).toBeUndefined()
      expect(opts("--program", "transfer").program).toBe("transfer")
      expect(opts("--program=transfer").program).toBe("transfer")
      expect(parseArgs(["--program"]).errors).toEqual([
        "Missing value for --program. See --help for accepted values."
      ])
    })

    it("--enable-rule opts into rules that are off by default", () => {
      expect(defaults().enableRules).toEqual([])
      expect(opts("--enable-rule", "barrel-import-from-effect").enableRules).toEqual([
        "barrel-import-from-effect"
      ])
      expect(parseArgs(["--enable-rule", "nope"]).errors).toEqual([
        "Unknown value for --enable-rule: nope. Accepted: barrel-import-from-effect."
      ])
    })

    it("turns the style guide on for mermaid-paths unless it was refused", () => {
      expect(opts("--format", "mermaid-paths").styleGuide).toBe(true)
      expect(opts("--format", "mermaid-paths", "--no-style-guide").styleGuide).toBe(false)
    })

    it("shows top unknowns under --coverage-audit unless quiet", () => {
      const audit = opts("--coverage-audit")
      expect(audit.showTopUnknown).toBe(true)
      expect(audit.showTopUnknownReasons).toBe(true)

      const quiet = opts("--coverage-audit", "--quiet")
      expect(quiet.showTopUnknown).toBe(false)
      expect(quiet.showTopUnknownReasons).toBe(false)
    })

    it("leaves the improve rule lists undefined when none were given", () => {
      expect(defaults().improveRules).toBeUndefined()
      expect(defaults().improveExcludeRules).toBeUndefined()
    })

    it("accumulates repeated list flags", () => {
      expect(opts("--improve-rule", "A", "--improve-rule", "B").improveRules).toEqual(["A", "B"])
      expect(
        opts("--exclude-from-suspicious-zero", "a", "--exclude-from-suspicious-zero", "b")
          .excludeFromSuspiciousZeros
      ).toEqual(["a", "b"])
    })
  })

  describe("defaults", () => {
    it("parses an empty argv into the documented defaults", () => {
      expect(parseArgs([])).toEqual({
        pathArg: undefined,
        pathArgs: [],
        options: expect.objectContaining({
          format: "auto",
          pretty: true,
          includeMetadata: true,
          direction: undefined,
          detail: undefined,
          colocateSuffix: "effect-analysis",
          colocateEnhanced: true,
          serviceMap: true,
          color: true,
          cursor: 0,
          testRunner: "vitest",
          improveDryRun: true,
          diffSources: []
        }),
        errors: []
      })
    })

    it("ignores an unknown flag rather than failing", () => {
      expect(opts("--not-a-flag")).toEqual(defaults())
    })
  })
})
