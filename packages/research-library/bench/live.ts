/**
 * A live check of `library.add` against real sites (board #12): adds each target into a fresh library, then reads
 * each work back from the record (its copy's bytes, its text and its outline) and prints what it found.
 *
 *   bun bench/live.ts [--dir <path>] <target>...
 *
 * A target is a file path, an http(s) URL, or `doi:<doi>`. Every request goes through the shared guest rules
 * (robots.txt and per-host gaps). Exits 1 when a target is not added with text.
 */
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Add } from "../src/add.js"
import { Tree } from "../src/tree.js"
import { Workspace } from "../src/workspace.js"

const { values, positionals } = parseArgs({
  options: { dir: { type: "string" } },
  allowPositionals: true,
})
const directory = values.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "research-live-"))
fs.mkdirSync(directory, { recursive: true })

const store = Store.open(directory, { projectId: "live-check" })
let failed = 0
for (const [index, target] of positionals.entries()) {
  const input: Add.Input = target.startsWith("doi:")
    ? { doi: target.slice(4) }
    : /^https?:\/\//.test(target)
      ? { url: target }
      : { file: path.resolve(target) }
  const started = Date.now()
  const added = await Add.add(store, input, {
    program: "research-live-check",
    context: {
      run: "live",
      session: "live",
      message: "live",
      call: `add-${index}`,
      initiator: { voice: "agent", id: "live-check" },
    },
    allow: (url) => url.protocol === "https:" || url.protocol === "http:",
  }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }))
  console.log(`\n== ${target} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
  if ("error" in added) {
    console.log(`  error: ${added.error}`)
    failed++
    continue
  }
  console.log(`  status: ${added.status}`)
  for (const note of added.notes) console.log(`  note: ${note}`)
  if (added.status !== "added" && added.status !== "existing") failed++

  // Read it back from the record, as a later session would.
  const graph = store.graph()
  const entry = Workspace.find(graph, added.source)
  const located = entry === undefined ? undefined : Workspace.locate(store, graph, entry)
  if (located === undefined) {
    console.log("  read back: no text")
    if (added.status === "added") failed++
    continue
  }
  const copy = store.readBlob(located.copy.body.blob)
  const text = new TextDecoder().decode(Workspace.text(store, located))
  const headings = Tree.nodesOf(located.tree, "heading")
  console.log(`  title: ${entry!.title}`)
  console.log(`  copy: ${located.copy.body.mediaType}, ${copy.length} bytes`)
  console.log(
    `  extractor: ${located.representation.body.extractor.id} ${located.representation.body.extractor.version}`,
  )
  console.log(`  text: ${text.length} chars, ${Tree.nodesOf(located.tree, "sentence").length} sentences`)
  console.log(`  outline: ${headings.length} headings`)
  for (const heading of headings.slice(0, 8)) console.log(`    ${heading.text.slice(0, 80)}`)
  console.log(`  opens: ${JSON.stringify(text.slice(0, 160))}`)
}
store.close()
console.log(`\nlibrary: ${directory}`)
process.exit(failed > 0 ? 1 : 0)
