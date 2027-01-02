export * as Switches from "./switches.js"

import type { Skill as Pinned } from "@opencode/research-library"

/**
 * Changes to the research tools that a comparison may switch off, each alone, so its own effect can be measured.
 *
 * `OPENCODE_RESEARCH_OFF` names the ones to switch off, separated by commas, in the environment of the server and of
 * `opencode research run`. Nothing is off by default. Like the prompts' arm, it is an environment variable and not
 * config, so a runner sets it per process. A name this build does not know is an error: a misspelt switch would
 * otherwise measure nothing. Every receipt pins what was off (`switched-off`), so a record says how it was made.
 */
export const NAMES = [
  /** Search results number their sentences; a quote can be found by its words and comes back with its neighbours. */
  "sentence-numbers",
  /** Quotes on no claim are listed, and a draft that passes over a claim is sent back once. */
  "unused-findings",
  /** A paragraph a search already put in the conversation is not printed in full again. */
  "repeated-passages",
  /** Every source is searched before a gap is recorded, and a statement that something is missing must name a gap. */
  "missing-claims",
  /** A quoted fact on evidence the critic judged thin is stated with that limit, never withheld for it. */
  "single-source",
] as const
export type Name = (typeof NAMES)[number]

export const VARIABLE = "OPENCODE_RESEARCH_OFF"

/** The switches that are off, in the order of `NAMES`. */
export function off(env: Record<string, string | undefined> = process.env): readonly Name[] {
  const given = (env[VARIABLE] ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item !== "")
  const unknown = given.filter((item) => !NAMES.some((name) => name === item))
  if (unknown.length > 0)
    throw new Error(`${VARIABLE} names ${unknown.join(", ")}, which is not one of ${NAMES.join(", ")}`)
  return NAMES.filter((name) => given.includes(name))
}

export const on = (name: Name) => !off().includes(name)

/** The source a receipt pins when anything is off. */
export const PIN = "switched-off"

export const pins = (names: readonly Name[] = off()): readonly Pinned.Source[] =>
  names.length === 0 ? [] : [{ name: PIN, files: { "OFF.txt": `${names.join("\n")}\n` } }]
