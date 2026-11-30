/**
 * Skills over MCP (`io.modelcontextprotocol/skills`, SEP-2640): the skills the
 * server publishes, as the extension's `Skill` entries.
 *
 * Each file of a skill is a `skill://<name>/<path>` resource read with
 * `resources/read`; `skills/list` and `skills/get` return the entries. The
 * catalog comes from the repository's skills/ directory
 * (scripts/sync-skills.mjs), so the guidance ships and updates with the server.
 */

import { SKILL_CATALOG } from "./skills-catalog.generated"

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills"

/** The catalog changes only with a release and is the same for every caller. */
export const SKILLS_CACHE_HINT = { ttlMs: 300_000, cacheScope: "public" } as const

export interface PublishedSkillFile {
  /** Path relative to the skill directory, `/`-separated. */
  readonly path: string
  readonly text: string
  /** `sha256:{hex}` of the file's bytes. */
  readonly digest: string
  readonly size: number
}

export interface PublishedSkill {
  readonly name: string
  readonly frontmatter: { readonly name: string; readonly description: string; readonly [key: string]: string }
  readonly files: ReadonlyArray<PublishedSkillFile>
}

export interface SkillEntry {
  readonly uri: string
  readonly frontmatter: PublishedSkill["frontmatter"]
  readonly resources: ReadonlyArray<{ readonly uri: string; readonly digest: string; readonly size: number }>
}

export const skillFileUri = (skill: PublishedSkill, path: string): string => `skill://${skill.name}/${path}`

export const skillEntry = (skill: PublishedSkill): SkillEntry => ({
  uri: skillFileUri(skill, "SKILL.md"),
  frontmatter: skill.frontmatter,
  resources: skill.files.map((file) => ({ uri: skillFileUri(skill, file.path), digest: file.digest, size: file.size }))
})

/** The skill whose SKILL.md is at `uri`. */
export const findSkill = (
  uri: string,
  catalog: ReadonlyArray<PublishedSkill> = SKILL_CATALOG
): PublishedSkill | undefined => catalog.find((skill) => skillFileUri(skill, "SKILL.md") === uri)

export const skillFileMimeType = (path: string): string => path.endsWith(".md") ? "text/markdown" : "text/plain"

export { SKILL_CATALOG }
