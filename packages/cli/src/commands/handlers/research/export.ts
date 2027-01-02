import path from "node:path"
import { AnswerFiles } from "@opencode/research/answer-files"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { open, print, scopedReported, short } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.export,
  Effect.fn("cli.research.export")(function* (input) {
    const reader = yield* open(input.directory)
    const out = path.resolve(input.out)
    const exported = yield* Effect.try({
      try: () => reader.exportTo(out),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    const answers = yield* Effect.sync(() => renderAnswers(reader, out))
    yield* print([
      `${exported.commits} commits and ${exported.blobs} files written to ${exported.directory}`,
      `head ${exported.headSeq} ${exported.headDigest}`,
      exported.verified.ok
        ? `check it anywhere with: node ${path.join(out, "verify.mjs")}`
        : `the record has ${exported.verified.problems.length} problems; the bundle carries them and verify.mjs reports them`,
      ...answers,
    ])
    if (!exported.verified.ok) process.exitCode = 2
  }, scopedReported),
)

/** A line per answer rendered into `<out>/answers/`. One that could not be leaves the bundle and the exit code as they are. */
function renderAnswers(reader: Parameters<typeof AnswerFiles.write>[0], out: string) {
  try {
    const written = AnswerFiles.write(reader, out)
    if (written.length === 0) return ["no answers to render"]
    return written.map((item) => {
      const named = `answer ${short(item.answer)} (run ${short(item.run)})`
      if ("problem" in item) return `${named} could not be rendered: ${item.problem}`
      const tiers = Object.entries(item.tiers).map(([tier, count]) => `${count} ${tier}`)
      return `${named}: ${item.file}.html and .md, sentences ${tiers.join(", ")}`
    })
  } catch (error) {
    return [`the answers could not be listed: ${error instanceof Error ? error.message : String(error)}`]
  }
}
