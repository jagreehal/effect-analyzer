import type { PublishedSkill } from "../src/mcp/skills"

export declare const PUBLISHED: ReadonlyArray<string>
export declare function buildCatalog(): Array<PublishedSkill>
export declare function renderCatalog(catalog: ReadonlyArray<PublishedSkill>): string
