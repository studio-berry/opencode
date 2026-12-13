/**
 * Measures `Title.propose` on PDFs whose true titles a manifest lists (the C3 corpus: `set,file,...,title,...`).
 * Usage: bun bench/title-eval.ts <corpus dir> <manifest.csv> [more dir manifest pairs...]
 * A proposal is correct when its words equal the true title's, or the true main title's (before a colon) when the
 * proposal stops there. Prints one row per PDF and the totals; nothing is written. LAYOUT_ONLY=1 ignores metadata.
 */
import fs from "node:fs"
import path from "node:path"
import { Pdf } from "../src/pdf.js"
import { Title } from "../src/title.js"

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

/** The text with markup taken out, repeated until none is left, so a tag hidden inside another is removed too. */
function untagged(text: string) {
  let before
  let after = text
  do {
    before = after
    after = before.replace(/<[^<>]*>/g, "")
  } while (after !== before)
  return after
}

const args = process.argv.slice(2)
const totals = {
  pdfs: 0,
  proposed: 0,
  correct: 0,
  partial: 0,
  wrong: 0,
  none: 0,
  byMethod: {} as Record<string, number>,
}
for (let i = 0; i < args.length; i += 2) {
  const [header, ...body] = rows(fs.readFileSync(args[i + 1]!, "utf8"))
  const at = (name: string) => header!.indexOf(name)
  for (const row of body) {
    if (row.length < header!.length) continue
    const file = path.join(args[i]!, row[at("file")]!)
    if (!fs.existsSync(file)) continue
    // Markup in a manifest title (`<i>`) is not part of it; placeholder titles are no truth to score against.
    const truth = untagged(row[at("title")]!)
    if (/^(article|review)$/i.test(truth) || /\(pages \d+-\d+\)$/.test(truth)) continue
    const bytes = new Uint8Array(fs.readFileSync(file))
    const [meta, read] = await Promise.all([Pdf.metadata(bytes).catch(() => ({})), Pdf.blocks(bytes)])
    // LAYOUT_ONLY=1 leaves the metadata out, to measure the layout rules alone.
    const considered = Title.propose(process.env.LAYOUT_ONLY ? {} : meta, read.blocks)
    const got = considered.proposal
    totals.pdfs++
    const t = Title.words(truth).join(" ")
    const main = Title.words(truth.split(/:|\s[-–—]\s/)[0]!).join(" ")
    let verdict = "none"
    if (got !== undefined) {
      totals.proposed++
      totals.byMethod[got.method] = (totals.byMethod[got.method] ?? 0) + 1
      const g = Title.words(got.title).join(" ")
      verdict = g === t || g === main ? "correct" : t.includes(g) || g.includes(t) ? "partial" : "wrong"
    }
    totals[verdict as "correct"]++
    console.log(
      [
        verdict.padEnd(7),
        (got?.method ?? "-").padEnd(6),
        row[at("file")],
        JSON.stringify(got?.title ?? ""),
        "| truth:",
        JSON.stringify(truth),
      ].join(" "),
    )
    if (process.env.VERBOSE) console.log("   ", JSON.stringify(considered.candidates))
  }
}
console.log(JSON.stringify(totals))
