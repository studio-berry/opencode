import { describe, expect, test } from "bun:test"
import { Canonical, Fragment } from "@opencode/research-record"
import type { Extract } from "../src/extract.js"
import { Tree } from "../src/tree.js"

const encoder = new TextEncoder()

describe("the structure tree", () => {
  test("every node span is the node's own bytes in the text", () => {
    const { text, tree } = Tree.build([
      { kind: "paragraph", text: "Intro one — naïve. Intro two." },
      { kind: "heading", text: "Methods", level: 1 },
      { kind: "paragraph", text: "We sampled forty cases. We counted them." },
    ])
    const bytes = encoder.encode(text)
    for (const node of tree.nodes) {
      expect(new TextDecoder().decode(bytes.subarray(node.start, node.end))).toBe(node.text)
    }
  })

  test("paragraphs before the first heading are section zero, and a heading opens the next section", () => {
    const { tree } = Tree.build([
      { kind: "paragraph", text: "Intro." },
      { kind: "heading", text: "Methods", level: 1 },
      { kind: "paragraph", text: "We sampled." },
    ])
    expect(tree.nodes.map((node) => [node.kind, node.section, node.paragraph])).toEqual([
      ["paragraph", 0, 1],
      ["sentence", 0, 1],
      ["heading", 1, 0],
      ["paragraph", 1, 1],
      ["sentence", 1, 1],
    ])
    // The total counts every section, not only the last one.
    expect(tree.paragraphs).toBe(2)
  })

  test("sentences are numbered inside their paragraph and carry the heading path", () => {
    const { tree } = Tree.build([
      { kind: "heading", text: "Results", level: 1 },
      { kind: "heading", text: "Wages", level: 2 },
      { kind: "paragraph", text: "Wages fell. Then they rose again." },
    ])
    const sentences = tree.nodes.filter((node) => node.kind === "sentence")
    expect(sentences.map((node) => [node.sentence, node.text])).toEqual([
      [1, "Wages fell."],
      [2, "Then they rose again."],
    ])
    expect(sentences[0]!.heading).toEqual(["Results", "Wages"])
    expect(tree.sections).toBe(2)
  })

  test("a reference list is marked as references", () => {
    const { tree } = Tree.build([
      { kind: "heading", text: "References", level: 1 },
      { kind: "paragraph", text: "Western, B. (2011). Unions and norms." },
    ])
    expect(tree.nodes.filter((node) => node.kind === "reference")).toHaveLength(1)
  })

  test("sentence split leaves abbreviations for later, but splits at a real stop", () => {
    expect(Tree.splitSentences("Wages fell. Then they rose.")).toEqual(["Wages fell.", "Then they rose."])
    expect(Tree.splitSentences("It was the U.S. case that mattered.")).toHaveLength(1)
    expect(Tree.splitSentences("“Quoted stop.” Next one.")).toEqual(["“Quoted stop.”", "Next one."])
  })

  test("reading a sentence range starts where the address says", () => {
    const { tree } = Tree.build([{ kind: "paragraph", text: "One. Two. Three." }])
    expect(Tree.sentenceAt(tree, { section: 0, paragraph: 1 }).map((node) => node.text)).toEqual([
      "One.",
      "Two.",
      "Three.",
    ])
    expect(Tree.sentenceAt(tree, { section: 0, paragraph: 1, sentence: 2 }).map((node) => node.text)).toEqual(["Two."])
  })
  test("a seeded sweep: every sentence the tree records cuts to itself and verifies", () => {
    let state = 0x7ee
    const next = () => {
      state = (state + 0x6d2b79f5) | 0
      let value = Math.imul(state ^ (state >>> 15), 1 | state)
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
      return ((value ^ (value >>> 14)) >>> 0) / 4294967296
    }
    const words = ["Union", "naïve", "研究", "décline", "😀", "co-op", "“quoted”", "(aside)", "5.2%", "Ü"]
    const sentence = () =>
      Array.from({ length: 2 + Math.floor(next() * 8) }, () => words[Math.floor(next() * words.length)]).join(" ") +
      [".", "!", "?", "."][Math.floor(next() * 4)]
    const blocks: Extract.Block[] = Array.from({ length: 80 }, (_, index) =>
      index % 9 === 0
        ? { kind: "heading", text: `Section ${index} — ${words[index % words.length]}`, level: 1 + (index % 3) }
        : { kind: "paragraph", text: Array.from({ length: 1 + Math.floor(next() * 5) }, sentence).join(" ") },
    )
    const { text, tree } = Tree.build(blocks)
    const bytes = encoder.encode(text)
    const representationDigest = Canonical.blobDigest(bytes)
    // Every sentence, quoted at its offsets, must pass the contract's own quote check.
    const broken = tree.nodes.flatMap((node) => {
      if (new TextDecoder().decode(bytes.subarray(node.start, node.end)) !== node.text)
        return [`span ${node.start}..${node.end}`]
      if (node.kind !== "sentence") return []
      const selector = { profile: "utf8-bytes@1" as const, start: node.start, end: node.end, quote: node.text }
      Fragment.verify({ representationDigest, selector, bytes })
      return []
    })
    expect(tree.sentences).toBeGreaterThan(50)
    expect(broken).toEqual([])
  })

  test("is stored as research-tree@1 and read back only when it is one", () => {
    const { tree } = Tree.build([{ kind: "paragraph", text: "Façade naïveté ✓. Second." }])
    expect(Tree.decode(Tree.encode(tree))).toEqual(tree)
    expect(tree.bytes).toBe(encoder.encode("Façade naïveté ✓. Second.").length)
    expect(() => Tree.decode(encoder.encode('{"nodes":"not a list"}'))).toThrow()
  })
})

describe("a heading's own words", () => {
  const stored = Tree.build([
    { kind: "heading", text: "2. Gardens and yards", level: 1 },
    // Body text set larger than the tables, cut in two inside a sentence and stored as headings.
    { kind: "heading", text: "The share was 41.2 percent in 2032. The number of gardens, at", level: 1 },
    { kind: "heading", text: "14.4 million, changed little. In 1991 the share was 58.7 percent.", level: 2 },
    { kind: "paragraph", text: "The survey is yearly. None of the fall seems to be due to changes in the" },
    { kind: "heading", text: "1977. Virtually all of it came later", level: 1 },
    { kind: "paragraph", text: "The end." },
  ])
  const read = Tree.readable(stored.tree)
  const words = (nodes: readonly Tree.Node[]) => nodes.map((node) => node.text)

  test("are sentences of paragraph 0, with their own bytes, and move no other passage", () => {
    const bytes = encoder.encode(stored.text)
    for (const node of read.nodes)
      expect(new TextDecoder().decode(bytes.subarray(node.start, node.end))).toBe(node.text)
    expect(read.nodes.filter((node) => node.kind !== "sentence" || node.paragraph > 0)).toEqual([...stored.tree.nodes])
    expect(
      Tree.nodesOf(read, "sentence")
        .filter((node) => node.paragraph === 0)
        .map((node) => [node.section, node.sentence, node.text]),
    ).toEqual([
      // A title's number is part of it; a year that ends the sentence before is not.
      [1, 1, "2. Gardens and yards"],
      [2, 1, "The share was 41.2 percent in 2032."],
      [2, 2, "The number of gardens, at"],
      [3, 1, "14.4 million, changed little."],
      [3, 2, "In 1991 the share was 58.7 percent."],
      [4, 1, "1977."],
      [4, 2, "Virtually all of it came later"],
    ])
    expect(read.sentences).toBe(Tree.nodesOf(read, "sentence").length)
  })

  test("a sentence the extraction cut in two is read on across the cut, and only there", () => {
    expect(words(Tree.onward(read, 2, 0))).toEqual([
      "The share was 41.2 percent in 2032.",
      "The number of gardens, at",
      "14.4 million, changed little.",
      "In 1991 the share was 58.7 percent.",
    ])
    expect(words(Tree.onward(read, 3, 1)).slice(-2)).toEqual(["1977.", "Virtually all of it came later"])
    // A title is not run into the text under it, nor one paragraph into another.
    expect(words(Tree.onward(read, 1, 0))).toEqual(["2. Gardens and yards"])
    const two = Tree.build([
      { kind: "paragraph", text: "Garden 12 14" },
      { kind: "paragraph", text: "sheds and" },
      { kind: "paragraph", text: "yards" },
    ])
    expect(words(Tree.onward(Tree.readable(two.tree), 0, 2))).toEqual(["sheds and"])
    expect(Tree.onward(read, 9, 1)).toEqual([])
  })
})
