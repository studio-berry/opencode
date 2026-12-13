/**
 * Measures the Crossref search by a PDF's title (#159) against PDFs whose DOIs a manifest lists: each PDF is added as
 * an own file with no DOI, to a throwaway store, and the DOI the add settled on is compared with the manifest's.
 * Asks the real Crossref (a few requests per PDF, paced); no model is called.
 * Usage: bun bench/title-search-eval.ts <corpus dir> <manifest.csv> [more pairs...]
 */
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"

function rows(csv: string) {
  const out: string[][] = []
  let row: string[] = []
  let field = ""
  let quoted = false
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i]!
    if (quoted) {
      if (c === '"' && csv[i + 1] === '"') ((field += '"'), i++)
      else if (c === '"') quoted = false
      else field += c
    } else if (c === '"') quoted = true
    else if (c === ",") (row.push(field), (field = ""))
    else if (c === "\n") (row.push(field), out.push(row), (row = []), (field = ""))
    else if (c !== "\r") field += c
  }
  if (field !== "" || row.length > 0) (row.push(field), out.push(row))
  return out
}

const options: Add.Options = {
  program: "title-search-eval",
  context: {
    run: "bench",
    session: "bench",
    message: "bench",
    call: "bench",
    initiator: { voice: "agent", id: "bench" },
  },
  allow: (url) => url.hostname === "api.crossref.org",
  standing: false,
  ocr: false,
  render: false,
}
const totals = { pdfs: 0, titled: 0, searched: 0, right: 0, wrongDoi: 0, noDoi: 0 }
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i += 2) {
  const [header, ...body] = rows(fs.readFileSync(args[i + 1]!, "utf8"))
  const at = (name: string) => header!.indexOf(name)
  for (const row of body) {
    if (row.length < header!.length) continue
    const file = path.join(args[i]!, row[at("file")]!)
    const want = row[at("doi")]!.toLowerCase()
    if (!fs.existsSync(file) || want === "") continue
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "title-search-"))
    const store = Store.open(directory, { projectId: "bench" })
    try {
      const added = await Add.add(store, { file }, options)
      const source = store.graph().get(added.source, "source")
      const got = source.body.identifiers.find((each) => each.scheme === "doi")?.value.toLowerCase()
      const title = source.body.fields.title
      totals.pdfs++
      if (title !== undefined) totals.titled++
      if (added.notes.some((note) => note.includes("Crossref"))) totals.searched++
      const verdict = got === undefined ? "no-doi" : got === want ? "right" : "WRONG"
      if (verdict === "right") totals.right++
      else if (verdict === "WRONG") totals.wrongDoi++
      else totals.noDoi++
      console.log(
        verdict.padEnd(6),
        row[at("file")],
        got ?? "-",
        "| want",
        want,
        "|",
        JSON.stringify(title?.value ?? ""),
      )
    } finally {
      store.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}
console.log(JSON.stringify(totals))
