export * as AnswerFiles from "./answer-files.js"

import fs from "node:fs"
import path from "node:path"
import { Answer } from "./answer.js"
import { AnswerRender } from "./answer-render.js"

/** One answer's rendering: the files' path without an extension and its sentences by tier, or why there is none. */
export type Rendered = {
  readonly answer: string
  readonly run: string
} & ({ readonly file: string; readonly tiers: Readonly<Record<string, number>> } | { readonly problem: string })

/**
 * Renders every answer in the record into `<out>/answers/` as Markdown and HTML, each sentence with its claim's tier,
 * derived now with no model (a computation's script runs again to check its result). An answer the record cannot
 * render, for a missing file or revision, is reported and skipped. Throws when the answers cannot be listed.
 */
export function write(reader: Parameters<typeof Answer.read>[0], out: string): readonly Rendered[] {
  const directory = path.join(out, "answers")
  return Answer.list(reader.graph()).map((item) => {
    const named = { answer: item.artifact.objectId, run: item.run }
    const file = path.join(directory, item.artifact.objectId.replace(/[^A-Za-z0-9._-]/g, "_"))
    try {
      const view = Answer.read(reader, item)
      // Both renderings are made before either is written, so a failure leaves no half-rendered answer behind.
      const markdown = AnswerRender.markdown(view)
      const html = AnswerRender.html(view)
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(`${file}.md`, markdown)
      fs.writeFileSync(`${file}.html`, html)
      return {
        ...named,
        file,
        tiers: Object.fromEntries(
          Object.entries(Object.groupBy(view.sentences, (sentence) => sentence.tier)).map(([tier, sentences]) => [
            tier,
            sentences!.length,
          ]),
        ),
      }
    } catch (error) {
      return { ...named, problem: error instanceof Error ? error.message : String(error) }
    }
  })
}
