export * as Find from "./find.js"

import { Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Tree } from "./tree.js"
import { Workspace } from "./workspace.js"

export interface Sentence {
  readonly address: string
  readonly text: string
  /** UTF-8 byte offsets into the representation's text: what a fragment's selector names. */
  readonly start: number
  readonly end: number
  /** The printed page the sentence starts on, for a text extracted from a PDF. */
  readonly page?: number
}

export interface Section {
  readonly section: number
  readonly heading: string
  readonly path: readonly string[]
  readonly paragraphs: number
  readonly sentences: number
}

export interface Outline {
  readonly source: Ref.Exact
  readonly short: string
  readonly title: string
  readonly representation: Ref.Exact | undefined
  readonly sections: readonly Section[]
  readonly note: string
}

/** The sections of a work's text, or a note saying it has none yet. */
export function outline(reader: Store.Reader, source: string | Ref.Exact): Outline {
  const graph = reader.graph()
  const entry = entryOf(graph, source)
  const located = Workspace.locate(reader, graph, entry)
  const base = { source: ResearchRecord.refOf(entry.source), short: entry.short, title: entry.title }
  if (located === undefined) return { ...base, representation: undefined, sections: [], note: noText(entry) }
  const sections = Map.groupBy(located.tree.nodes, (node) => node.section)
  return {
    ...base,
    representation: ResearchRecord.refOf(located.representation),
    sections: [...sections].map(([section, nodes]) => ({
      section,
      heading: headed(entry, nodes) ?? `Section ${section}`,
      path: nodes.at(-1)?.heading ?? [],
      paragraphs: new Set(
        nodes.filter((node) => node.kind !== "heading" && node.kind !== "sentence").map((node) => node.paragraph),
      ).size,
      sentences: nodes.filter((node) => node.kind === "sentence" && node.paragraph > 0).length,
    })),
    note: copyNote(located),
  }
}

/** A section's heading. One longer than titles run is a paragraph as often as not: how it opens, and where to read it. */
function headed(entry: Workspace.Entry, nodes: readonly Tree.Node[]) {
  const heading = nodes.find((node) => node.kind === "heading")
  const words = heading?.text.trim().split(/\s+/) ?? []
  if (heading === undefined || words.length <= 25) return heading?.text
  return `${words.slice(0, 25).join(" ")} … (${nodes.filter((node) => node.kind === "sentence" && node.paragraph === 0).length} sentences at ${Workspace.addressOf(entry, heading)})`
}

export interface Read {
  readonly source: Ref.Exact
  readonly short: string
  readonly representation: Ref.Exact
  readonly address: string
  readonly sentences: readonly Sentence[]
  readonly truncated: boolean
  readonly note: string
}

/**
 * Reads from an address onwards within its section, or a whole section. Every sentence carries its address. A work
 * named without a section is read from its start. A section that holds a heading alone, such as a line of a PDF that its
 * extraction made a section of, reads on into the next, so a work never looks unreadable (#56 live check: arXiv's license
 * line and side stamp) and prose stored as headings reads through.
 */
export function read(
  reader: Store.Reader,
  input: { readonly address: string; readonly section?: number; readonly limit?: number },
): Read {
  const graph = reader.graph()
  const position = Workspace.parseAddress(input.address)
  const located = textOf(reader, graph, entryOf(graph, position.short))
  const all = located.tree.nodes.filter((node) => node.kind === "sentence")
  const withText = [...new Set(all.map((node) => node.section))].toSorted((a, b) => a - b)
  const asked = position.section ?? input.section
  const section = asked ?? withText[0] ?? located.tree.nodes[0]?.section ?? 1
  // An address that names a paragraph under a heading is read where it points, even when nothing is there.
  const last =
    (position.paragraph ?? 0) > 0
      ? section
      : (all.find((node) => node.section >= section && node.paragraph > 0)?.section ?? withText.at(-1) ?? section)
  const sentences = all.filter((node) => node.section >= section && node.section <= last)
  const moved =
    asked === undefined || located.tree.nodes.some((node) => node.section === asked)
      ? ""
      : `the work has no section ${asked}${sentences.length === 0 ? "" : `, so this reads on from section ${sentences[0]!.section}`}`
  const found = sentences.findIndex(
    (node) =>
      node.section > section ||
      node.paragraph > (position.paragraph ?? -1) ||
      (node.paragraph === position.paragraph && (node.sentence ?? 0) >= (position.sentence ?? 0)),
  )
  const from = found === -1 ? sentences.length : found
  const limit = Math.max(1, Math.min(input.limit ?? 12, 200))
  const selected = sentences.slice(from, from + limit).map((node) => view(located, node))
  // Where to read on once this section is done: a read that stops at a section's end is not truncated.
  const ended = () => {
    if (from + selected.length < sentences.length) return ""
    const next = withText.find((item) => item > last)
    if (next !== undefined) return `section ${last} ends here; the next with text is section ${next}`
    return moved === "" ? "this is the end of the work's text" : ""
  }
  return {
    source: ResearchRecord.refOf(located.entry.source),
    short: located.entry.short,
    representation: ResearchRecord.refOf(located.representation),
    address: input.address,
    sentences: selected,
    truncated: from + selected.length < sentences.length,
    note: [moved, ended(), copyNote(located)].filter((line) => line !== "").join("; "),
  }
}

export interface Hit extends Sentence {
  readonly source: Ref.Exact
  readonly short: string
  readonly title: string
}

export interface Grep {
  readonly hits: readonly Hit[]
  readonly truncated: boolean
  readonly searched: number
}

/**
 * A model's pattern as a JavaScript regular expression. Models write Python's and PCRE's syntax too: leading inline
 * flags (`(?i)`), which JavaScript rejects, become flags, and `(?P<name>` becomes `(?<name>`. A pattern still not
 * valid fails with what to write instead, not the engine's bare message.
 */
export function pattern(source: string, ignoreCase: boolean) {
  const inline = /^\(\?([imsx]+)\)/.exec(source)
  const flags = new Set(inline?.[1] ?? "")
  if (ignoreCase) flags.add("i")
  // `(?P<` only where its `(` is not escaped: after an even number of backslashes, or none.
  const body = (inline === null ? source : source.slice(inline[0].length)).replace(
    /(^|[^\\])((?:\\\\)*)\(\?P</g,
    "$1$2(?<",
  )
  const refuse = (why: string) =>
    new Error(
      `${source} is not a JavaScript regular expression (${why}): use JavaScript syntax with no inline flags (matching ignores case unless ignoreCase is false), and escape ( ) [ ] . ? * + | \\ when you mean them literally`,
    )
  // Verbose mode (`x`) reads whitespace and `#` comments differently; JavaScript has none, so the pattern would
  // silently match something else.
  if (flags.has("x"))
    throw refuse("the verbose flag x has no JavaScript equivalent; write the pattern without spaces or comments")
  try {
    return new RegExp(body, [...flags].join(""))
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error))
  }
}

/** Sentences matching a regular expression, case-insensitive unless asked otherwise. */
export function grep(
  reader: Store.Reader,
  input: {
    readonly pattern: string
    readonly source?: string | Ref.Exact
    readonly ignoreCase?: boolean
    readonly limit?: number
  },
): Grep {
  const expression = pattern(input.pattern, input.ignoreCase !== false)
  const limit = Math.min(input.limit ?? 20, 200)
  const hits: Hit[] = []
  let matched = 0
  let searched = 0
  for (const located of texts(reader, input.source)) {
    const { sentences } = indexOf(located.tree)
    searched += sentences.length
    for (const node of sentences) {
      if (!expression.test(node.text)) continue
      if (matched++ >= limit) continue
      hits.push({
        ...view(located, node),
        source: ResearchRecord.refOf(located.entry.source),
        short: located.entry.short,
        title: located.entry.title,
      })
    }
  }
  return { hits, truncated: matched > limit, searched }
}

export interface Ranked {
  readonly address: string
  readonly text: string
  readonly source: Ref.Exact
  readonly short: string
  readonly title: string
  readonly score: number
  readonly page?: number
}

export interface Search {
  readonly hits: readonly Ranked[]
  readonly truncated: boolean
  readonly searched: number
}

const termsOf = (query: string) => [...new Set(query.toLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}/g) ?? [])]

/** The sentence that holds the most of a query's terms, the first of those that hold as many. */
export function closest<T extends { readonly text: string }>(sentences: readonly T[], query: string): T | undefined {
  const terms = termsOf(query)
  const held = sentences.map((item) => {
    const text = item.text.toLowerCase()
    return terms.filter((term) => text.includes(term)).length
  })
  return sentences[held.indexOf(Math.max(...held))]
}

/**
 * Lexical ranking over paragraphs and headings (TF-IDF without an index), which replays by running again. Every hit is
 * an exact paragraph or heading with an address.
 */
export function search(
  reader: Store.Reader,
  input: { readonly query: string; readonly source?: string | Ref.Exact; readonly limit?: number },
): Search {
  const terms = termsOf(input.query)
  if (terms.length === 0) return { hits: [], truncated: false, searched: 0 }
  const paragraphs = texts(reader, input.source).flatMap((located) =>
    indexOf(located.tree).paragraphs.map((paragraph) => ({ located, ...paragraph })),
  )
  // One pass counts every term in every paragraph; the weights need the counts of the whole library first.
  const counts = paragraphs.map((paragraph) => terms.map((term) => occurrences(paragraph.lowered, term)))
  const weights = terms.map((_, index) =>
    Math.log(
      1 +
        paragraphs.length /
          Math.max(
            counts.reduce((total, row) => total + (row[index] > 0 ? 1 : 0), 0),
            1,
          ),
    ),
  )
  const scored = paragraphs.flatMap((paragraph, row) => {
    const score = terms.reduce((total, _, index) => total + counts[row][index] * weights[index], 0)
    if (score <= 0) return []
    return [
      {
        paragraph,
        score: Number(score.toFixed(6)),
        address: Workspace.addressOf(paragraph.located.entry, paragraph.node),
      },
    ]
  })
  // Of a title and a text that match alike, the text comes first: it says something about the words.
  const title = (item: (typeof scored)[number]) => Number(item.paragraph.node.kind === "heading")
  const ranked = scored.toSorted(
    (a, b) => b.score - a.score || title(a) - title(b) || a.address.localeCompare(b.address),
  )
  const limit = Math.min(input.limit ?? 10, 100)
  // Only the hits returned are written out: a title is read from the record, which costs too much for every match.
  const hits = ranked.slice(0, limit).map(({ paragraph, score, address }) => {
    const entry = paragraph.located.entry
    return {
      address,
      text: paragraph.node.text,
      source: ResearchRecord.refOf(entry.source),
      short: entry.short,
      title: entry.title,
      score,
      ...pageOf(paragraph.located, paragraph.node),
    }
  })
  return { hits, truncated: ranked.length > limit, searched: paragraphs.length }
}

/** The sentences of an addressed paragraph with their numbers, as `read` addresses them. */
export function numbered(reader: Store.Reader, address: string) {
  const graph = reader.graph()
  const { short, section, paragraph } = Workspace.parseAddress(address)
  if (section === undefined || paragraph === undefined) return []
  return Tree.sentenceAt(textOf(reader, graph, entryOf(graph, short)).tree, { section, paragraph }).flatMap((node) =>
    node.sentence === undefined ? [] : [{ sentence: node.sentence, text: node.text }],
  )
}

/**
 * Decodes every work's text and readies it for grep and search, a work at a time, yielding between works so a server
 * stays responsive. Run when a record is opened, it makes the first search or grep as fast as later ones.
 */
export async function warm(reader: Store.Reader) {
  const graph = reader.graph()
  for (const entry of Workspace.entries(graph)) {
    const located = Workspace.locate(reader, graph, entry)
    if (located !== undefined) indexOf(located.tree)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

export interface Cites {
  readonly source: Ref.Exact
  readonly short: string
  readonly entries: readonly { readonly address: string; readonly text: string }[]
  readonly note: string
}

/** The reference list as printed. Matching an entry to a work in the library is left to a DOI lookup. */
export function cites(reader: Store.Reader, source: string | Ref.Exact): Cites {
  const graph = reader.graph()
  const located = textOf(reader, graph, entryOf(graph, source))
  const references = located.tree.nodes.filter((node) => node.kind === "reference")
  return {
    source: ResearchRecord.refOf(located.entry.source),
    short: located.entry.short,
    entries: references.map((node) => ({ address: Workspace.addressOf(located.entry, node), text: node.text })),
    note: references.length === 0 ? "no reference list was found in this text" : "",
  }
}

interface Index {
  readonly sentences: readonly Tree.Node[]
  readonly paragraphs: readonly { readonly node: Tree.Node; readonly lowered: string }[]
}

// What grep and search scan in a tree, kept as long as the tree is: decoded trees are cached by digest.
const indexes = new WeakMap<Tree.Structure, Index>()

function indexOf(tree: Tree.Structure): Index {
  const cached = indexes.get(tree)
  if (cached !== undefined) return cached
  const index: Index = {
    sentences: tree.nodes.filter((node) => node.kind === "sentence"),
    paragraphs: tree.nodes
      .filter((node) => ["heading", "paragraph", "list-item", "quote"].includes(node.kind))
      .map((node) => ({ node, lowered: node.text.toLowerCase() })),
  }
  indexes.set(tree, index)
  return index
}

/** Non-overlapping occurrences of a term, as `split(term).length - 1` counts them. */
function occurrences(text: string, term: string) {
  let count = 0
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + term.length)) count++
  return count
}

// Each tree's whole text, lower case, for `mentions`: kept as long as the tree is.
const lowered = new WeakMap<Tree.Structure, string>()

/**
 * True when any work in the library prints `needle` as a whole token (compared in lower case; trailing punctuation
 * aside), in any node: body, notes or reference list. Used to tell a DOI the library has seen from one a model made up.
 */
export function mentions(reader: Store.Reader, needle: string) {
  const wanted = needle.toLowerCase()
  if (wanted === "") return false
  return texts(reader, undefined).some((located) => {
    const tree = located.tree
    const text =
      lowered.get(tree) ??
      lowered
        .set(
          tree,
          tree.nodes
            .map((node) => node.text)
            .join("\n")
            .toLowerCase(),
        )
        .get(tree)!
    for (let index = text.indexOf(wanted); index !== -1; index = text.indexOf(wanted, index + 1))
      if (
        !/[a-z0-9._-]/.test(text[index - 1] ?? "") &&
        /^[.,;:)\]}]*([\s"'<>\\]|$)/.test(text.slice(index + wanted.length))
      )
        return true
    return false
  })
}

function texts(reader: Store.Reader, source: string | Ref.Exact | undefined) {
  const graph = reader.graph()
  const chosen = source === undefined ? Workspace.entries(graph) : [entryOf(graph, source)]
  return chosen.flatMap((entry) => {
    const located = Workspace.locate(reader, graph, entry)
    return located === undefined ? [] : [located]
  })
}

function entryOf(graph: Graph.Graph, source: string | Ref.Exact) {
  const entry = Workspace.find(graph, source)
  if (entry === undefined)
    throw new Error(`no work in the library is ${typeof source === "string" ? source : source.objectId}`)
  return entry
}

/**
 * Why a work has no text to read. A work added from its metadata alone has no copy, and none will appear: saying "yet"
 * only invites the same call again.
 */
export function noText(entry: Workspace.Entry) {
  return entry.copies.length === 0
    ? `${entry.short} is held as metadata only: no copy of its text was found when it was added, so there is nothing to read. Quote another work, or record what is missing as a gap`
    : `no text has been extracted for ${entry.short} yet`
}

function textOf(reader: Store.Reader, graph: Graph.Graph, entry: Workspace.Entry) {
  const located = Workspace.locate(reader, graph, entry)
  if (located === undefined) throw new Error(noText(entry))
  return located
}

function view(located: Workspace.Located, node: Tree.Node): Sentence {
  return {
    address: Workspace.addressOf(located.entry, node),
    text: node.text,
    start: node.start,
    end: node.end,
    ...pageOf(located, node),
  }
}

function pageOf(located: Workspace.Located, node: Tree.Node) {
  const page = Tree.pageAt(located.tree, node.start)
  return page === undefined ? {} : { page }
}

function copyNote(located: Workspace.Located) {
  const unverified = located.entry.source.body.identifiers
    .filter((each) => each.scheme === "doi-unverified")
    .map((each) => each.value)
  return [
    located.copy.body.content === "abstract"
      ? "this copy is an abstract only; every quote from it is flagged abstract-only"
      : "",
    unverified.length === 0
      ? ""
      : `the DOI given for this work (${unverified.join(", ")}) did not match this copy or could not be checked; the source needs review before it is cited by that DOI`,
  ]
    .filter((line) => line !== "")
    .join("; ")
}
