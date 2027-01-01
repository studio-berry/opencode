import { Venues } from "@opencode/research-library"
import { Effect, Option } from "effect"
import fs from "node:fs"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { actor, researcher, terminal } from "./researcher"
import { open, openWriter, print, scopedReported, short } from "./shared"

/**
 * Records the venue list authority cards check works against, or shows the recorded one. The list decides a gate, so
 * it is recorded only when the researcher confirms it at a terminal: an agent running this command is refused.
 */
export default Runtime.handler(
  Commands.commands.research.commands.venues,
  Effect.fn("cli.research.venues")(function* (input) {
    const file = Option.getOrUndefined(input.file)
    if (file === undefined) {
      const reader = yield* open(input.directory)
      const recorded = Venues.current(reader, reader.graph())
      if (recorded === undefined)
        return yield* print(["no venue list is recorded; record one with: opencode research venues <file>"])
      return yield* print(describe(recorded.list, short(recorded.artifact.objectId)))
    }
    const list = yield* Effect.try({
      try: () => Venues.parse(fs.readFileSync(path.resolve(file), "utf8")),
      catch: (error) => new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`),
    })
    if (!terminal.interactive())
      return yield* Effect.fail(
        new Error("opencode research venues records a list only when you confirm it at a terminal"),
      )
    const confirmed = yield* Effect.promise(() =>
      terminal.confirm(
        [
          ...describe(list),
          "Record this as the venue list? Authority cards check every work against it from now on.",
        ].join("\n"),
      ),
    )
    if (!confirmed) return yield* print(["nothing was recorded"])
    const store = yield* openWriter(input.directory)
    const recorded = Venues.record(store, actor(researcher()), list)
    yield* print([
      recorded.written
        ? `recorded venue list ${short(recorded.artifact.objectId)}`
        : `the same list is already recorded (${short(recorded.artifact.objectId)}); nothing was written`,
    ])
  }, scopedReported),
)

function describe(list: Venues.List, id?: string) {
  const issns = list.entries.filter((item) => item.issn !== undefined).length
  const domains = list.entries.filter((item) => item.domain !== undefined).length
  return [
    `${list.name}${id === undefined ? "" : ` (${id})`}: ${list.entries.length} entries, ${issns} by ISSN, ${domains} by domain`,
    `source: ${list.source}${list.retrieved === undefined ? "" : `, retrieved ${list.retrieved}`}`,
    `licence: ${list.licence ?? "not stated"}`,
  ]
}
