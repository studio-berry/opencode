import { Card, Rating } from "@opencode/research-library"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { open, print, resolve, scopedReported } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.show,
  Effect.fn("cli.research.show")(function* (input) {
    const reader = yield* open(input.directory)
    const id = yield* Effect.try({
      try: () => resolve(reader.graph(), input.id),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    const revision = reader.latest(id)
    if (revision === undefined) return yield* Effect.fail(new Error(`no object has the id ${input.id}`))
    // A source also shows its authority card and the rating the current rubric gives it (#59).
    const card = revision.kind === "source" ? Card.read(reader, reader.graph(), revision.objectId) : undefined
    yield* print([
      JSON.stringify(revision, null, 2),
      ...(card === undefined
        ? []
        : ["", `Authority: ${Rating.line(Rating.rate(card))}`, ...Card.lines(card).map((line) => `  ${line}`)]),
    ])
  }, scopedReported),
)
