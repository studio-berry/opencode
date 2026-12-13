import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { acceptReview, researcher, reviewFindings, terminal } from "./researcher"
import { openWriter, print, scopedReported, short } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands["accept-review"],
  Effect.fn("cli.research.accept-review")(function* (input) {
    const store = yield* openWriter(input.directory)
    const number = Option.getOrUndefined(input.finding)
    if (number === undefined) {
      const listed = yield* Effect.try({
        try: () => reviewFindings(store, input.review),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      if (listed.open.length === 0) return yield* print([`review ${input.review} has no open finding`])
      return yield* print([
        `open findings in review ${input.review} (on ${listed.listed.models.reviewer}, writer on ${listed.listed.models.writer}):`,
        ...listed.open.map((item) => `${item.number}. sentence ${item.sentence}: ${item.issue} Change: ${item.change}`),
        `accept one with: opencode research accept-review ${input.review} <number> --reason "..."`,
      ])
    }
    const accepted = yield* Effect.tryPromise({
      try: () =>
        acceptReview(
          store,
          {
            review: input.review,
            finding: number,
            reason: Option.getOrElse(input.reason, () => ""),
            researcher: researcher(),
          },
          terminal,
        ),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    if (accepted === undefined) return yield* print(["nothing was recorded"])
    yield* print([`accepted review finding ${accepted.finding.number}: decision ${short(accepted.decision.objectId)}`])
  }, scopedReported),
)
