export * as SubagentDepth from "./subagent-depth.js"

import { Effect } from "effect"
import { Config } from "../config.js"
import type { SessionSchema } from "./schema.js"

export const DEFAULT = 2

/** How many generations of agents a chat may start. */
export const limit = (config: Config.Interface) =>
  config.entries().pipe(Effect.map((entries) => Config.latest(entries, "experimental")?.subagent_depth ?? DEFAULT))

/** The configured limit if another generation of children would exceed it. */
export const reached = Effect.fnUntraced(function* <E>(
  parent: SessionSchema.Info,
  sessions: { readonly get: (id: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined, E> },
  config: Config.Interface,
) {
  const allowed = yield* limit(config)
  let current = parent
  for (let depth = 0; depth < allowed; depth++) {
    if (!current.parentID) return undefined
    const next = yield* sessions.get(current.parentID)
    if (!next) return undefined
    current = next
  }
  return allowed
})
