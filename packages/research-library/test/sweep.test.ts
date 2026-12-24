import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add, Find, Receipt, Sweep } from "../src/index.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const actor: Receipt.Actor = {
  program: "research@2.3.0",
  context: {
    run: "none",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
}

/** A library of the given files, by name, and a way to sweep it that names files instead of short addresses. */
async function library(files: Readonly<Record<string, string>>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-sweep-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const names = new Map<string, string>()
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(directory, name)
    fs.writeFileSync(file, text)
    const added = await Add.add(store, { file }, { ...actor, allow: () => false })
    names.set(Find.outline(store, added.source).short, name)
  }
  const sweep = (terms: Partial<Sweep.Terms> & { readonly what: readonly string[] }) => {
    const full = { when: [], unit: [], ...terms }
    const texts = Sweep.library(store.graph()).texts
    const result = Sweep.run(store, { texts, terms: full })
    return {
      ...result,
      sources: result.shown.map((match) => names.get(match.short)!),
      best: result.shown.map((match) => {
        const text = texts.find((item) => item.short === match.short)!
        return Sweep.excerpt(store, text, match.passages[0]!.address, full)
          .sentences.map((sentence) => sentence.text)
          .join(" ")
      }),
    }
  }
  return { store, sweep }
}

const SOILS = "# Soils of the valley\n\nThe valley's soils are thin. Clay lies under most of them.\n"

describe("a sweep", () => {
  test("finds the passage that states the fact among sources that do not", async () => {
    const { sweep } = await library({
      "soils.md": SOILS,
      "yields.md":
        "# Orchard survey\n\nThe survey covers 211 farms.\n\nIn 1983 the orchard yield was 20.1 tonnes per hectare.\n",
    })
    const found = sweep({ what: ["orchard yield", "harvest per hectare"], when: ["1983"], unit: ["tonnes"] })
    expect(found.sources).toEqual(["yields.md"])
    expect(found.best).toEqual(["In 1983 the orchard yield was 20.1 tonnes per hectare."])
    expect(found.searched).toBe(2)
  })

  test("comes back empty when no source holds the words", async () => {
    const { sweep } = await library({ "soils.md": SOILS })
    expect(sweep({ what: ["zebra husbandry", "keeping zebras"] })).toMatchObject({ shown: [], matched: 0 })
  })

  test("a figure ends where it ends, so 20.1 does not find 20.15 or 120.1", async () => {
    const { sweep } = await library({
      "near.md": "# Counts\n\nThe reading was 20.15 at noon and 120.1 at dusk.\n",
      "right.md": "# Counts\n\nThe reading was 20.1 at noon.\n",
    })
    expect(sweep({ what: ["20.1"] }).sources).toEqual(["right.md"])
  })

  test("reads through dashes, quotes, plurals and the ways to write a percentage", async () => {
    const { sweep } = await library({
      "a.md": "# Growers\n\nThe growers\u2019 long\u2013term membership rate was 33 per cent.\n",
    })
    for (const what of ["growers' long-term membership rate", "GROWER memberships"])
      expect(sweep({ what: [what], unit: ["%"] }).sources).toEqual(["a.md"])
  })

  test("sees a table's cells with the title and headings around them", async () => {
    const { sweep } = await library({
      "soils.md": SOILS,
      "table.html": [
        "<html><head><title>Statistical yearbook</title></head><body><h1>Yearbook</h1>",
        "<p>Notes on method.</p><h2>Table 4. Orchard yield by region</h2>",
        "<table><tr><th>Region</th><th>1983</th><th>2023</th></tr>",
        "<tr><td>North</td><td>20.1</td><td>10.0</td></tr><tr><td>South</td><td>16.8</td><td>6.0</td></tr></table>",
        "</body></html>",
      ].join("\n"),
    })
    const found = sweep({ what: ["orchard yield", "harvest"], when: ["1983", "North"] })
    expect(found.sources).toEqual(["table.html"])
  })

  test("sees a source whose title alone names the subject", async () => {
    const { sweep } = await library({
      "soils.md": SOILS,
      "titled.md": "# Orchard yields in 1983\n\nThe figure for the north was 20.1 and for the south 16.8.\n",
    })
    expect(sweep({ what: ["orchard yields", "harvest size"], when: ["1983"] }).sources).toEqual(["titled.md"])
  })

  test("shows the closest sources and passages, a bounded number of each, and counts the rest", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [
        `s${index}.md`,
        `# Report ${index}\n\n${Array.from({ length: 5 }, (_, n) => `Orchard yield was measured again in round ${n}.`).join("\n\n")}\n`,
      ]),
    )
    const { sweep } = await library(many)
    const found = sweep({ what: ["orchard yield", "harvest"] })
    expect(found.shown).toHaveLength(Sweep.SOURCES)
    expect(found.matched).toBe(11)
    expect(found.shown.every((match) => match.passages.length === Sweep.PASSAGES)).toBe(true)
  })

  test("is the same when run again over the same texts, whatever was added since", async () => {
    const { store } = await library({ "a.md": "# A\n\nOrchard yield fell.\n" })
    const input = {
      texts: Sweep.library(store.graph()).texts,
      terms: { what: ["orchard yield", "harvest"], when: [], unit: [] },
    }
    const first = Sweep.run(store, input)
    const file = path.join(made[0]!, "b.md")
    fs.writeFileSync(file, "# B\n\nOrchard yield rose.\n")
    await Add.add(store, { file }, { ...actor, allow: () => false })
    expect(Sweep.library(store.graph()).texts).toHaveLength(2)
    expect(Sweep.run(store, input)).toEqual(first)
  })
})
