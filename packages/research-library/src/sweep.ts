export * as Sweep from "./sweep.js"

import { type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Tree } from "./tree.js"
import { Workspace } from "./workspace.js"

/**
 * A search of every readable source for one fact, before a run may say that the library lacks it. `Find.search` ranks
 * paragraphs over the whole library, so a long source can crowd out a short one; it reads no tables and drops short
 * numbers. This one scans paragraphs, list items, quotes, headings and tables of every text, ranks the passages within
 * each source, and then the sources by their best passage.
 *
 * It cannot show that a fact is absent. It shows that a stated search covered every text there was, and what came
 * closest. A source that shares no word with the terms is missed.
 *
 * No model is asked, and the result depends only on the texts and the terms, so it replays by running again.
 */

/** What is missing, as short lists: what it is in two or more wordings, when or where, and its unit. */
export interface Terms {
  readonly what: readonly string[]
  readonly when: readonly string[]
  readonly unit: readonly string[]
}

/** One text to sweep: exact revisions, so a later sweep of the same input reads the same bytes. */
export interface Text {
  readonly source: Ref.Exact
  readonly representation: Ref.Exact
  readonly short: string
  readonly title: string
}

export interface Passage {
  readonly address: string
  /** UTF-8 byte offsets into the text, as a fragment's selector counts them. */
  readonly start: number
  readonly end: number
  readonly score: number
}

export interface Match {
  readonly source: Ref.Exact
  readonly short: string
  readonly title: string
  readonly passages: readonly Passage[]
}

export interface Result {
  /** The sources whose best passages come closest, best first. */
  readonly shown: readonly Match[]
  /** How many sources hold a passage that matches, shown or not. */
  readonly matched: number
  readonly searched: number
}

/** How many sources a sweep shows, and how many passages of each. */
export const SOURCES = 8
export const PASSAGES = 3

/** The library's readable texts, and the sources that have none. */
export function library(graph: Graph.Graph) {
  const entries = Workspace.entries(graph)
  return {
    texts: entries.flatMap((entry): Text[] => {
      const representation = entry.representations.at(-1)
      return representation === undefined
        ? []
        : [
            {
              source: ResearchRecord.refOf(entry.source),
              representation: ResearchRecord.refOf(representation),
              short: entry.short,
              title: entry.title,
            },
          ]
    }),
    unreadable: entries.flatMap((entry) => (entry.representations.length === 0 ? [entry.short] : [])),
  }
}

/** Text as it is compared: one kind of dash, quote and space, lower case. */
const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/\u00ad/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .toLowerCase()

const COMMON = new Set(
  "the and for with from that this these those was were are has have had not but its their his her our your who whom which what when where why how than then there into onto over under about after before between during through per each any all some more most much many such other did does done can could would should may might will shall been being out off own".split(
    " ",
  ),
)

/** The words of a wording that say something, less a plural's ending, since a term matches from a word's start. */
const wordsOf = (wording: string) => [
  ...new Set(
    (wording.match(/[\p{L}\p{N}]+(?:[.,'][\p{L}\p{N}]+)*/gu) ?? []).flatMap((word) =>
      COMMON.has(word) || (word.length < 3 && !/\d/.test(word))
        ? []
        : [
            /^\p{L}{4,}ies$/u.test(word)
              ? word.slice(0, -3)
              : /^\p{L}{3,}[^s]s$/u.test(word)
                ? word.slice(0, -1)
                : word,
          ],
    ),
  ),
]

/** A percentage is written three ways, so any of them finds the others. */
const PERCENT = /^(?:%|per ?cent(?:age)?|pct\.?)$/

function expression(term: string) {
  if (PERCENT.test(term)) return /%|\bper ?cent|\bpct\b/
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // A number ends where it ends: 20.1 is not in 20.15, nor 198 in 1983.
  return new RegExp(
    `${/^[\p{L}\p{N}]/u.test(term) ? "(?<![\\p{L}\\p{N}])" : ""}${escaped}${/\d$/.test(term) ? "(?![\\d]|[.,]\\d)" : ""}`,
    "u",
  )
}

interface Wording {
  readonly whole: number
  readonly words: readonly number[]
}

/** The distinct terms of a request: each wording whole, and at half its weight each word of a longer one. */
function compile(terms: Terms) {
  const list: { readonly expression: RegExp; weight: number }[] = []
  const at = new Map<string, number>()
  const add = (term: string, weight: number) => {
    const known = at.get(term)
    if (known !== undefined) {
      list[known]!.weight = Math.max(list[known]!.weight, weight)
      return known
    }
    at.set(term, list.length)
    return list.push({ expression: expression(term), weight }) - 1
  }
  const read = (wordings: readonly string[]) =>
    wordings.flatMap((item): Wording[] => {
      const wording = plain(item).trim()
      if (wording === "") return []
      const words = wordsOf(wording)
      return [
        {
          whole: add(wording, 1),
          words: PERCENT.test(wording) ? [] : words.map((word) => add(word, word === wording ? 1 : 0.5)),
        },
      ]
    })
  return { what: read(terms.what), when: read(terms.when), unit: read(terms.unit), list }
}

/** True when a wording says something to search for: a word or a number, not only common words or marks. */
export const searchable = (wording: string) => wordsOf(plain(wording)).length > 0

interface Unit {
  readonly node: Tree.Node
  readonly text: string
  readonly context: string
  /** The table a cell is in, by its first cell's place in the text; undefined outside a table. */
  readonly table: number | undefined
}

/** How many cells on each side of a table's cell are read with it: an HTML table stores each cell as a block. */
const CELLS = 12

const units = new WeakMap<Tree.Structure, readonly Unit[]>()
const KINDS = new Set<Tree.NodeKind>(["heading", "paragraph", "list-item", "quote", "table"])

function unitsOf(tree: Tree.Structure) {
  const cached = units.get(tree)
  if (cached !== undefined) return cached
  const blocks = tree.nodes.filter((node) => KINDS.has(node.kind))
  let first = 0
  const found = blocks.map((node, index): Unit => {
    const cell = node.kind === "table"
    if (cell && blocks[index - 1]?.kind !== "table") first = index
    return {
      node,
      text: plain(node.text),
      // A cell seldom says what it measures: the cells around it do, or the line printed above its table.
      context: plain([...node.heading, ...(cell ? around(blocks, index, first) : [])].join(" ")),
      table: cell ? blocks[first]!.start : undefined,
    }
  })
  units.set(tree, found)
  return found
}

/** What is printed around a cell: the block above its table and the cells near it. */
function around(blocks: readonly Tree.Node[], index: number, first: number) {
  const next = blocks.slice(index + 1, index + 1 + CELLS)
  const end = next.findIndex((node) => node.kind !== "table")
  return [
    ...(first === 0 ? [] : [blocks[first - 1]!]),
    ...blocks.slice(Math.max(first, index - CELLS), index),
    ...(end === -1 ? next : next.slice(0, end)),
  ].map((node) => node.text)
}

/** How many of a wording's words a passage must hold to be about it. */
const enough = (words: number) => Math.min(words, 2)

/** Sweeps the texts for the terms: every text is read, and the best passages of the best sources come back. */
export function run(reader: Store.Reader, input: { readonly texts: readonly Text[]; readonly terms: Terms }): Result {
  const graph = reader.graph()
  const { what, when, unit, list } = compile(input.terms)
  const rows = input.texts.flatMap((text) => {
    const title = plain(text.title)
    const titled = list.map((term) => term.expression.test(title))
    return unitsOf(Workspace.treeFor(reader, graph.get(text.representation, "representation"))).map((item) => ({
      text,
      node: item.node,
      table: item.table,
      own: list.map((term) => term.expression.test(item.text)),
      near: list.map((term, index) => titled[index]! || term.expression.test(item.context)),
    }))
  })
  const weights = list.map(
    (term, index) =>
      term.weight *
      Math.log(
        1 +
          rows.length /
            Math.max(
              1,
              rows.reduce((sum, row) => sum + Number(row.own[index]), 0),
            ),
      ),
  )
  const scored = rows.flatMap((row) => {
    const has = (index: number) => row.own[index]! || row.near[index]!
    // Some of a wording's words do for the wording: a source seldom prints a phrase as the model put it.
    const said = (wording: Wording) =>
      has(wording.whole) ||
      (wording.words.length > 0 && wording.words.filter(has).length >= enough(wording.words.length))
    if (!row.own.some(Boolean)) return []
    if (!what.some(said) && !(when.some(said) && unit.some(said))) return []
    const score = weights.reduce(
      (sum, weight, index) => sum + (row.own[index] ? weight : row.near[index] ? weight / 2 : 0),
      0,
    )
    return [{ ...row, score: Number(score.toFixed(6)) }]
  })
  const order = (a: (typeof scored)[number], b: (typeof scored)[number]) =>
    b.score - a.score || a.node.start - b.node.start
  const sources = [...Map.groupBy(scored, (row) => row.text.short).values()]
    .map((found) => {
      // Of one table, the cell that matches best: its neighbours match alike and are printed with it.
      const tables = new Set<number>()
      return found.toSorted(order).filter((row) => {
        if (row.table === undefined) return true
        return !tables.has(row.table) && tables.add(row.table)
      })
    })
    .toSorted((a, b) => b[0]!.score - a[0]!.score || (a[0]!.text.short < b[0]!.text.short ? -1 : 1))
  return {
    shown: sources.slice(0, SOURCES).map((found) => ({
      source: found[0]!.text.source,
      short: found[0]!.text.short,
      title: found[0]!.text.title,
      passages: found.slice(0, PASSAGES).map((row) => ({
        address: `${row.text.short}:${row.node.section}/p${row.node.paragraph}`,
        start: row.node.start,
        end: row.node.end,
        score: row.score,
      })),
    })),
    matched: sources.length,
    searched: input.texts.length,
  }
}

/** A passage is printed up to this many characters: the run of sentences around the one that matches best. */
export const CLIP = 600

export interface Excerpt {
  /** Numbered as `library_read` numbers them, so one can be quoted from here. */
  readonly sentences: readonly { readonly number: number; readonly text: string }[]
  /** False when the passage goes on past what is given. */
  readonly whole: boolean
  /** For a table's cell, what is printed around it. */
  readonly beside?: string
}

/** The part of a passage to print. */
export function excerpt(reader: Store.Reader, text: Text, address: string, terms: Terms): Excerpt {
  const { section, paragraph } = Workspace.parseAddress(address)
  if (section === undefined || paragraph === undefined) return { sentences: [], whole: true }
  const tree = Workspace.treeFor(reader, reader.graph().get(text.representation, "representation"))
  const sentences = Tree.sentenceAt(tree, { section, paragraph })
  if (sentences.length === 0) return { sentences: [], whole: true }
  const blocks = tree.nodes.filter((node) => KINDS.has(node.kind))
  const index = blocks.findIndex((node) => node.section === section && node.paragraph === paragraph)
  const cell = blocks[index]?.kind === "table"
  const first = cell
    ? index -
      blocks
        .slice(0, index)
        .reverse()
        .findIndex((node) => node.kind !== "table")
    : index
  const beside = cell ? around(blocks, index, first > index ? 0 : first).join(" | ") : ""
  const { list } = compile(terms)
  const score = sentences.map((sentence) => {
    const own = plain(sentence.text)
    return list.reduce((sum, term) => sum + (term.expression.test(own) ? term.weight : 0), 0)
  })
  const best = score.indexOf(Math.max(...score))
  let from = best
  let to = best + 1
  let size = sentences[best]!.text.length
  while (from > 0 || to < sentences.length) {
    const before = from > 0 ? sentences[from - 1]!.text.length : Infinity
    const after = to < sentences.length ? sentences[to]!.text.length : Infinity
    // Grow towards the neighbour that matches better, the next one when they match alike.
    const back = before + size <= CLIP && (after + size > CLIP || (score[from - 1] ?? 0) > (score[to] ?? 0))
    if (!back && after + size > CLIP) break
    size += back ? before : after
    if (back) from -= 1
    else to += 1
  }
  return {
    sentences: sentences.slice(from, to).map((item) => ({ number: item.sentence ?? 1, text: clip(item.text, list) })),
    whole: from === 0 && to === sentences.length && size <= CLIP,
    ...(beside === "" ? {} : { beside: beside.length <= CLIP ? beside : `${beside.slice(0, CLIP)} …` }),
  }
}

/** One long sentence, such as a whole table, is cut to the stretch around its rarest match. */
function clip(text: string, list: ReturnType<typeof compile>["list"]) {
  if (text.length <= CLIP) return text
  const lowered = text.toLowerCase()
  const places = list.flatMap((term) => {
    const at = lowered.search(term.expression)
    return at === -1 ? [] : [{ at, weight: term.weight }]
  })
  const center = places.toSorted((a, b) => b.weight - a.weight)[0]?.at ?? 0
  const from = Math.max(0, Math.min(center - CLIP / 2, text.length - CLIP))
  return `${from === 0 ? "" : "… "}${text.slice(from, from + CLIP)}${from + CLIP >= text.length ? "" : " …"}`
}
