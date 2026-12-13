import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { accept, findings, researcher, terminal } from "./researcher"
import { openWriter, print, scopedReported, short } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.accept,
  Effect.fn("cli.research.accept")(function* (input) {
    const store = yield* openWriter(input.directory)
    const number = Option.getOrUndefined(input.finding)
    if (number === undefined) {
      const listed = yield* Effect.try({
        try: () => findings(store, input.verdict),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      })
      if (listed.open.length === 0) return yield* print([`verdict ${input.verdict} has no open finding`])
      return yield* print([
        `open findings in verdict ${input.verdict}:`,
        ...listed.open.map(
          (item) =>
            `${item.number}. ${item.check}${item.sentence === undefined ? "" : `, sentence ${item.sentence}`}: ${item.detail}`,
        ),
        `accept one with: opencode research accept ${input.verdict} <number> --reason "..."`,
      ])
    }
    const accepted = yield* Effect.tryPromise({
      try: () =>
        accept(
          store,
          {
            verdict: input.verdict,
            finding: number,
            reason: Option.getOrElse(input.reason, () => ""),
            researcher: researcher(),
          },
          terminal,
        ),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    if (accepted === undefined) return yield* print(["nothing was recorded"])
    yield* print([
      `accepted ${accepted.finding.check} finding ${accepted.finding.key}: decision ${short(accepted.decision.objectId)}`,
    ])
  }, scopedReported),
)
