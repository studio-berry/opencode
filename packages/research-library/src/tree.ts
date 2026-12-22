export * as Tree from "./tree.js"

import { Schema } from "effect"
import type { Block } from "./extract.js"

/** The schema name of a stored structure tree, as a representation's `tree` blob names it. */
export const SCHEMA = "research-tree@1"

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Ordinal = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const NodeKind = Schema.Literals([
  "heading",
  "paragraph",
  "list-item",
  "quote",
  "table",
  "sentence",
  "reference",
])
export type NodeKind = typeof NodeKind.Type

export const Node = Schema.Struct({
  kind: NodeKind,
  text: Schema.String,
  /** UTF-8 byte offsets into the representation's text, as a fragment's selector counts them. */
  start: Count,
  end: Count,
  section: Count,
  paragraph: Count,
  sentence: Schema.optionalKey(Ordinal),
  heading: Schema.Array(Schema.String),
})
export interface Node extends Schema.Schema.Type<typeof Node> {}

/** A run of the text and the box it was printed in: PDF user space, points, origin at the page's bottom left. */
export const Placed = Schema.Struct({
  /** UTF-8 byte offsets into the representation's text. */
  start: Count,
  end: Count,
  page: Ordinal,
  box: Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number]),
})
export interface Placed extends Schema.Schema.Type<typeof Placed> {}

export const Structure = Schema.Struct({
  nodes: Schema.Array(Node),
  sections: Count,
  paragraphs: Count,
  sentences: Count,
  /** The text's length in UTF-8 bytes. */
  bytes: Count,
  /**
   * Where each run of text was printed, in text order, for a text extracted from a paged format. Absent for HTML,
   * Markdown and plain text, so trees written before PDFs were read still decode unchanged.
   */
  layout: Schema.optionalKey(Schema.Array(Placed)),
  /**
   * The pages whose text OCR made, read from a scan with no text layer. Their runs in `layout` are OCR text, so its
   * error rate can be measured apart from a text layer's. Absent when OCR did not run, so other trees are unchanged.
   */
  ocr: Schema.optionalKey(Schema.Array(Ordinal)),
})
export interface Structure extends Schema.Schema.Type<typeof Structure> {}

const decodeTree = Schema.decodeUnknownSync(Schema.fromJsonString(Structure))

/** A stored tree, refused unless it is a `research-tree@1` tree. */
export function decode(bytes: Uint8Array): Structure {
  return decodeTree(new TextDecoder().decode(bytes))
}

export function encode(tree: Structure) {
  return new TextEncoder().encode(JSON.stringify(tree))
}

export interface Extracted {
  readonly text: string
  readonly tree: Structure
}

const encoder = new TextEncoder()

/** Builds the structure tree once per copy and extractor version, so nothing later depends on re-running it. */
export function build(blocks: readonly Block[], ocr?: readonly number[]): Extracted {
  let text = ""
  const nodes: Node[] = []
  const path: string[] = []
  let section = 0
  let paragraph = 0
  let paragraphs = 0
  let sentences = 0
  // Byte length of `text` so far, kept as a running total so each block is encoded once.
  let bytes = 0
  let inReferences = false
  const layout: Placed[] = []

  for (const block of blocks) {
    if (text.length > 0) {
      text += "\n\n"
      bytes += 2
    }
    const start = bytes
    text += block.text
    bytes += encoder.encode(block.text).length
    const end = bytes
    for (const placed of block.layout ?? [])
      layout.push({
        start: start + encoder.encode(block.text.slice(0, placed.start)).length,
        end: start + encoder.encode(block.text.slice(0, placed.end)).length,
        page: placed.page,
        box: [...placed.box],
      })

    if (block.kind === "heading") {
      section += 1
      paragraph = 0
      inReferences = /^(references|bibliography|works cited|literature cited)$/i.test(block.text.trim())
      path.length = Math.max(0, (block.level ?? 1) - 1)
      path[block.level ? block.level - 1 : 0] = block.text
      nodes.push({
        kind: "heading",
        text: block.text,
        start,
        end,
        section,
        paragraph: 0,
        heading: path.filter(Boolean),
      })
      continue
    }

    paragraph += 1
    paragraphs += 1
    const heading = path.filter(Boolean)
    nodes.push({
      kind: inReferences ? "reference" : block.kind,
      text: block.text,
      start,
      end,
      section,
      paragraph,
      heading,
    })

    const cut = sentencesOf({ text: block.text, start, section, paragraph, heading })
    nodes.push(...cut)
    sentences += cut.length
  }

  return {
    text,
    tree: {
      nodes,
      sections: section || (blocks.length > 0 ? 1 : 0),
      paragraphs,
      sentences,
      bytes,
      ...(layout.length > 0 ? { layout } : {}),
      ...(ocr === undefined || ocr.length === 0 ? {} : { ocr: [...ocr] }),
    },
  }
}

/** A block's sentences, each with its own bytes in the text. */
function sentencesOf(block: Pick<Node, "text" | "start" | "section" | "paragraph" | "heading">): Node[] {
  const found: Node[] = []
  let cursor = 0
  const split = splitSentences(block.text)
  // A heading's number is part of it: `2. Data`, not the sentences `2.` and `Data`.
  if (block.paragraph === 0 && split.length > 1 && /^(?:\d{1,2}|[IVXL]+|[A-Z])\.$/.test(split[0]!))
    split.splice(
      0,
      2,
      block.text.slice(block.text.indexOf(split[0]!), block.text.indexOf(split[1]!) + split[1]!.length),
    )
  for (const sentence of split) {
    const index = block.text.indexOf(sentence, cursor)
    if (index < 0) continue
    cursor = index + sentence.length
    const start = block.start + encoder.encode(block.text.slice(0, index)).length
    found.push({
      kind: "sentence",
      text: sentence,
      start,
      end: start + encoder.encode(sentence).length,
      section: block.section,
      paragraph: block.paragraph,
      sentence: found.length + 1,
      heading: block.heading,
    })
  }
  return found
}

/**
 * A stored tree as the library reads it: a heading's own words are sentences too, of paragraph 0 of its section, so they
 * can be searched, read and quoted. A PDF whose body is set larger than most of its text has whole paragraphs stored as
 * headings, and a line of prose that starts with a number can be taken for one; length does not tell them from titles.
 * The stored text and tree stay as they are, a heading is still a heading, every span names the same bytes, and no other
 * passage's address changes.
 */
export function readable(tree: Structure): Structure {
  const nodes = tree.nodes.flatMap((node) => (node.kind === "heading" ? [node, ...sentencesOf(node)] : [node]))
  return { ...tree, nodes, sentences: nodes.filter((node) => node.kind === "sentence").length }
}

/**
 * The sentences from a passage's own on, in its paragraph and past its end where the extraction cut a sentence there: a
 * paragraph and a heading, or two headings, the first ending inside a sentence that the second goes on with.
 */
export function onward(tree: Structure, section: number, paragraph: number): Node[] {
  const sentences = nodesOf(tree, "sentence")
  const first = sentences.findIndex((node) => node.section === section && node.paragraph === paragraph)
  if (first === -1) return []
  let end = first + 1
  while (end < sentences.length) {
    const last = sentences[end - 1]!
    const next = sentences[end]!
    const same = next.section === last.section && next.paragraph === last.paragraph
    const cut =
      (last.paragraph === 0 || next.paragraph === 0) &&
      /[\p{Ll},;(–—-]$/u.test(last.text) &&
      /^[\p{Ll}\d$€£(]/u.test(next.text)
    if (!same && !cut) break
    end += 1
  }
  return sentences.slice(first, end)
}

/** The page a span of the text starts on, or undefined for a text without pages. */
export function pageAt(tree: Structure, start: number): number | undefined {
  return tree.layout?.find((placed) => placed.end > start)?.page
}

/**
 * Where a span was printed: the page it starts on, and the boxes of the lines on that page that hold any of it.
 *
 * GUESS: boxes are whole lines, so the first and last box can hold words outside the quote; a quote that runs onto a
 * later page records only its first page, since a fragment names one page.
 */
export function placement(tree: Structure, start: number, end: number) {
  const touching = (tree.layout ?? []).filter((placed) => placed.start < end && placed.end > start)
  const first = touching[0]
  if (first === undefined) return "none" as const
  return {
    number: first.page,
    boxes: touching
      .filter((placed) => placed.page === first.page)
      .map((placed) => [...placed.box] as [number, number, number, number]),
  }
}

/** Splits where a terminal mark stops a sentence and the next word starts a new one. Abbreviations are left for later. */
export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?]["'”’)\]]*)\s+(?=["'“‘(\[]?[A-Z0-9])/)
    .map((part) => part.trim())
    .filter(Boolean)
}

export function nodesOf(tree: Structure, kind: NodeKind): Node[] {
  return tree.nodes.filter((node) => node.kind === kind)
}

export function sentenceAt(
  tree: Structure,
  address: { section: number; paragraph: number; sentence?: number },
): Node[] {
  const inParagraph = tree.nodes.filter(
    (node) =>
      node.kind === "sentence" &&
      node.section === address.section &&
      node.paragraph === address.paragraph &&
      (address.sentence === undefined || node.sentence === address.sentence),
  )
  return inParagraph
}
