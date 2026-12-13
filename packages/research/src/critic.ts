export * as Critic from "./critic.js"

import { Skill } from "@opencode/research-library"
import type { Graph } from "@opencode/research-record"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { sources } from "./skills.js"

/** The anti reader's agent id. */
export const ID = "critic"

const SOURCE = (() => {
  const source = sources(ID).find((item) => item.name === "find-detractors")
  if (source === undefined) throw new Error("the critic is not given the find-detractors skill")
  return source
})()
const pins = new Map<Canonical.Algorithm, Skill.Prepared["pin"]>()

/**
 * The skill every critic receipt pins, digested in the project's hash algorithm. A revision is the critic's only when
 * the receipt that wrote it pins it.
 */
export function pin(algorithm: Canonical.Algorithm = Canonical.DEFAULT_ALGORITHM) {
  const found = pins.get(algorithm) ?? Skill.prepare(SOURCE, algorithm).pin
  pins.set(algorithm, found)
  return found
}

/** The critic's pin in a SHA-256 project. */
export const PIN = pin("sha256")

/**
 * True when the critic wrote `revision`: its initiator is the critic, and its receipt pins the critic's skill, by
 * default as this build has it (an integrity check passes the digest it recorded).
 */
export function wrote(
  graph: Graph.Graph,
  revision: ResearchRecord.Revision,
  digest: string = pin(Canonical.algorithmOf(revision.revisionId)).digest,
) {
  if (revision.context === "none" || revision.context.initiator.id !== ID) return false
  return graph
    .writers(ResearchRecord.refOf(revision))
    .some(
      (entry) =>
        entry.revision.kind === "receipt" &&
        entry.revision.body.skills.some((pin) => pin.name === PIN.name && pin.digest === digest),
    )
}
