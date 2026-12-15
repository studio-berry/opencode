/// <reference path="./markdown.d.ts" />
/**
 * The method skills the research harness ships, as their files read at build time. Text imports, so a compiled binary
 * carries them and no skill is read from disk at run time. A test checks that every folder under `skills/` is listed
 * here and nothing else is. A skill's `references/` files are listed beside its SKILL.md, by their path in the folder.
 */
import findDetractors from "../skills/find-detractors/SKILL.md" with { type: "text" }
import readAndQuote from "../skills/read-and-quote/SKILL.md" with { type: "text" }
import reviewAnswer from "../skills/review-answer/SKILL.md" with { type: "text" }
import scopeQuestion from "../skills/scope-question/SKILL.md" with { type: "text" }
import scopingReview from "../skills/scoping-review/SKILL.md" with { type: "text" }
import searchStrategy from "../skills/search-strategy/SKILL.md" with { type: "text" }
import writeFromClaims from "../skills/write-from-claims/SKILL.md" with { type: "text" }

/** Each skill's folder name and its files by path. The order is the default skills' order in a run. */
export const FILES: readonly { readonly folder: string; readonly files: Readonly<Record<string, string>> }[] = [
  { folder: "scope-question", files: { "SKILL.md": scopeQuestion } },
  { folder: "search-strategy", files: { "SKILL.md": searchStrategy } },
  { folder: "read-and-quote", files: { "SKILL.md": readAndQuote } },
  { folder: "find-detractors", files: { "SKILL.md": findDetractors } },
  { folder: "write-from-claims", files: { "SKILL.md": writeFromClaims } },
  { folder: "review-answer", files: { "SKILL.md": reviewAnswer } },
  { folder: "scoping-review", files: { "SKILL.md": scopingReview } },
]
