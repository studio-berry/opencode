import { Card, Rating } from "@opencode/research-library"
import { Evidence } from "@opencode/research/evidence"
import { Skills } from "@opencode/research/skills"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { open, print, resolve, scopedReported } from "./shared"

const RUN = /^run-[0-9a-f]{16}$/

export default Runtime.handler(
  Commands.commands.research.commands.show,
  Effect.fn("cli.research.show")(function* (input) {
    const reader = yield* open(input.directory)
    // A run's id shows its protocol, which carries the run's skills.
    const protocol = RUN.test(input.id.trim()) ? Evidence.protocolOf(reader.graph(), input.id.trim()) : undefined
    if (RUN.test(input.id.trim()) && protocol === undefined)
      return yield* Effect.fail(new Error(`no run has the id ${input.id}`))
    const id =
      protocol?.objectId ??
      (yield* Effect.try({
        try: () => resolve(reader.graph(), input.id),
        catch: (error) => (error instanceof Error ? error : new Error(String(error))),
      }))
    const revision = reader.latest(id)
    if (revision === undefined) return yield* Effect.fail(new Error(`no object has the id ${input.id}`))
    // A source also shows its authority card and the rating the current rubric gives it (#59).
    const card = revision.kind === "source" ? Card.read(reader, reader.graph(), revision.objectId) : undefined
    // A protocol also shows the skills its run chose and those its receipts pinned.
    const run = revision.kind === "protocol" && revision.context !== "none" ? revision.context.run : undefined
    yield* print([
      JSON.stringify(revision, null, 2),
      ...(card === undefined
        ? []
        : ["", `Authority: ${Rating.line(Rating.rate(card))}`, ...Card.lines(card).map((line) => `  ${line}`)]),
      ...(run === undefined ? [] : ["", `Run ${run}`, ...Skills.lines(Skills.listing(reader, run))]),
    ])
  }, scopedReported),
)
