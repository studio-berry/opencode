import { describe, expect, test } from "bun:test"
import type { Store } from "@opencode/research-store"
import { Extract } from "../src/extract.js"
import { Pdf } from "../src/pdf.js"
import { Table } from "../src/table.js"
import { Tree } from "../src/tree.js"
import type { Workspace } from "../src/workspace.js"
import { type Drawn, makePdf } from "./fixture/pdf.js"

const encoder = new TextEncoder()
const decoder = new TextDecoder()
let files = 0

/** A stored source, extracted as the library does it, and the labels of the first sentence that holds `words`. */
async function stored(mediaType: string, file: Uint8Array) {
  const digest = `file-${(files += 1)}`
  const blocks = mediaType === "application/pdf" ? (await Pdf.blocks(file)).blocks : Extract.blocksOf(mediaType, file)!
  const { text, tree } = Tree.build(blocks)
  const bytes = encoder.encode(text)
  const store = { readBlob: (name: string) => (name === digest ? file : bytes) } as unknown as Store.Reader
  const located = {
    copy: { body: { blob: digest, mediaType } },
    representation: { body: { blob: "text" } },
    tree,
  } as unknown as Workspace.Located
  return {
    text,
    bytes,
    labels: (words: string) => {
      const sentence = tree.nodes.find((node) => node.kind === "sentence" && node.text.includes(words))
      if (sentence === undefined) throw new Error(`no sentence holds "${words}" in:\n${text}`)
      return Table.labels(store, located, sentence)
    },
  }
}

const shown = (labels: Table.Labels | undefined) =>
  labels && {
    title: labels.title?.text,
    headings: labels.headings.map((line) => line.text),
    rows: labels.rows.map((line) => line.text),
  }

const at = (y: number, ...cells: readonly (readonly [x: number, text: string])[]): Drawn[] =>
  cells.map(([x, text]) => ({ size: 10, x, y, text }))
const row = (y: number, label: string, ...figures: string[]) =>
  at(y, [72, label], ...figures.map((figure, index) => [300 + index * 70, figure] as const))

/** Four pages of one made-up table whose title and year headings are printed again at the top of each page. */
const CONTINUED = makePdf(
  ["North", "South", "East", "West"].map((region, page) => [
    ...at(740, [72, "Table 3. Households with a garden, by region, in thousands"]),
    ...at(720, [300, "2031"], [370, "2032"]),
    ...row(690, `${region} coast`, `${page + 1},204`, `${page + 1},311`),
    ...row(676, `${region} hills`, `${page + 1},518`, `${page + 1},497`),
    ...row(662, `${region} plains`, `${page + 1},733`, `${page + 1},802`),
  ]),
)

describe("a table row's labels", () => {
  test("a title and headings the extraction drops as running heads are read back from the stored file", async () => {
    const source = await stored("application/pdf", CONTINUED)
    // The stored text is what a quote is cut from, and it holds the title and the years on no page.
    expect(source.text).not.toContain("Households with a garden")
    expect(source.text).not.toContain("2032")
    const labels = (await source.labels("South hills"))!
    expect(shown(labels)).toMatchObject({
      title: "Table 3. Households with a garden, by region, in thousands",
      headings: ["2031 | 2032"],
    })
    expect(labels.rows.map((line) => line.text)).toContain("South hills 2,518 2,497")
    expect(labels.title!.parts.every((part) => part.in === "file" && part.page === 1)).toBe(true)
    // Words the text does hold are named by their bytes there.
    const part = labels.rows.flatMap((line) => line.parts).find((item) => item.in === "text")!
    if (part.in !== "text") throw new Error("unreachable")
    expect(decoder.decode(source.bytes.subarray(part.start, part.end))).toBe(part.text)
    expect(Table.holds(source.bytes, labels)).toBe(true)
  })

  test("a caption under the table is its title when the paper prints captions there", async () => {
    const source = await stored(
      "application/pdf",
      makePdf([
        [
          ...at(700, [72, "Crop"], [300, "Yield"], [370, "Loss"]),
          ...row(686, "Barley", "41.2", "3.1"),
          ...row(672, "Oats", "38.7", "2.9"),
          ...at(650, [72, "Table 1: Mean yield and loss per plot."]),
          ...at(600, [72, "The plots were sown in spring and harvested by hand at the end of the season."]),
        ],
      ]),
    )
    expect(shown(await source.labels("Oats"))).toMatchObject({
      title: "Table 1: Mean yield and loss per plot.",
      headings: ["Crop Yield Loss"],
    })
  })

  test("a title is given to its last line, however short, over a row that line does not reach", async () => {
    const source = await stored(
      "application/pdf",
      makePdf([
        [
          ...at(700, [72, "Table 4. Mean number of visits to a public garden in the year before the survey, by age"]),
          ...at(688, [72, "and sex"]),
          ...at(666, [250, "Men"], [320, "Women"]),
          ...at(650, [72, "Under 30"], [250, "4.1"], [320, "4.4"]),
          ...at(636, [72, "30 to 59"], [250, "5.2"], [320, "5.9"]),
          ...at(622, [160, "60 to 74"], [250, "6.3"], [320, "7.0"]),
        ],
      ]),
    )
    expect(shown(await source.labels("60 to 74"))).toMatchObject({
      title: "Table 4. Mean number of visits to a public garden in the year before the survey, by age and sex",
      headings: ["Men Women"],
    })
  })

  test("a table that prints no title or headings is said to have none, never given its neighbour's words", async () => {
    const source = await stored(
      "application/pdf",
      makePdf([
        [
          ...at(700, [72, "The survey was repeated in every district and the answers were counted twice by hand."]),
          ...row(660, "Barley", "41.2", "3.1"),
          ...row(646, "Oats", "38.7", "2.9"),
        ],
      ]),
    )
    const labels = await source.labels("Oats")
    expect(labels).toBeDefined()
    expect(labels!.title).toBeUndefined()
    expect(labels!.headings).toEqual([])
  })

  test("a quote over rows of two tables is given neither table's labels", async () => {
    const source = await stored(
      "text/plain",
      encoder.encode(
        "Table 1: Bridges\nCounty  Open  Shut\nAsh  14  17\nElm  22  25\nTable 2: Tunnels\nCounty  Long  Short\nAsh  31  36\nElm  42  47\n",
      ),
    )
    const labels = (await source.labels("Ash"))!
    expect(labels.rows.length).toBe(4)
    expect(labels.title).toBeUndefined()
    expect(labels.headings).toEqual([])
  })

  test("prose and dates are not table rows", async () => {
    const source = await stored(
      "text/plain",
      encoder.encode(
        "The rate fell from 20.1 to 10.0 over the period.\n\nIt was measured on March 4, 2031 and again on May 9, 2032.",
      ),
    )
    expect(await source.labels("The rate fell")).toBeUndefined()
    expect(await source.labels("It was measured")).toBeUndefined()
  })

  test("an HTML table gives its caption, its header cells and the whole row", async () => {
    const source = await stored(
      "text/html",
      encoder.encode(
        "<h1>Report</h1><p>Some words first.</p><table><caption>Table 2. Bridges by state of repair</caption><thead><tr><th>County</th><th>2031</th><th>2032</th></tr></thead><tbody><tr><td>Ash</td><td>14</td><td>17</td></tr><tr><td>Elm</td><td>22</td><td>25</td></tr></tbody></table>",
      ),
    )
    const labels = await source.labels("25")
    expect(shown(labels)).toMatchObject({
      title: "Table 2. Bridges by state of repair",
      headings: ["County | 2031 | 2032"],
      rows: ["Elm | 22 | 25"],
    })
  })

  test("a label that is not in the stored text word for word is not held", async () => {
    const text = encoder.encode("Table 1. Bridges by county")
    const label = (words: string, start: number, end: number): Table.Labels => ({
      title: { text: words, parts: [{ text: words, in: "text", start, end }] },
      headings: [],
      rows: [],
    })
    expect(Table.holds(text, label("Bridges", 9, 16))).toBe(true)
    expect(Table.holds(text, label("Tunnels", 9, 16))).toBe(false)
    expect(Table.holds(text, label("Bridges", 90, 97))).toBe(false)
  })
})
