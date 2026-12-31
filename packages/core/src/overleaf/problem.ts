export * as OverleafProblem from "./problem.js"

import type { Overleaf } from "@opencode/schema/overleaf"
import { Data } from "effect"

/** Why a sync stopped, in words for the person. It never holds what Git printed, which can name the user's setup. */
export class Failure extends Data.TaggedError("OverleafFailure")<Overleaf.Problem> {}

const MESSAGES = {
  token: "Overleaf refused the token. Create a new one in your Overleaf account settings and paste it here.",
  access:
    "Overleaf did not give access to this project. Check that you can open it, and that your Overleaf plan includes Git integration.",
  offline: "Overleaf could not be reached. Check your connection, then sync again.",
  git: "Git is not installed on this computer. Install it, then sync again.",
  folder: "The paper's folder is no longer there. Put it back, or unlink the paper.",
  empty: "One side has no files left, so nothing was deleted on the other. Put a file back, or unlink the paper.",
  busy: "Files kept changing during the sync. Sync again to finish.",
  failed: "The sync did not finish. Try again.",
} satisfies Record<Overleaf.Problem["kind"], string>

export const failure = (kind: Overleaf.Problem["kind"], message: string = MESSAGES[kind]) =>
  new Failure({ kind, message })
