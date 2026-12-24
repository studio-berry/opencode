export * as Workspace from "./workspace.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Tree } from "./tree.js"

/** A work in the library: its source's newest revision, a short address, and the copies and texts it has. */
export interface Entry {
  readonly source: ResearchRecord.Revision<"source">
  readonly short: string
  readonly title: string
  readonly copies: readonly ResearchRecord.Revision<"copy">[]
  readonly representations: readonly ResearchRecord.Revision<"representation">[]
}

/** A text to read: the representation, the copy it was extracted from, and its decoded structure tree. */
export interface Located {
  readonly entry: Entry
  readonly copy: ResearchRecord.Revision<"copy">
  readonly representation: ResearchRecord.Revision<"representation">
  readonly tree: Tree.Structure
}

/**
 * Every source in the library, in the order it was added. A source's short address is the shortest prefix, of at
 * least four characters, of its object id's random part that no earlier source took, so adding a work never changes
 * an address already written down. A graph never changes once read, so its entries are worked out once per graph.
 */
export function entries(graph: Graph.Graph): Entry[] {
  const cached = entryCache.get(graph)
  if (cached !== undefined) return cached
  // Most commits add quotes, claims and receipts, which leave the library as it was. The entries of the graph this
  // one extends are kept while every kind they are read from is unchanged (see `libraryOf`).
  const library = libraryOf(graph)
  const kept = libraries.get(library.key)
  if (kept !== undefined && sameLibrary(kept.library, library)) {
    entryCache.set(graph, kept.entries)
    return kept.entries
  }
  // Read from the graph's lists of each kind, so working the entries out costs the size of the library, not the record.
  const heads = <K extends ResearchRecord.Kind>(kind: K) =>
    graph
      .ofKind(kind)
      .filter((entry) => graph.isHead(entry))
      .map((entry) => entry.revision as ResearchRecord.Revision<K>)
  const copies = heads("copy")
  const representations = heads("representation")
  const sourceOfCopy = new Map(copies.map((copy) => [copy.objectId, copy.body.source.objectId]))
  const copiesBySource = Map.groupBy(copies, (copy) => copy.body.source.objectId)
  const representationsBySource = Map.groupBy(representations, (representation) =>
    sourceOfCopy.get(representation.body.copy.objectId),
  )
  const shorts = assignShorts(graph.ofKind("source").map((entry) => entry.revision.objectId))
  const found = heads("source").flatMap((revision) => {
    // Working out a title means reading the source's metadata, so it waits until something reads it: a search over
    // the whole library reads only its hits' titles.
    let title: string | undefined
    const entry: Entry = {
      source: revision,
      short: shorts.get(revision.objectId) ?? revision.objectId,
      get title() {
        if (title !== undefined) return title
        const value = Tier.citation(graph, ResearchRecord.refOf(revision), graph.lastSeq).title?.value
        return (title = typeof value === "string" ? value : revision.objectId)
      },
      copies: copiesBySource.get(revision.objectId) ?? [],
      representations: representationsBySource.get(revision.objectId) ?? [],
    }
    return [entry]
  })
  entryCache.set(graph, found)
  libraries.set(library.key, { library, entries: found })
  return found
}

/**
 * What a library's entries are read from: the graph's lists of sources, copies and texts, and of the judgments and
 * decisions a title can be amended by. A graph's list is shared with the graphs that extend it and only grows at its
 * end, so the same list, at the same length and ending in the same revision, holds the same revisions.
 */
const LIBRARY_KINDS = ["source", "copy", "representation", "judgment", "decision"] as const
function libraryOf(graph: Graph.Graph) {
  const lists = LIBRARY_KINDS.map((kind) => graph.ofKind(kind))
  return { key: lists[0], marks: lists.map((list) => ({ length: list.length, last: list.at(-1) })) }
}
function sameLibrary(a: ReturnType<typeof libraryOf>, b: ReturnType<typeof libraryOf>) {
  return a.marks.every((mark, index) => mark.length === b.marks[index].length && mark.last === b.marks[index].last)
}
const libraries = new WeakMap<object, { library: ReturnType<typeof libraryOf>; entries: Entry[] }>()

/**
 * Finds a source by its short address or by any ref to one of its revisions. A model often names a work by its
 * object id (`source-fb49322309774ec6`) or that id's random part instead of the short address (`fb49`): those name
 * the same work, so they find it too.
 */
export function find(graph: Graph.Graph, source: string | Ref.Exact): Entry | undefined {
  if (typeof source !== "string") return entries(graph).find((entry) => entry.source.objectId === source.objectId)
  const named = source.trim().toLowerCase()
  const random = named.startsWith("source-") ? named.slice("source-".length) : named
  return (
    entries(graph).find((entry) => entry.short === named || entry.short === random) ??
    entries(graph).find((entry) => {
      const own = entry.source.objectId.slice(entry.source.objectId.lastIndexOf("-") + 1)
      return random.length > entry.short.length && own.startsWith(random)
    })
  )
}

/** The text a work is read in: its most recently extracted representation. */
export function locate(reader: Store.Reader, graph: Graph.Graph, entry: Entry): Located | undefined {
  const representation = entry.representations.at(-1)
  if (representation === undefined) return undefined
  const copy = graph.get(representation.body.copy, "copy")
  return { entry, copy, representation, tree: treeOf(reader, representation.body.tree.digest as Canonical.Digest) }
}

/** The decoded tree of one exact text, whatever the library holds since. */
export const treeFor = (reader: Store.Reader, representation: ResearchRecord.Revision<"representation">) =>
  treeOf(reader, representation.body.tree.digest as Canonical.Digest)

const entryCache = new WeakMap<Graph.Graph, Entry[]>()

/**
 * Decoded trees, by digest, most recently used last. A tree is named by the hash of its bytes, so a cached tree is
 * the tree any reader would decode: the cache saves rehashing and decoding it on every search and grep. It holds
 * trees up to about `TREE_CACHE_BYTES` of stored JSON, which covers a 1,000-work library (gate 2.5, board #15).
 */
const trees = new Map<string, { readonly tree: Tree.Structure; readonly bytes: number }>()
let cachedBytes = 0
export const TREE_CACHE_BYTES = 512 * 1024 * 1024

/** Empties the tree cache: for measuring a cold read, and for tests. */
export function clearCache() {
  trees.clear()
  cachedBytes = 0
}

function treeOf(reader: Store.Reader, digest: Canonical.Digest): Tree.Structure {
  const cached = trees.get(digest)
  if (cached !== undefined) {
    trees.delete(digest)
    trees.set(digest, cached)
    return cached.tree
  }
  const bytes = reader.readBlob(digest)
  const tree = Tree.readable(Tree.decode(bytes))
  trees.set(digest, { tree, bytes: bytes.length })
  cachedBytes += bytes.length
  for (const [key, value] of trees) {
    if (cachedBytes <= TREE_CACHE_BYTES || key === digest) break
    trees.delete(key)
    cachedBytes -= value.bytes
  }
  return tree
}

/** The text of a located representation, as the bytes its fragments quote. */
export function text(reader: Store.Reader, located: Located) {
  return reader.readBlob(located.representation.body.blob as Canonical.Digest)
}

/** `short:section/pN[/sN]`: a passage's display address. The byte offsets in the tree are the authority. */
export function addressOf(entry: Entry, node: { section: number; paragraph: number; sentence?: number }) {
  return `${entry.short}:${node.section}/p${node.paragraph}${node.sentence === undefined ? "" : `/s${node.sentence}`}`
}

/** Parses `short:section/pN[/sN]`, or `short` alone; the work may also be named by its object id (see `find`). */
export function parseAddress(address: string) {
  const match = /^((?:source-)?[0-9a-z]{4,})(?::(\d+)(?:\/p(\d+)(?:\/s(\d+))?)?)?$/.exec(address.trim().toLowerCase())
  if (match === null) throw new Error(`an address looks like ab12:3/p2/s1, not ${address}`)
  return {
    short: match[1],
    section: match[2] === undefined ? undefined : Number(match[2]),
    paragraph: match[3] === undefined ? undefined : Number(match[3]),
    sentence: match[4] === undefined ? undefined : Number(match[4]),
  }
}

function assignShorts(objectIds: readonly string[]) {
  const taken = new Set<string>()
  return objectIds.reduce((shorts, objectId) => {
    if (shorts.has(objectId)) return shorts
    const random = objectId.slice(objectId.lastIndexOf("-") + 1)
    const length = [...Array(random.length).keys()]
      .map((index) => index + 4)
      .find((candidate) => candidate >= random.length || !taken.has(random.slice(0, candidate)))
    const short = random.slice(0, length)
    taken.add(short)
    return shorts.set(objectId, short)
  }, new Map<string, string>())
}
