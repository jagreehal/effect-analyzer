/**
 * `review` lists the Refs a change touched, with every writer and reader of a
 * Ref of that name in the repository, so a reviewer can check the exits and
 * sibling writers the diff does not show.
 */
import { Effect } from "effect"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildReview, renderReviewMarkdown } from "./pr-review"

const STATE = `
import { Effect, Ref } from "effect";
export const busy = Effect.runSync(Ref.make(false));
export const reset = Ref.set(busy, false);
export const off = busy.pipe(Ref.set(false));
// export const old = Ref.set(busy, true);
export const doc = "call Ref.set(busy, true) to start";
`

const BEFORE = `
import { Effect, Ref } from "effect";
import { busy } from "./state";
declare const upload: Effect.Effect<void>;
export const send = Effect.gen(function* () {
  yield* upload;
});
`

const AFTER = `
import { Effect, Ref } from "effect";
import { busy } from "./state";
declare const upload: Effect.Effect<void, Error>;
export const send = Effect.gen(function* () {
  yield* Ref.set(busy, true);
  yield* upload;
  yield* Ref.set(busy, false);
});
`

const gitIn = (cwd: string, ...args: Array<string>) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.com", ...args], { cwd, encoding: "utf8" })
  expect(r.status, r.stderr).toBe(0)
}

describe("review state leads", () => {
  it("lists a touched Ref with its repo-wide writers and the rule hint", async () => {
    const root = mkdtempSync(join(tmpdir(), "effect-analyze-leads-"))
    try {
      gitIn(root, "init", "-q")
      writeFileSync(join(root, "state.ts"), STATE)
      writeFileSync(join(root, "send.ts"), BEFORE)
      gitIn(root, "add", ".")
      gitIn(root, "commit", "-qm", "v1")
      writeFileSync(join(root, "send.ts"), AFTER)

      const report = await Effect.runPromise(buildReview({ base: "HEAD", cwd: root }))
      expect(report.stateLeads).toHaveLength(1)
      const lead = report.stateLeads[0]!
      expect(lead.ref).toBe("busy")
      expect(lead.changedAt).toEqual({ file: "send.ts", line: 6, op: "set" })
      expect(lead.writers.map((w) => `${w.file}:${String(w.line)}`)).toEqual([
        "send.ts:6",
        "send.ts:8",
        "state.ts:4",
        "state.ts:5"
      ])
      expect(lead.hints.some((h) => h.startsWith("ref-flag-not-restored"))).toBe(true)

      const md = renderReviewMarkdown(report)
      expect(md).toContain("🧭 State leads")
      expect(md).toContain("state lead on Ref busy")

      // Same lookup between two commits, where git grep prefixes rows with the ref
      gitIn(root, "commit", "-qam", "v2")
      const range = await Effect.runPromise(buildReview({ base: "HEAD~1", head: "HEAD", cwd: root }))
      expect(range.stateLeads[0]?.writers.map((w) => `${w.file}:${String(w.line)}`)).toEqual([
        "send.ts:6",
        "send.ts:8",
        "state.ts:4",
        "state.ts:5"
      ])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("has no leads when the change touches no Ref", async () => {
    const root = mkdtempSync(join(tmpdir(), "effect-analyze-leads-"))
    try {
      gitIn(root, "init", "-q")
      writeFileSync(join(root, "send.ts"), BEFORE)
      gitIn(root, "add", ".")
      gitIn(root, "commit", "-qm", "v1")
      writeFileSync(join(root, "send.ts"), BEFORE.replace("upload;", "upload; yield* upload;"))
      const report = await Effect.runPromise(buildReview({ base: "HEAD", cwd: root }))
      expect(report.stateLeads).toEqual([])
      expect(renderReviewMarkdown(report)).not.toContain("State leads")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
