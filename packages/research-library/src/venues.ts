export * as Venues from "./venues.js"

import { Canonical, type Graph, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Receipt } from "./receipt.js"

/**
 * A list of venues the researcher flags as predatory or hijacked, which the authority card checks each work against
 * (#59). None ships with the library: no list is open, authoritative and licensed for reuse, so the researcher chooses
 * one and imports it, and the record keeps it.
 *
 * The list is stored as a program artifact with no inputs, written by a `library.venues` receipt. A card reads the
 * newest list at its record position, so a rating replayed at the same position reads the same list, and the rating
 * names the list's artifact among the answers it read.
 *
 * An entry names a venue by ISSN, by the host of the work's landing page, or both. A hijacked journal usually copies
 * the real journal's ISSN, so a hijacked entry should name the clone's domain, not the ISSN: an ISSN entry would flag
 * the real journal too.
 */

export const TRANSFORMATION = "library.venue-list@1"
export const SCHEMA = "library-venue-list@1"
export const TOOL = "library.venues"
export const VERSION = "1"

export interface Entry {
  /** An ISSN in its printed form, NNNN-NNNC. */
  readonly issn?: string
  /** A host name, lower case, without `www.`. A landing page on this host or a subdomain of it matches. */
  readonly domain?: string
  /** Why the list names it, as the list says. */
  readonly reason?: string
}

export interface List {
  /** The list's name, as ratings quote it. */
  readonly name: string
  /** Where the list came from: a URL, a citation, or the researcher's own note. */
  readonly source: string
  /** When the researcher took the list from its source (ISO date), if known. */
  readonly retrieved?: string
  /** The list's licence or terms of use, if known. */
  readonly licence?: string
  readonly entries: readonly Entry[]
}

/** An ISSN in its printed form, or undefined when it is not eight digits (the last may be X). */
export function normalIssn(value: string) {
  const compact = value.replace(/[^0-9xX]/g, "").toUpperCase()
  return /^[0-9]{7}[0-9X]$/.test(compact) ? `${compact.slice(0, 4)}-${compact.slice(4)}` : undefined
}

/** A host name as entries hold it: lower case, no port, no `www.`. Undefined when it is not a host name. */
export function normalDomain(value: string) {
  const host = (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? safeHost(value) : value.split("/")[0]!.split(":")[0])
    ?.toLowerCase()
    .replace(/^www\./, "")
    .replace(/\.$/, "")
  return host !== undefined && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : undefined
}

function safeHost(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/**
 * Reads a list from JSON (`{ name, source, retrieved?, licence?, entries: [{ issn?, domain?, reason? }] }`), with each
 * ISSN and domain normalized, duplicates merged and entries sorted, so the same list always has the same digest. An
 * entry that names neither a valid ISSN nor a valid domain is refused, naming it.
 */
export function parse(text: string): List {
  const value = JSON.parse(text) as unknown
  if (!isObject(value)) throw new Error("a venue list is a JSON object")
  const name = nonBlank(value.name, "name")
  const source = nonBlank(value.source, "source")
  if (!Array.isArray(value.entries) || value.entries.length === 0)
    throw new Error("a venue list needs a non-empty entries array")
  const entries = new Map<string, Entry>()
  value.entries.forEach((raw, index) => {
    if (!isObject(raw)) throw new Error(`entry ${index + 1} is not an object`)
    const issn = typeof raw.issn === "string" ? normalIssn(raw.issn) : undefined
    const domain = typeof raw.domain === "string" ? normalDomain(raw.domain) : undefined
    if (raw.issn !== undefined && issn === undefined)
      throw new Error(`entry ${index + 1}: ${String(raw.issn)} is not an ISSN`)
    if (raw.domain !== undefined && domain === undefined)
      throw new Error(`entry ${index + 1}: ${String(raw.domain)} is not a host name`)
    if (issn === undefined && domain === undefined)
      throw new Error(`entry ${index + 1} names neither an ISSN nor a domain`)
    const reason = typeof raw.reason === "string" && raw.reason.trim() !== "" ? raw.reason.trim() : undefined
    const entry: Entry = { ...(issn ? { issn } : {}), ...(domain ? { domain } : {}), ...(reason ? { reason } : {}) }
    const key = `${issn ?? ""} ${domain ?? ""}`
    entries.set(key, entries.get(key) ?? entry)
  })
  return {
    name,
    source,
    ...(typeof value.retrieved === "string" && value.retrieved.trim() !== ""
      ? { retrieved: value.retrieved.trim() }
      : {}),
    ...(typeof value.licence === "string" && value.licence.trim() !== "" ? { licence: value.licence.trim() } : {}),
    entries: [...entries.values()].toSorted((a, b) =>
      `${a.issn ?? ""} ${a.domain ?? ""}`.localeCompare(`${b.issn ?? ""} ${b.domain ?? ""}`),
    ),
  }
}

/**
 * Records `list` as the list cards check from now on, with the receipt of one `library.venues` call. A list that is the
 * same as the newest one stored writes nothing and returns that one.
 */
export function record(store: Store.Store, actor: Receipt.Actor, list: List) {
  const bytes = new TextEncoder().encode(Canonical.json(list))
  const previous = current(store, store.graph())
  if (previous !== undefined && Canonical.json(previous.list) === Canonical.json(list))
    return { artifact: previous.artifact, written: false }
  const started = Receipt.now(actor)
  const artifact = Receipt.program(store, actor, "artifact", {
    inputs: [],
    output: { digest: store.admit(bytes).digest, schema: SCHEMA, mediaType: "application/json" },
    transformation: TRANSFORMATION,
  }) as ResearchRecord.Revision<"artifact">
  Receipt.commit(
    store,
    actor,
    started,
    {
      tool: TOOL,
      version: VERSION,
      replay: "stored",
      input: list,
      output: { written: ResearchRecord.refOf(artifact) },
      schema: { input: SCHEMA, output: "library-venues-output@1" },
    },
    [artifact],
  )
  return { artifact, written: true }
}

/** The newest venue list at `asOfSeq`, if one was recorded. */
export function current(store: Store.Reader, graph: Graph.Graph, asOfSeq = graph.lastSeq) {
  const entries = graph.ofKind("artifact")
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.seq > asOfSeq) continue
    const artifact = entry.revision as ResearchRecord.Revision<"artifact">
    if (artifact.body.transformation !== TRANSFORMATION || artifact.body.output.schema !== SCHEMA) continue
    try {
      const list = parse(new TextDecoder().decode(store.readBlob(artifact.body.output.digest as Canonical.Digest)))
      return { artifact, list }
    } catch {
      continue
    }
  }
  return undefined
}

/** The entries of `list` that match a venue's ISSNs or a landing page's host. */
export function matches(list: List, venue: { readonly issns: readonly string[]; readonly host?: string }) {
  const issns = new Set(venue.issns.flatMap((item) => normalIssn(item) ?? []))
  const host = venue.host === undefined ? undefined : normalDomain(venue.host)
  return list.entries.filter(
    (entry) =>
      (entry.issn !== undefined && issns.has(entry.issn)) ||
      (entry.domain !== undefined &&
        host !== undefined &&
        (host === entry.domain || host.endsWith(`.${entry.domain}`))),
  )
}

function nonBlank(value: unknown, field: string) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`a venue list needs a ${field}`)
  return value.trim()
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
