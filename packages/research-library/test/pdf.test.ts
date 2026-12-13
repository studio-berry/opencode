import { describe, expect, test } from "bun:test"
import { Pdf } from "../src/pdf.js"
import { Tree } from "../src/tree.js"
import { PAPER, makePdf, makeType3Pdf, type Drawn } from "./fixture/pdf.js"

describe("reading a PDF's text layer", () => {
  test("finds headings, joins hyphenated lines, and leaves out running heads and page numbers", async () => {
    const read = await Pdf.blocks(PAPER)
    expect(read.pages).toBe(3)
    expect(read.dropped).toBe(6)
    expect(read.blocks.map((block) => [block.kind, block.text])).toEqual([
      ["heading", "Union decline and wage inequality"],
      ["heading", "1 Introduction"],
      [
        "paragraph",
        "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
      ],
      [
        "paragraph",
        "Some argue unions mattered little and that the decline was slow. They point to trade instead, and to technology.",
      ],
      ["heading", "References"],
      ["paragraph", "[1] Western, B. and Rosenfeld, J. (2011). Unions, norms, and the rise in US wage inequality."],
      ["paragraph", "[2] Card, D. (2001). The effect of unions on wage inequality."],
      ["heading", "Appendix A"],
      ["paragraph", "Appendix text."],
    ])
  })

  test("reads a Node Buffer, which is what Bun reads files and responses into", async () => {
    const read = await Pdf.blocks(Buffer.from(PAPER))
    expect(read.blocks[0]).toMatchObject({ kind: "heading", text: "Union decline and wage inequality" })
  })

  test("keeps each line's page and box, in byte offsets once the tree is built", async () => {
    const { tree, text } = Tree.build((await Pdf.blocks(PAPER)).blocks)
    const bytes = new TextEncoder().encode(text)
    expect(tree.layout?.length).toBeGreaterThan(0)
    for (const placed of tree.layout ?? []) expect(placed.end).toBeLessThanOrEqual(bytes.length)
    const spanning = tree.nodes.find((node) => node.kind === "sentence" && node.text.startsWith("They point to"))!
    expect(Tree.pageAt(tree, spanning.start)).toBe(1)
    // The sentence runs onto page 2; a fragment names the page it starts on, with that page's lines.
    const placement = Tree.placement(tree, spanning.start, spanning.end)
    expect(placement).not.toBe("none")
    if (placement === "none") return
    expect(placement.number).toBe(1)
    expect(placement.boxes).toHaveLength(1)
    expect(placement.boxes[0]![1]).toBe(556)
    const references = tree.nodes.filter((node) => node.kind === "reference")
    expect(references.map((node) => node.text.slice(0, 3))).toEqual(["[1]", "[2]"])
  })

  test("a PDF with no text layer yields no blocks, and a broken one is refused", async () => {
    expect((await Pdf.blocks(makePdf([[]]))).blocks).toEqual([])
    expect(Pdf.blocks(new TextEncoder().encode("%PDF-1.7 bytes"))).rejects.toThrow()
  })
})

describe("reading order and words across lines", () => {
  const body = (y: number, text: string): Drawn => ({ size: 11, x: 72, y, text })
  const note = (y: number, text: string): Drawn => ({ size: 8, x: 72, y, text })
  const heads = (page: number): Drawn[] => [
    { size: 9, x: 72, y: 760, text: page % 2 ? "Journal of Tests 4 (2020)" : "Author: A Paper About Things" },
    { size: 9, x: 300, y: 40, text: String(page) },
  ]

  test("reads a sentence straight across a page break, with that page's footnotes after its paragraph", async () => {
    const read = await Pdf.blocks(
      makePdf([
        [
          ...heads(1),
          body(700, "The first page of the paper has enough body text to set the size"),
          body(686, "of the body. A sentence runs to the foot of the page and goes"),
          note(100, "1 A footnote that belongs to this page, set in small type."),
        ],
        [
          ...heads(2),
          body(700, "on to the next page, where it ends. A new sentence follows it."),
          body(686, "Then more."),
        ],
        [...heads(3), body(700, "A third page keeps the running heads repeating on enough pages.")],
        [...heads(4), body(700, "A fourth page has its own text and the left running head again.")],
        [...heads(5), body(700, "A fifth page, so that each running head is on three pages.")],
        [...heads(6), body(700, "A sixth page, the last one.")],
      ]),
    )
    const texts = read.blocks.map((block) => block.text)
    expect(texts.join("\n")).toContain("the foot of the page and goes on to the next page, where it ends.")
    expect(texts).toContain("1 A footnote that belongs to this page, set in small type.")
    expect(texts.indexOf("1 A footnote that belongs to this page, set in small type.")).toBeGreaterThan(0)
    expect(texts.join("\n")).not.toContain("Journal of Tests")
    expect(texts.join("\n")).not.toContain("Author: A Paper")
  })

  test("keeps the hyphen of a compound wrapped at its first hyphen", async () => {
    const read = await Pdf.blocks(
      makePdf([
        [
          body(700, "A state-of-the-art method is used, then a compu-"),
          body(686, "tation of the state-"),
          body(672, "of-the-art record follows."),
        ],
      ]),
    )
    expect(read.blocks.map((block) => block.text).join(" ")).toBe(
      "A state-of-the-art method is used, then a computation of the state-of-the-art record follows.",
    )
  })

  test("keeps a hyphen before a capital and in a compound the document hyphenates elsewhere", async () => {
    const read = await Pdf.blocks(
      makePdf([
        [
          body(700, "Counter-history is a theme here, and the post-"),
          body(686, "Marxist reading of counter-"),
          body(672, "history differs from a compu-"),
          body(658, "tation of the record, which is long."),
        ],
      ]),
    )
    expect(read.blocks.map((block) => block.text).join(" ")).toBe(
      "Counter-history is a theme here, and the post-Marxist reading of counter-history differs from a computation of the record, which is long.",
    )
  })

  const filler = (page: number, from = 690, count = 3): Drawn[] =>
    Array.from({ length: count }, (_, index) =>
      body(from - index * 14, `Page ${page} has a line of body text numbered ${index + 1} to fill the column out.`),
    )
  const text = async (pages: Drawn[][]) => (await Pdf.blocks(makePdf(pages))).blocks.map((block) => block.text)

  test("keeps a footnote that runs over the page break whole, and out of the body on both pages", async () => {
    const texts = await text([
      [
        body(700, "The first page of the paper has enough body text to set the size"),
        body(686, "of the body. A sentence runs to the foot of the page and goes"),
        note(110, "1 A first footnote, which is complete."),
        note(100, "2 A second footnote that does not end on its page but runs"),
      ],
      [
        body(700, "on to the next page, where it ends. A new sentence follows it."),
        body(686, "Then the body says more, so that the page has a column of text."),
        note(110, "over to the foot of the next one, and ends here."),
        note(100, "3 A third footnote."),
      ],
    ])
    expect(texts.join("\n")).toContain("the foot of the page and goes on to the next page, where it ends.")
    expect(texts).toContain(
      "2 A second footnote that does not end on its page but runs over to the foot of the next one, and ends here.",
    )
    expect(texts).toContain("3 A third footnote.")
  })

  test("leaves a block quote in small type at the foot of a page in the body, above that page's notes", async () => {
    const texts = await text([
      [
        body(700, "The first page of the paper has enough body text to set the size"),
        body(686, "of the body, and then it quotes an author at length:"),
        note(660, "a quotation set in small type, which fills the rest of the page and"),
        note(650, "has not ended when the page does, so that it goes on"),
        note(110, "1 A footnote under the quotation."),
        note(100, "2 Ibid., 12."),
      ],
      [
        note(700, "at the top of the next page and ends there."),
        body(680, "The body then takes over again with a sentence of its own to end on."),
        body(666, "And it adds one more line so there is a column of text here."),
      ],
    ])
    const all = texts.join("\n")
    expect(all).toContain(
      "has not ended when the page does, so that it goes on at the top of the next page and ends there.",
    )
    expect(texts).toContain("1 A footnote under the quotation.")
    expect(all.indexOf("1 A footnote")).toBeGreaterThan(all.indexOf("ends there."))
  })

  test("drops running heads an OCR layer spells differently on each page, and a head that carries the page number", async () => {
    const head = (text: string): Drawn => ({ size: 9, x: 72, y: 760, text })
    const texts = await text([
      [head("SOME RECENT ADVANCES IN SOCIOLOGY 501"), ...filler(1)],
      [head("502 POLITICAL SCIENCE QUARTERLY [VOL. XXV"), ...filler(2)],
      [head("No. 3] SOMEF RECENT AD VA.NCES IN SOCIOLOGY 503"), ...filler(3)],
      [head("504 POLITICCAL SCIENCR QUARTERLY"), ...filler(4)],
      [head("SOAE RECENT AD VANCES IN SOCOLOGY 505"), ...filler(5)],
      [head("506 POLITICAL SCIENCE QUARTERLY [VoL. XXV"), ...filler(6)],
      [head("APPENDIXES. 507"), ...filler(7)],
      [head("508 POLITICAL SCIENCE QUARTERLY [VOL. XXV"), ...filler(8)],
    ])
    const all = texts.join("\n")
    for (const gone of ["RECENT", "QUARTERLY", "APPENDIXES"]) expect(all).not.toContain(gone)
    expect(all).toContain("Page 7 has a line of body text numbered 1")
  })

  test("finds running heads and page numbers on a page whose media box does not start at y = 0", async () => {
    // The paper above, drawn 500 points higher on pages whose bottom edge is at y = 500.
    const lift = (lines: readonly Drawn[]) => lines.map((line) => ({ ...line, y: line.y + 500 }))
    const head = (page: number): Drawn[] => [
      { size: 9, x: 72, y: 760, text: "Western and Rosenfeld, Unions and inequality" },
      { size: 9, x: 300, y: 40, text: String(page) },
    ]
    const page = (number: number, text: string): Drawn[] => [...head(number), { size: 11, x: 72, y: 700, text }]
    const read = await Pdf.blocks(
      makePdf(
        [page(1, "First page text."), page(2, "Second page text."), page(3, "Third page text.")].map(lift),
        [0, 500, 612, 1292],
      ),
    )
    expect(read.dropped).toBe(6)
    expect(read.blocks.map((block) => block.text).join(" ")).toBe("First page text. Second page text. Third page text.")
  })

  test("drops alternating running heads that a short article shows only twice each", async () => {
    const left: Drawn = { size: 9, x: 72, y: 760, text: "Journal of Examples, No 6, pp. 120-125." }
    const right: Drawn = { size: 9, x: 330, y: 760, text: "Author: review of an earlier book" }
    const texts = await text([
      [body(740, "Opening remarks about the archive come first, before anything else is said."), ...filler(1, 726)],
      [
        right,
        body(740, "A second thought follows on from the opening and widens the frame a little."),
        ...filler(2, 726),
      ],
      [left, body(740, "The third page turns to the manuscript itself and how it was preserved."), ...filler(3, 726)],
      [right, body(740, "Later readers disagreed about what the fourth section was meant to show."), ...filler(4, 726)],
      [
        left,
        body(740, "In closing, the review weighs the edition against the earlier transcripts."),
        ...filler(5, 726),
      ],
    ])
    const all = texts.join("\n")
    expect(all).not.toContain("Journal of Examples")
    expect(all).not.toContain("earlier book")
    expect(all).toContain("The third page turns to the manuscript itself")
  })

  test("keeps a first line that opens with the running head's words, and drops a label printed at one spot", async () => {
    const head: Drawn = { size: 9, x: 72, y: 760, text: "Philosophical Practice as Self-modification" }
    const label: Drawn = { size: 12, x: 520, y: 400, text: "Dossier" }
    const texts = await text([
      [head, label, ...filler(1, 740)],
      [head, ...filler(2, 740)],
      [head, label, body(740, "Philosophical practice stands out as a different approach to it."), ...filler(3, 726)],
      [head, ...filler(4, 740)],
      [head, label, ...filler(5, 740)],
      [head, ...filler(6, 740)],
    ])
    const all = texts.join("\n")
    expect(all).toContain("Philosophical practice stands out as a different approach to it.")
    expect(all).not.toContain("Self-modification")
    expect(all).not.toContain("Dossier")
  })

  test("keeps the last line of a page's footnotes when notes at that height repeat their words", async () => {
    const page = (number: number): Drawn[] => [
      { size: 9, x: 300, y: 40, text: String(number) },
      ...filler(number),
      note(78, `${number * 3} Agamben, Homo Sacer, ${number + 80}; see also the discussion there.`),
      note(68, `${number * 3 + 1} Agamben, Homo Sacer, ${number + 60}.`),
    ]
    const texts = await text([1, 2, 3, 4, 5, 6].map(page))
    for (const number of [1, 2, 3, 4, 5, 6])
      expect(texts).toContain(`${number * 3 + 1} Agamben, Homo Sacer, ${number + 60}.`)
  })

  test("reads a one-column page top to bottom when its stream is out of order, and leaves two columns alone", async () => {
    const one = await text([
      [
        body(700, "The first line of the page starts a sentence that the stream"),
        body(658, "third, and the fourth line ends the paragraph on this page."),
        body(686, "breaks off, because the second line was drawn after the"),
        body(672, "lines below it; the reader still wants it second, before the"),
      ],
    ])
    expect(one.join(" ")).toBe(
      "The first line of the page starts a sentence that the stream breaks off, because the second line was drawn after the lines below it; the reader still wants it second, before the third, and the fourth line ends the paragraph on this page.",
    )
    const column = (x: number, y: number, words: string): Drawn => ({ size: 9, x, y, text: words })
    const two = await text([
      [
        column(60, 700, "The left column starts the text and runs down"),
        column(60, 688, "to its last line, which then goes on at the top"),
        column(320, 700, "of the right column, as two-column pages do,"),
        column(320, 688, "and the right column ends the paragraph here."),
      ],
    ])
    expect(two.join(" ")).toBe(
      "The left column starts the text and runs down to its last line, which then goes on at the top of the right column, as two-column pages do, and the right column ends the paragraph here.",
    )
  })

  test("reorders a one-column page whose stream jumps back up by exactly one line's height", async () => {
    const one = await text([
      [
        body(700, "The first line of this page is drawn first in the stream,"),
        body(678, "and the third line is drawn second, ahead of the line above"),
        body(689, "then the second line comes third in the content stream order,"),
        body(667, "it, so the jump back up the page is exactly eleven points."),
      ],
    ])
    expect(one.join(" ")).toBe(
      "The first line of this page is drawn first in the stream, then the second line comes third in the content stream order, and the third line is drawn second, ahead of the line above it, so the jump back up the page is exactly eleven points.",
    )
  })

  test("keeps a line-end hyphen in a document that does not break words, and counts twenty-two as hyphenated", async () => {
    const lines = (page: number) => filler(page, 690, 38)
    const kept = await text([
      [
        ...lines(1),
        body(140, "The paper never breaks a word, so its unease is deep-"),
        body(126, "seated and stays so."),
      ],
    ])
    expect(kept.join(" ")).toContain("its unease is deep-seated and stays so.")
    const broken = await text([
      [
        body(700, "This paper breaks its words at the ends of lines, as hyphen-"),
        body(686, "ated text does, and it does so in nearly every line it has, so a compu-"),
        body(672, "tation joins again, while a count of twenty-"),
        body(658, "two keeps its hyphen."),
      ],
    ])
    expect(broken.join(" ")).toContain("a computation joins again, while a count of twenty-two keeps its hyphen.")
  })

  test("keeps a note left open at the end of the document", async () => {
    const texts = await text([
      [...filler(1), note(100, "1 A note that stops at the foot of its page without an ending")],
      [{ size: 14, x: 72, y: 720, text: "Methods" }, ...filler(2)],
    ])
    expect(texts).toContain("1 A note that stops at the foot of its page without an ending")
  })

  test("a dropped line-end hyphen leaves the line's placement ending where its text now ends", async () => {
    const read = await Pdf.blocks(
      makePdf([[body(700, "The record differs from a compu-"), body(686, "tation of it, which is long.")]]),
    )
    const block = read.blocks[0]!
    expect(block.text).toBe("The record differs from a computation of it, which is long.")
    const [first, second] = block.layout ?? []
    expect(first!.end).toBe("The record differs from a compu".length)
    expect(second!.start).toBe(first!.end)
  })

  test("keeps top lines on two pages that differ only in a number", async () => {
    const texts = await text([
      [{ size: 11, x: 72, y: 740, text: "Research Question 1" }, ...filler(1, 720)],
      [{ size: 11, x: 72, y: 740, text: "Research Question 2" }, ...filler(2, 720)],
    ])
    expect(texts.join("\n")).toContain("Research Question 1")
    expect(texts.join("\n")).toContain("Research Question 2")
  })
})

describe("OCR's misread quote marks", () => {
  test("cent signs read for an opening quote become one, and a price keeps its cent sign", () => {
    expect(Pdf.requote("¢¢ the organic")).toBe("“ the organic")
    expect(Pdf.requote("1¢¢ Darwin's")).toBe("1“ Darwin's")
    expect(Pdf.requote("said ¢The")).toBe("said “The")
    expect(Pdf.requote("wheat sold at 10¢ per bushel")).toBe("wheat sold at 10¢ per bushel")
  })
})

describe("glyphs with no readable Unicode", () => {
  const read = async (lines: Parameters<typeof makeType3Pdf>[0]) =>
    (await Pdf.blocks(makeType3Pdf(lines))).blocks.map((block) => block.text).join("\n")

  test("an old TeX font's ligatures read as their letters, with word gaps where they were", async () => {
    const text = await read([
      {
        y: 700,
        font: "text",
        // \x0b ff, \x0c fi, \x0e ffi: what dvips bitmap fonts draw for them.
        runs: ["we", 0.333, "\x0cnd", 0.333, "di\x0berential", 0.333, "employment", 0.333, "growth"],
      },
      {
        y: 686,
        font: "text",
        runs: ["e\x0ecient", 0.333, "sta\x0b", 0.333, "\x0crms", 0.333, "and", 0.333, "e\x0bect"],
      },
    ])
    expect(text).toBe("we find differential employment growth efficient staff firms and effect")
  })

  test("a control character in a font that is not OT1 text is marked as unreadable, not stored", async () => {
    const text = await read([{ y: 700, font: "math", runs: ["one", 0.333, "\x00", 0.333, "two"] }])
    expect(text).toBe("one � two")
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f]/)
  })

  test("a space drawn back over a ligature is not a word gap", async () => {
    const text = await read([
      { y: 700, font: "overdrawn", runs: ["the", 0.25, "\x01", "ndings", 0.25, "were", 0.25, "certi\x01", "cation"] },
    ])
    expect(text).toBe("the findings were certification")
  })

  test("the version names the change", () => expect(Pdf.VERSION).toBe(`4+pdfjs-${Pdf.PDFJS}`))
})
