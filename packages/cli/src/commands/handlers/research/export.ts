import fs from "node:fs"
import path from "node:path"
import { Answer } from "@opencode/research/answer"
import { AnswerRender } from "@opencode/research/answer-render"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { open, print, scopedReported, short } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.export,
  Effect.fn("cli.research.export")(function* (input) {
    const reader = yield* open(input.directory)
    const out = path.resolve(input.out)
    const exported = yield* Effect.try(() => reader.exportTo(out))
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

/**
 * Renders every answer in the record into `<out>/answers/` as Markdown and HTML, each sentence with its claim's tier,
 * derived now with no model (a computation's script runs again to check its result). An answer the record cannot
 * render, for a missing file or revision, is reported and skipped: the bundle and the exit code stand as they are.
 */
function renderAnswers(reader: Parameters<typeof Answer.read>[0], out: string) {
  const directory = path.join(out, "answers")
  const listed = (() => {
    try {
      return Answer.list(reader.graph())
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error))
    }
  })()
  if (listed instanceof Error) return [`the answers could not be listed: ${listed.message}`]
  if (listed.length === 0) return ["no answers to render"]
  return listed.map((item) => {
    const name = item.artifact.objectId.replace(/[^A-Za-z0-9._-]/g, "_")
    try {
      const view = Answer.read(reader, item)
      // Both renderings are made before either is written, so a failure leaves no half-rendered answer behind.
      const markdown = AnswerRender.markdown(view)
      const html = AnswerRender.html(view)
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(path.join(directory, `${name}.md`), markdown)
      fs.writeFileSync(path.join(directory, `${name}.html`), html)
      const tiers = Object.entries(Object.groupBy(view.sentences, (sentence) => sentence.tier))
        .map(([tier, sentences]) => `${sentences!.length} ${tier}`)
        .join(", ")
      return `answer ${short(item.artifact.objectId)} (run ${short(item.run)}): ${path.join(directory, name)}.html and .md, sentences ${tiers}`
    } catch (error) {
      return `answer ${short(item.artifact.objectId)} (run ${short(item.run)}) could not be rendered: ${error instanceof Error ? error.message : String(error)}`
    }
  })
}
