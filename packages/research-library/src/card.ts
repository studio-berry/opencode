export * as Card from "./card.js"

import { Canonical, type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Fetch } from "./fetch.js"
import { Match } from "./match.js"
import { Receipt } from "./receipt.js"
import { Resolve } from "./resolve.js"
import { Standing } from "./standing.js"
import { Venues } from "./venues.js"

/**
 * A source's authority card (board issue #59, part 1): what looked-up metadata says about a work's venue, reception,
 * standing, authors and field, with no model. Every field names the stored answer it was read from and when that
 * answer was retrieved. A field no answer gives is `unknown`, with the reason, and an unknown is never a failing grade.
 *
 * The answers are stored as they arrived, as program artifacts over the source, and the card is derived from them
 * when it is read, at a record position: the Crossref works and OpenAlex work answers `Standing` stores, plus the
 * OpenAlex venue (`VENUE`), the answer OpenAlex gave for another DOI when it merged versions (`VERSION_OF`), and a
 * service that did not know the DOI (`MISS`), and, for each of the first `AUTHORS_LOOKED_UP` authors the work names
 * with an OpenAlex id, that author's record (`AUTHOR`) and their works counted by field (`AUTHOR_WORKS`). The venue
 * flag reads the newest venue list the researcher recorded (`Venues`). Citing works are not looked up yet.
 */

export const VENUE = "library.card.openalex-source@1"
export const VENUE_SCHEMA = "openalex-source-response@1"
export const VERSION_OF = "library.card.openalex-version@1"
export const VERSION_OF_SCHEMA = "library-card-openalex-version@1"
export const MISS = "library.card.lookup-miss@1"
export const MISS_SCHEMA = "library-card-lookup-miss@1"
export const AUTHOR = "library.card.openalex-author@1"
export const AUTHOR_SCHEMA = "openalex-author-response@1"
export const AUTHOR_WORKS = "library.card.openalex-author-works@1"
export const AUTHOR_WORKS_SCHEMA = "library-card-openalex-author-works@1"
/** Authors past this many in a work's byline are not looked up: a large team would cost three requests each. */
export const AUTHORS_LOOKED_UP = 10
/** The citation count a work needs to count toward an author's cited works in a field. */
export const CITED_AT_LEAST = 10
export const TOOL = "library.card"
export const VERSION = "1"

// ---------------------------------------------------------------------------------------------------------------
// The card

export interface Known<T> {
  readonly value: T
  /** The stored answer it was read from. */
  readonly origin: Ref.Exact
  /** When that answer was retrieved: its receipt's start. */
  readonly retrieved?: string
  /** How the value was read, where it is not the answer's own word. */
  readonly basis?: string
}

export interface Unknown {
  readonly value: "unknown"
  readonly reason: string
}

export type Field<T> = Known<T> | Unknown

export interface Institution {
  readonly name: string
  /** ROR's organisation type, as OpenAlex gives it: education, government, facility, company, healthcare... */
  readonly type?: string
  readonly country?: string
}

export interface Author {
  readonly name: string
  readonly position?: string
  readonly openalex?: string
  readonly orcid?: string
  /** The institutions the work lists for the author: their affiliation at the time of the work. */
  readonly institutions: readonly Institution[]
  readonly affiliations: readonly string[]
}

/** What OpenAlex's author record says of an author: identity, output and affiliations over time. */
export interface AuthorRecord {
  /** The ORCID OpenAlex links the record to. A record without one may merge several people, or hold part of one. */
  readonly orcid?: string
  readonly works: number
  readonly citedBy: number
  readonly hIndex?: number
  /** The institutions OpenAlex lists for the author, with the years it lists them there. */
  readonly affiliations: readonly { readonly name: string; readonly type?: string; readonly years: readonly number[] }[]
}

/**
 * An author's works counted by OpenAlex field (keyed `fields/<n>`), as OpenAlex's group-by counts them, less the works
 * OpenAlex marks retracted: a retracted work is neither a peer-reviewed result nor a sign of respect.
 */
export interface AuthorWorks {
  /** Works in a venue OpenAlex counts as a core scholarly journal (CWTS's list), not retracted. */
  readonly core: Readonly<Record<string, { readonly name: string; readonly count: number }>>
  /** Works cited at least `citedAtLeast` times, not retracted. OpenAlex's counts include self-citations. */
  readonly cited: Readonly<Record<string, { readonly name: string; readonly count: number }>>
  readonly citedAtLeast: number
}

export interface Card {
  readonly source: string
  readonly doi?: string
  readonly lookups: {
    readonly crossref: Lookup
    readonly openalex: Lookup
    readonly venue: Lookup
  }
  readonly venue: {
    readonly name: Field<string>
    /** OpenAlex's source type: journal, repository, conference, book series, ebook platform... */
    readonly type: Field<string>
    readonly publisher: Field<string>
    readonly issn: Field<string>
    readonly inDoaj: Field<boolean>
    /** OpenAlex's `is_core`: the venue is on CWTS's list of core international scholarly journals. */
    readonly core: Field<boolean>
  }
  readonly work: {
    /** Crossref's type, such as journal-article or posted-content. */
    readonly crossrefType: Field<string>
    /** OpenAlex's type, such as article, review or preprint. */
    readonly openalexType: Field<string>
    /** The version OpenAlex holds as the primary copy: submittedVersion, acceptedVersion or publishedVersion. */
    readonly version: Field<string>
    readonly preprint: Field<boolean>
    /**
     * `stated`: a record says the venue reviews what it publishes (DOAJ lists only journals with peer review or
     * editorial quality control). `presumed`: a journal article in a venue OpenAlex counts as a core scholarly
     * journal, which the rubric may presume reviewed. `no`: a preprint. Peer review is otherwise rarely in metadata.
     */
    readonly peerReview: Field<"stated" | "presumed" | "no">
    readonly year: Field<number>
    /**
     * Whether the venue is on the venue list the researcher recorded (`Venues`), by ISSN or by the landing page's host.
     * Unknown when no list is recorded, or when neither an ISSN nor a landing page is on record.
     */
    readonly venueFlag: Field<boolean>
  }
  /** OpenAlex answered for another DOI of the same work: the version it merged this DOI into, such as the published one. */
  readonly publishedAs?: Known<{
    readonly doi: string
    readonly type?: string
    readonly version?: string
    readonly venue?: string
    readonly venueType?: string
    readonly core?: boolean
    /** OpenAlex's `is_retracted` for the published version. Its own notices are not looked up. */
    readonly retracted?: boolean
  }>
  readonly reception: {
    readonly citedBy: Field<number>
    /** Citations per year from the year of publication to the year the answer was retrieved, both counted. */
    readonly perYear: Field<number>
    /** OpenAlex's citation percentile among works of the same field and year, and its top 1% and 10% flags. */
    readonly percentile: Field<{ readonly value: number; readonly top1: boolean; readonly top10: boolean }>
    readonly fwci: Field<number>
    /** Years from publication to retrieval: under two is too new to read reception from. */
    readonly age: Field<number>
  }
  readonly standing: Standing.Read & { readonly history: ReturnType<typeof Standing.history> }
  /** The authors as the work lists them: names, ids and the institutions they gave, at the time of the work. */
  readonly authors: Field<readonly Author[]>
  /**
   * The looked-up record of each author with an OpenAlex id, keyed by that id (`A123`). Absent on a card read before
   * author records were looked up: a reader takes that as not looked up.
   */
  readonly authorRecords?: Readonly<Record<string, { readonly record: Field<AuthorRecord>; readonly works: Field<AuthorWorks> }>>
  /** The work's field, as OpenAlex classifies its primary topic. */
  readonly field: Field<{ readonly domain?: string; readonly field?: string; readonly subfield?: string; readonly topic?: string; readonly id?: string }>
  /** Crossref relations that name other works: corrections, reviews, comments and replies. */
  readonly relations: Field<readonly { readonly type: string; readonly id: string }[]>
}

/** What became of a lookup: answered (with when), not known to the service (a 404), or never asked. */
export type Lookup =
  | { readonly status: "answered"; readonly retrieved?: string }
  | { readonly status: "not-found"; readonly retrieved?: string }
  | { readonly status: "not-asked" }

const unknown = (reason: string): Unknown => ({ value: "unknown", reason })

// ---------------------------------------------------------------------------------------------------------------
// Asking

export interface Asked extends Standing.Asked {
  /** OpenAlex's venue record for the work's primary location, when OpenAlex named one. */
  readonly venue?: { readonly id: string; readonly answer: Standing.Answer }
  /** For each of the first authors with an OpenAlex id: their record, and their core and cited works by field. */
  readonly authors?: readonly AuthorAsked[]
}

export interface AuthorAsked {
  readonly id: string
  readonly record: Standing.Answer
  readonly core: Standing.Answer
  readonly cited: Standing.Answer
  readonly coreRetracted: Standing.Answer
  readonly citedRetracted: Standing.Answer
}

/** OpenAlex's sources endpoint, beside its works endpoint. */
export function sourcesEndpoint(works: string) {
  return works.replace(/works\/?$/, "sources/")
}

/** OpenAlex's authors endpoint, beside its works endpoint. */
export function authorsEndpoint(works: string) {
  return works.replace(/works\/?$/, "authors/")
}

/**
 * The OpenAlex query that counts an author's works by field: those in core journals, or those cited enough, and of
 * each, the retracted ones. The retracted ones are counted apart and taken off, because OpenAlex's `is_retracted:false`
 * filter does not filter (checked 2026-12-14: it returns the same count as no filter, while `is_retracted:true` does).
 */
export function authorWorksUrl(works: string, author: string, which: "core" | "cited", retracted = false) {
  const filter =
    which === "core"
      ? `authorships.author.id:${short(author)},primary_location.source.is_core:true`
      : `authorships.author.id:${short(author)},cited_by_count:>${CITED_AT_LEAST - 1}`
  return `${works.replace(/\/$/, "")}?filter=${filter}${retracted ? ",is_retracted:true" : ""}&group_by=primary_topic.field.id`
}

/**
 * Looks up the standing answers (`Standing.lookup`) and the OpenAlex venue the work's answer names. An answer the
 * caller already had is used as it is.
 */
export async function lookup(
  doi: string,
  options: Standing.LookupOptions,
  had: { readonly crossref?: Standing.Answer; readonly openalex?: Standing.Answer } = {},
): Promise<Asked> {
  const asked = await Standing.lookup(doi, options, had)
  const work = "bytes" in asked.openalex ? json(text(asked.openalex.bytes)) : undefined
  const works = options.openalex ?? Resolve.OPENALEX
  const get = (url: string) =>
    Fetch.get(url, options).then(
      (fetched): Standing.Answer => ({ bytes: fetched.bytes }),
      (error: unknown): Standing.Answer =>
        error instanceof Fetch.FetchError && error.status === 404
          ? { found: false }
          : { error: error instanceof Error ? error.message : String(error) },
    )
  const id = venueOf(work)
  const venue = id === undefined ? undefined : { id, answer: await get(`${sourcesEndpoint(works)}${short(id)}`) }
  const authors: AuthorAsked[] = []
  for (const author of authorIdsOf(work)) {
    const [record, core, cited, coreRetracted, citedRetracted] = await Promise.all([
      get(`${authorsEndpoint(works)}${short(author)}`),
      get(authorWorksUrl(works, author, "core")),
      get(authorWorksUrl(works, author, "cited")),
      get(authorWorksUrl(works, author, "core", true)),
      get(authorWorksUrl(works, author, "cited", true)),
    ])
    authors.push({ id: author, record, core, cited, coreRetracted, citedRetracted })
  }
  return { ...asked, ...(venue === undefined ? {} : { venue }), ...(authors.length === 0 ? {} : { authors }) }
}

/** The OpenAlex ids of the first `AUTHORS_LOOKED_UP` authors a work answer names, in byline order, once each. */
function authorIdsOf(work: unknown) {
  if (!isObject(work)) return []
  const ids = ((work as OpenAlexWork).authorships ?? [])
    .map((item) => item.author?.id)
    .filter((item): item is string => typeof item === "string" && item !== "")
  return [...new Set(ids.slice(0, AUTHORS_LOOKED_UP).map(short))]
}

/**
 * The revisions that record a lookup over `source`: the standing answers, the venue record when its id is the one
 * asked for, OpenAlex's answer for another DOI when it merged this one into it, and a note of each service that did
 * not know the DOI. An answer that is the same JSON as the newest one stored is not stored again.
 */
export function revisions(
  store: Store.Store,
  actor: Receipt.Actor,
  source: ResearchRecord.Revision<"source">,
  asked: Asked,
) {
  const standing = Standing.revisions(store, actor, source, asked)
  const notes = [...standing.notes]
  const written = [...standing.revisions]
  const graph = store.graph()
  const stored = storedOf(store, graph, source.objectId, graph.lastSeq)
  const wanted = Match.normalDoi(asked.doi)
  const artifact = (transformation: string, schema: string, bytes: Uint8Array) =>
    written.push(
      Receipt.program(store, actor, "artifact", {
        inputs: [ResearchRecord.refOf(source)],
        output: { digest: store.admit(bytes).digest, schema, mediaType: "application/json" },
        transformation,
      }) as ResearchRecord.Revision<"artifact">,
    )
  for (const service of ["crossref", "openalex"] as const) {
    const answer = asked[service]
    if (!("found" in answer)) continue
    const miss = { service, asked: asked.doi, status: "not-found" }
    const previous = stored.miss[service]
    if (previous !== undefined && Match.normalDoi(previous.parsed.asked) === wanted) continue
    artifact(MISS, MISS_SCHEMA, new TextEncoder().encode(Canonical.json(miss)))
  }
  if ("bytes" in asked.openalex) {
    const answer = json(text(asked.openalex.bytes)) as { doi?: unknown } | undefined
    const doi = typeof answer?.doi === "string" ? answer.doi : undefined
    if (answer !== undefined && doi !== undefined && Match.normalDoi(doi) !== wanted) {
      const wrapped = Canonical.json({ asked: asked.doi, answer })
      if (stored.versionOf === undefined || !Standing.sameJson(stored.versionOf.text, wrapped)) {
        artifact(VERSION_OF, VERSION_OF_SCHEMA, new TextEncoder().encode(wrapped))
        notes.push(`OpenAlex holds ${asked.doi} as a version of ${doi}, which the card records as the published version`)
      }
    }
  }
  if (asked.venue !== undefined) {
    const answer = asked.venue.answer
    if ("error" in answer) notes.push(`OpenAlex could not be asked about the venue ${asked.venue.id}: ${answer.error}`)
    if ("bytes" in answer) {
      const body = text(answer.bytes)
      const id = (json(body) as { id?: unknown } | undefined)?.id
      if (typeof id !== "string" || short(id) !== short(asked.venue.id))
        notes.push(`OpenAlex's answer about the venue ${asked.venue.id} names another venue, so it was not used`)
      else if (stored.venue === undefined || !Standing.sameJson(stored.venue.text, body))
        artifact(VENUE, VENUE_SCHEMA, answer.bytes)
    }
  }
  for (const author of asked.authors ?? []) {
    const record = author.record
    if ("error" in record) notes.push(`OpenAlex could not be asked about the author ${author.id}: ${record.error}`)
    if ("bytes" in record) {
      const body = text(record.bytes)
      const id = (json(body) as { id?: unknown } | undefined)?.id
      const previous = stored.author[short(author.id)]
      if (typeof id !== "string" || short(id) !== short(author.id))
        notes.push(`OpenAlex's answer about the author ${author.id} names another author, so it was not used`)
      else if (previous === undefined || !Standing.sameJson(previous.text, body)) artifact(AUTHOR, AUTHOR_SCHEMA, record.bytes)
    }
    const counts = [author.core, author.cited, author.coreRetracted, author.citedRetracted]
    if (counts.every((answer) => "bytes" in answer)) {
      const [core, cited, coreRetracted, citedRetracted] = counts.map((answer) => json(text((answer as { bytes: Uint8Array }).bytes)))
      if ([core, cited, coreRetracted, citedRetracted].every(isObject)) {
        const wrapped = Canonical.json({ author: short(author.id), citedAtLeast: CITED_AT_LEAST, core, cited, coreRetracted, citedRetracted })
        const previous = stored.authorWorks[short(author.id)]
        if (previous === undefined || !Standing.sameJson(previous.text, wrapped))
          artifact(AUTHOR_WORKS, AUTHOR_WORKS_SCHEMA, new TextEncoder().encode(wrapped))
      } else notes.push(`OpenAlex's counts of the works of ${author.id} could not be read, so they were not used`)
    } else if (!counts.every((answer) => "found" in answer))
      notes.push(`OpenAlex could not count the works of ${author.id} by field`)
  }
  return { revisions: written as ResearchRecord.Revision<"artifact">[], notes }
}

/**
 * Looks up the cards of `sources` (every source with a confirmed DOI, when none are named) and commits the answers
 * with the receipt of one `library.card` call. A source with no confirmed DOI is reported, not looked up.
 */
export async function refresh(
  store: Store.Store,
  sources: readonly string[] | undefined,
  options: Standing.LookupOptions & Receipt.Actor,
) {
  const started = Receipt.now(options)
  const graph = store.graph()
  const ids =
    sources !== undefined
      ? [...new Set(sources)]
      : [
          ...new Set(
            graph
              .ofKind("source")
              .filter((entry) => graph.isHead(entry))
              .map((entry) => entry.revision.objectId),
          ),
        ]
  const results: { source: string; doi?: string; asked: boolean; notes: readonly string[] }[] = []
  const written: ResearchRecord.Revision<"artifact">[] = []
  for (const id of ids) {
    const head = graph.latest(id)?.revision
    if (head === undefined || head.kind !== "source") throw new Error(`no source has the id ${id}`)
    const doi = Standing.doisOf(graph, id)[0]
    if (doi === undefined) {
      results.push({ source: id, asked: false, notes: ["the source has no confirmed DOI, so nothing can be looked up"] })
      continue
    }
    const made = revisions(store, options, head as ResearchRecord.Revision<"source">, await lookup(doi, options))
    written.push(...made.revisions)
    results.push({ source: id, doi, asked: true, notes: made.notes })
  }
  const committed = Receipt.commit(
    store,
    options,
    started,
    {
      tool: TOOL,
      version: VERSION,
      replay: "stored",
      input: { sources: sources ?? "all" },
      output: { sources: results, written: written.map(ResearchRecord.refOf) },
      schema: { input: "library-card-input@1", output: "library-card-output@1" },
    },
    written,
  )
  const after = store.graph()
  return {
    receipt: committed.receipt,
    sources: results.map((item) => {
      const standing = Standing.read(store, after, item.source)
      return { ...item, status: standing.status, detail: Standing.describe(standing) }
    }),
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Reading

type OpenAlexWork = {
  readonly id?: string
  readonly doi?: string
  readonly type?: string
  readonly publication_year?: number
  readonly primary_location?: {
    readonly version?: string | null
    readonly source?: {
      readonly id?: string
      readonly display_name?: string
      readonly type?: string
      readonly issn_l?: string | null
      readonly is_in_doaj?: boolean
      readonly is_core?: boolean
      readonly host_organization_name?: string | null
    } | null
  } | null
  readonly authorships?: readonly {
    readonly author_position?: string
    readonly author?: { readonly id?: string; readonly display_name?: string; readonly orcid?: string | null }
    readonly institutions?: readonly { readonly display_name?: string; readonly type?: string | null; readonly country_code?: string | null }[]
    readonly raw_affiliation_strings?: readonly string[]
  }[]
  readonly cited_by_count?: number
  readonly fwci?: number | null
  readonly citation_normalized_percentile?: {
    readonly value?: number
    readonly is_in_top_1_percent?: boolean
    readonly is_in_top_10_percent?: boolean
  } | null
  readonly primary_topic?: {
    readonly id?: string
    readonly display_name?: string
    readonly subfield?: { readonly display_name?: string }
    readonly field?: { readonly id?: string; readonly display_name?: string }
    readonly domain?: { readonly display_name?: string }
  } | null
}

type OpenAlexAuthor = {
  readonly id?: string
  readonly orcid?: string | null
  readonly works_count?: number
  readonly cited_by_count?: number
  readonly summary_stats?: { readonly h_index?: number } | null
  readonly affiliations?: readonly {
    readonly institution?: { readonly display_name?: string; readonly type?: string | null } | null
    readonly years?: readonly number[]
  }[]
}

type GroupBy = { readonly group_by?: readonly { readonly key?: string; readonly key_display_name?: string; readonly count?: number }[] }

type StoredAuthorWorks = {
  readonly author: string
  readonly citedAtLeast?: number
  readonly core?: GroupBy
  readonly cited?: GroupBy
  readonly coreRetracted?: GroupBy
  readonly citedRetracted?: GroupBy
}

type OpenAlexSource = {
  readonly id?: string
  readonly display_name?: string
  readonly type?: string
  readonly issn_l?: string | null
  readonly is_in_doaj?: boolean
  readonly is_core?: boolean
  readonly host_organization_name?: string | null
  readonly issn?: readonly string[] | null
}

/** A source's card at `asOfSeq`, from the newest stored answer of each kind for its confirmed DOI. Pure over the record. */
export function read(store: Store.Reader, graph: Graph.Graph, sourceObjectId: string, asOfSeq = graph.lastSeq): Card {
  const standing = Standing.read(store, graph, sourceObjectId, asOfSeq)
  const answers = Standing.answers(store, graph, sourceObjectId, asOfSeq)
  const stored = storedOf(store, graph, sourceObjectId, asOfSeq)
  const retrieved = (artifact: ResearchRecord.Revision<"artifact">) => {
    const writer = graph.writers(ResearchRecord.refOf(artifact)).at(0)?.revision
    return writer?.kind === "receipt" ? writer.body.at.started : undefined
  }
  const from = <T>(artifact: ResearchRecord.Revision<"artifact"> | undefined, value: T | undefined | null, reason: string, basis?: string): Field<T> =>
    artifact === undefined || value === undefined || value === null
      ? unknown(reason)
      : {
          value,
          origin: ResearchRecord.refOf(artifact),
          ...(retrieved(artifact) === undefined ? {} : { retrieved: retrieved(artifact)! }),
          ...(basis === undefined ? {} : { basis }),
        }

  const crossrefArtifact = answers.crossref?.artifact
  const crossref = crossrefArtifact === undefined ? undefined : (json(blobText(store, crossrefArtifact)) as { message?: Record<string, unknown> } | undefined)?.message
  const openalexArtifact = answers.openalex?.artifact
  const work = openalexArtifact === undefined ? undefined : (json(blobText(store, openalexArtifact)) as OpenAlexWork | undefined)
  const venueId = work?.primary_location?.source?.id
  const venueStored = stored.venue !== undefined && venueId !== undefined && short(stored.venue.parsed.id ?? "") === short(venueId) ? stored.venue : undefined
  const venue = venueStored?.parsed
  const lookupOf = (artifact: ResearchRecord.Revision<"artifact"> | undefined, miss: { artifact: ResearchRecord.Revision<"artifact"> } | undefined): Lookup => {
    const answered = artifact === undefined ? -1 : graph.entry(ResearchRecord.refOf(artifact)).seq
    const missed = miss === undefined ? -1 : graph.entry(ResearchRecord.refOf(miss.artifact)).seq
    if (answered < 0 && missed < 0) return { status: "not-asked" }
    if (missed > answered) return { status: "not-found", ...(retrieved(miss!.artifact) === undefined ? {} : { retrieved: retrieved(miss!.artifact)! }) }
    return { status: "answered", ...(retrieved(artifact!) === undefined ? {} : { retrieved: retrieved(artifact!)! }) }
  }
  const dois = new Set(Standing.doisOf(graph, sourceObjectId, asOfSeq).map(Match.normalDoi))
  const misses = {
    crossref: stored.miss.crossref !== undefined && dois.has(Match.normalDoi(stored.miss.crossref.parsed.asked)) ? stored.miss.crossref : undefined,
    openalex: stored.miss.openalex !== undefined && dois.has(Match.normalDoi(stored.miss.openalex.parsed.asked)) ? stored.miss.openalex : undefined,
  }
  const merged = stored.versionOf !== undefined && dois.has(Match.normalDoi(stored.versionOf.parsed.asked)) && stored.versionOf.parsed.answer !== undefined ? stored.versionOf : undefined
  // OpenAlex answered with the work it merged this DOI into: asked and answered, though not about this version.
  const openalexAnswered = openalexArtifact ?? merged?.artifact
  const lookups = {
    crossref: lookupOf(crossrefArtifact, misses.crossref),
    openalex: lookupOf(openalexAnswered, misses.openalex),
    venue: venueStored === undefined ? ({ status: "not-asked" } as const) : lookupOf(venueStored.artifact, undefined),
  }
  const noWork =
    dois.size === 0 ? "the source has no confirmed DOI, so nothing was looked up"
    : lookups.openalex.status === "not-found" ? "OpenAlex does not know this DOI"
    : openalexArtifact === undefined && merged !== undefined ? "OpenAlex holds this DOI as a version of another work and answered only for that work"
    : openalexArtifact === undefined && lookups.openalex.status === "answered" ? "OpenAlex's answer for this DOI was not stored (it said nothing of retraction, or could not be read)"
    : "OpenAlex was not asked about this DOI"
  const noCrossref = dois.size === 0 ? "the source has no confirmed DOI, so nothing was looked up" : lookups.crossref.status === "not-found" ? "Crossref does not know this DOI" : "Crossref was not asked about this DOI"
  const noVenue = work === undefined ? noWork : venueId === undefined ? "OpenAlex names no venue for this work" : "OpenAlex's record of the venue was not looked up"

  // The venue as the venue record gives it, else as the work's own answer summarises it.
  const venueField = <T>(key: keyof OpenAlexSource, workValue: T | undefined | null): Field<T> => {
    const own = venue?.[key] as T | undefined | null
    if (own !== undefined && own !== null) return from<T>(venueStored?.artifact, own, noVenue)
    return from<T>(openalexArtifact, workValue, noVenue, "as OpenAlex's work record summarises the venue")
  }
  const source = work?.primary_location?.source ?? undefined
  const venueType = venueField<string>("type", source?.type)
  const inDoaj = venueField<boolean>("is_in_doaj", source?.is_in_doaj)
  const core = venueField<boolean>("is_core", source?.is_core)

  const crossrefType = from<string>(crossrefArtifact, typeof crossref?.type === "string" ? crossref.type : undefined, noCrossref)
  const openalexType = from<string>(openalexArtifact, work?.type, noWork)
  const version = from<string>(openalexArtifact, work?.primary_location?.version ?? undefined, noWork)
  const preprintBy =
    crossref?.type === "posted-content" ? { artifact: crossrefArtifact, basis: "Crossref registers it as posted content" }
    : work?.type === "preprint" ? { artifact: openalexArtifact, basis: "OpenAlex types it as a preprint" }
    : work?.primary_location?.version === "submittedVersion" && source?.type === "repository" && crossref?.type !== "journal-article" ? { artifact: openalexArtifact, basis: "its primary copy is a submitted version in a repository" }
    : undefined
  const preprint: Field<boolean> =
    preprintBy !== undefined ? from(preprintBy.artifact, true, noWork, preprintBy.basis)
    : work !== undefined || crossref !== undefined
      ? from(openalexArtifact ?? crossrefArtifact, false, noWork, work !== undefined && crossref !== undefined ? "neither Crossref nor OpenAlex types it as a preprint" : `${work !== undefined ? "OpenAlex" : "Crossref"} does not type it as a preprint; ${work !== undefined ? "Crossref" : "OpenAlex"} did not answer`)
    : unknown(noWork)
  const article = (crossref?.type === "journal-article" || work?.type === "article" || work?.type === "review")
  const journal = venueType.value === "journal"
  const peerReview: Field<"stated" | "presumed" | "no"> =
    preprint.value === true ? from(preprintBy!.artifact, "no" as const, noWork, "a preprint has not been through a journal's review")
    : journal && article && inDoaj.value === true ? from(venueStored?.artifact ?? openalexArtifact, "stated" as const, noVenue, "the journal is in DOAJ, which lists only journals with peer review or editorial quality control")
    : journal && article && core.value === true ? from(venueStored?.artifact ?? openalexArtifact, "presumed" as const, noVenue, "a journal article in a venue OpenAlex counts as a core scholarly journal; the metadata does not say it was reviewed")
    : unknown(work === undefined ? noWork : "no record says whether the work was peer reviewed")

  const issuedYear = yearOf(crossref?.issued)
  const year: Field<number> =
    issuedYear !== undefined ? from(crossrefArtifact, issuedYear, noCrossref, "the year Crossref says it was issued")
    : from(openalexArtifact, work?.publication_year, noWork, "OpenAlex's publication year")
  const retrievedYear = openalexArtifact === undefined ? undefined : Number(retrieved(openalexArtifact)?.slice(0, 4))
  const age = year.value !== "unknown" && retrievedYear !== undefined && Number.isFinite(retrievedYear) ? retrievedYear - year.value : undefined
  const citedBy = from<number>(openalexArtifact, work?.cited_by_count, noWork)
  const perYear =
    citedBy.value !== "unknown" && age !== undefined && age >= 0
      ? from(openalexArtifact, Math.round((citedBy.value / (age + 1)) * 10) / 10, noWork, `citations over the ${age + 1} calendar years from publication to retrieval`)
      : unknown(work === undefined ? noWork : "the publication year or the retrieval date is not known")
  const normalized = work?.citation_normalized_percentile
  const percentile =
    normalized === undefined || normalized === null || typeof normalized.value !== "number"
      ? unknown(work === undefined ? noWork : "OpenAlex gives no field-normalized percentile for this work (too new, or not a type it ranks)")
      : from(openalexArtifact, { value: normalized.value, top1: normalized.is_in_top_1_percent === true, top10: normalized.is_in_top_10_percent === true }, noWork)

  const authors: Field<readonly Author[]> =
    work?.authorships === undefined
      ? unknown(noWork)
      : from(openalexArtifact, work.authorships.map((item): Author => ({
          name: item.author?.display_name ?? "unnamed",
          ...(item.author_position === undefined ? {} : { position: item.author_position }),
          ...(item.author?.id === undefined ? {} : { openalex: item.author.id }),
          ...(item.author?.orcid ? { orcid: item.author.orcid } : {}),
          institutions: (item.institutions ?? []).map((institution) => ({
            name: institution.display_name ?? "unnamed",
            ...(institution.type ? { type: institution.type } : {}),
            ...(institution.country_code ? { country: institution.country_code } : {}),
          })),
          affiliations: item.raw_affiliation_strings ?? [],
        })), noWork, "as the work lists them, at the time of the work")

  const authorRecords = Object.fromEntries(
    authorIdsOf(work).map((id) => {
      const record = stored.author[id]
      const counted = stored.authorWorks[id]
      return [
        id,
        {
          record: from<AuthorRecord>(
            record?.artifact,
            record === undefined ? undefined : authorRecordOf(record.parsed),
            `OpenAlex's record of the author ${id} was not looked up, or the lookup failed`,
          ),
          works: from<AuthorWorks>(
            counted?.artifact,
            counted === undefined ? undefined : authorWorksOf(counted.parsed),
            `OpenAlex's counts of the works of ${id} by field were not looked up, or the lookup failed`,
            "OpenAlex's group-by counts over works listing the author, less those it marks retracted",
          ),
        },
      ]
    }),
  )

  const list = Venues.current(store, graph, asOfSeq)
  const crossrefIssns = Array.isArray(crossref?.ISSN) ? (crossref.ISSN as unknown[]).filter((item): item is string => typeof item === "string") : []
  const issns = [...new Set([...(venue?.issn ?? []), ...(venue?.issn_l ? [venue.issn_l] : []), ...(source?.issn_l ? [source.issn_l] : []), ...crossrefIssns])]
  const landing = (crossref?.resource as { primary?: { URL?: unknown } } | undefined)?.primary?.URL
  const host = typeof landing === "string" ? Venues.normalDomain(landing) : undefined
  const checked = [...(issns.length === 0 ? [] : [`ISSN ${issns.join(", ")}`]), ...(host === undefined ? [] : [`landing page host ${host}`])].join(" and ")
  const hits = list === undefined ? [] : Venues.matches(list.list, { issns, ...(host === undefined ? {} : { host }) })
  const venueFlag: Field<boolean> =
    list === undefined ? unknown("no list of predatory or hijacked venues is recorded")
    : checked === "" ? unknown(`neither the venue's ISSN nor the work's landing page is on record, so it cannot be checked against ${list.list.name}`)
    : from(list.artifact, hits.length > 0, "", hits.length > 0
        ? `on ${list.list.name}: ${hits.map((item) => [item.issn, item.domain].filter(Boolean).join(" / ") + (item.reason ? ` (${item.reason})` : "")).join("; ")}`
        : `${checked} not on ${list.list.name}`)

  const topic = work?.primary_topic
  const field =
    topic === undefined || topic === null
      ? unknown(work === undefined ? noWork : "OpenAlex gives the work no topic")
      : from(openalexArtifact, {
          ...(topic.domain?.display_name ? { domain: topic.domain.display_name } : {}),
          ...(topic.field?.display_name ? { field: topic.field.display_name } : {}),
          ...(topic.field?.id ? { id: topic.field.id } : {}),
          ...(topic.subfield?.display_name ? { subfield: topic.subfield.display_name } : {}),
          ...(topic.display_name ? { topic: topic.display_name } : {}),
        }, noWork, "OpenAlex's classification of the work's primary topic")

  const relation = crossref?.relation
  const relations: Field<readonly { type: string; id: string }[]> =
    crossref === undefined
      ? unknown(noCrossref)
      : from(crossrefArtifact, isObject(relation)
          ? Object.entries(relation).flatMap(([type, list]) =>
              (Array.isArray(list) ? list : []).flatMap((item) =>
                isObject(item) && typeof item.id === "string" ? [{ type, id: item.id }] : [],
              ),
            )
          : [], noCrossref)

  const other = merged?.parsed.answer as OpenAlexWork | undefined
  const publishedAs =
    merged === undefined || typeof other?.doi !== "string"
      ? undefined
      : (from(merged.artifact, {
          doi: other.doi.replace(/^https?:\/\/doi\.org\//i, ""),
          ...(other.type === undefined ? {} : { type: other.type }),
          ...(other.primary_location?.version ? { version: other.primary_location.version } : {}),
          ...(other.primary_location?.source?.display_name ? { venue: other.primary_location.source.display_name } : {}),
          ...(other.primary_location?.source?.type ? { venueType: other.primary_location.source.type } : {}),
          ...(typeof other.primary_location?.source?.is_core === "boolean" ? { core: other.primary_location.source.is_core } : {}),
          ...(typeof (other as { is_retracted?: unknown }).is_retracted === "boolean" ? { retracted: (other as { is_retracted: boolean }).is_retracted } : {}),
        }, "", "OpenAlex holds this DOI as a version of another work and answered with that work") as Known<NonNullable<Card["publishedAs"]>["value"]>)

  return {
    source: sourceObjectId,
    ...(standing.doi === undefined ? {} : { doi: standing.doi }),
    lookups,
    venue: {
      name: venueField<string>("display_name", source?.display_name),
      type: venueType,
      publisher: venueField<string>("host_organization_name", source?.host_organization_name),
      issn: venueField<string>("issn_l", source?.issn_l),
      inDoaj,
      core,
    },
    work: {
      crossrefType,
      openalexType,
      version,
      preprint,
      peerReview,
      year,
      venueFlag,
    },
    ...(publishedAs === undefined ? {} : { publishedAs }),
    reception: {
      citedBy,
      perYear,
      percentile,
      fwci: from<number>(openalexArtifact, work?.fwci ?? undefined, work === undefined ? noWork : "OpenAlex gives no FWCI for this work"),
      age: age === undefined || openalexArtifact === undefined ? unknown(work === undefined ? noWork : "the publication year is not known") : from(openalexArtifact, age, noWork, "years from publication to retrieval"),
    },
    standing: { ...standing, history: Standing.history(standing) },
    authors,
    authorRecords,
    field,
    relations,
  }
}

function authorRecordOf(parsed: OpenAlexAuthor): AuthorRecord {
  return {
    ...(parsed.orcid ? { orcid: parsed.orcid } : {}),
    works: parsed.works_count ?? 0,
    citedBy: parsed.cited_by_count ?? 0,
    ...(typeof parsed.summary_stats?.h_index === "number" ? { hIndex: parsed.summary_stats.h_index } : {}),
    affiliations: (parsed.affiliations ?? []).map((item) => ({
      name: item.institution?.display_name ?? "unnamed",
      ...(item.institution?.type ? { type: item.institution.type } : {}),
      years: [...(item.years ?? [])].toSorted((a, b) => a - b),
    })),
  }
}

function authorWorksOf(parsed: StoredAuthorWorks): AuthorWorks {
  const counts = (answer: GroupBy | undefined) =>
    new Map(
      (answer?.group_by ?? []).flatMap((item) =>
        typeof item.key === "string" && typeof item.count === "number"
          ? [[fieldKey(item.key), { name: item.key_display_name ?? item.key, count: item.count }] as const]
          : [],
      ),
    )
  const net = (all: GroupBy | undefined, retracted: GroupBy | undefined) => {
    const less = counts(retracted)
    return Object.fromEntries(
      [...counts(all)].map(([key, value]) => [key, { name: value.name, count: Math.max(0, value.count - (less.get(key)?.count ?? 0)) }]),
    )
  }
  return {
    core: net(parsed.core, parsed.coreRetracted),
    cited: net(parsed.cited, parsed.citedRetracted),
    citedAtLeast: parsed.citedAtLeast ?? CITED_AT_LEAST,
  }
}

/** An OpenAlex field id without its URL: `fields/33`. */
export function fieldKey(id: string) {
  return id.replace(/^https?:\/\/openalex\.org\//i, "").toLowerCase()
}

/** The card in a few lines, for agents and the CLI. Unknowns say why. */
export function lines(card: Card): string[] {
  const show = <T>(field: Field<T>, format: (value: T) => string = String) =>
    field.value === "unknown" ? `unknown (${(field as Unknown).reason})` : format(field.value as T)
  const venue = card.venue.name.value === "unknown" ? show(card.venue.name) : `${card.venue.name.value} (${show(card.venue.type)}${card.venue.publisher.value === "unknown" ? "" : `, ${card.venue.publisher.value}`})`
  const authors = card.authors.value === "unknown" ? show(card.authors) : `${card.authors.value.length} listed; ${card.authors.value.filter((item) => item.institutions.length > 0).length} with an institution`
  return [
    `venue: ${venue}; in DOAJ: ${show(card.venue.inDoaj)}; core journal: ${show(card.venue.core)}`,
    `work: ${show(card.work.openalexType)} (Crossref: ${show(card.work.crossrefType)}), ${show(card.work.version)}, year ${show(card.work.year)}; preprint: ${show(card.work.preprint)}; peer review: ${show(card.work.peerReview)}`,
    ...(card.publishedAs === undefined ? [] : [`published as ${card.publishedAs.value.doi}${card.publishedAs.value.venue === undefined ? "" : ` in ${card.publishedAs.value.venue}`}`]),
    `reception: ${show(card.reception.citedBy)} citations, ${show(card.reception.perYear)} a year; field percentile ${show(card.reception.percentile, (value) => `${Math.round(value.value * 100)}${value.top1 ? " (top 1%)" : value.top10 ? " (top 10%)" : ""}`)}`,
    `standing: ${Standing.describe(card.standing)}${card.standing.history.length > 1 ? `; all notices: ${card.standing.history.map((item) => `${item.kind} ${item.date ?? ""}`.trim()).join(", ")}` : ""}`,
    `authors: ${authors}${recordsLine(card)}`,
    `venue list: ${card.work.venueFlag.value === "unknown" ? show(card.work.venueFlag) : `${card.work.venueFlag.value ? "flagged" : "not flagged"} (${(card.work.venueFlag as Known<boolean>).basis})`}`,
    `field: ${show(card.field, (value) => [value.domain, value.field, value.subfield].filter((part) => part !== undefined).join(" > "))}`,
  ]
}

function recordsLine(card: Card) {
  const records = Object.values(card.authorRecords ?? {})
  if (records.length === 0) return ""
  const read = records.flatMap((item) => (item.record.value === "unknown" ? [] : [item.record.value]))
  return `; ${read.length} of ${records.length} author records looked up, ${read.filter((item) => item.orcid !== undefined).length} linked to an ORCID`
}

// ---------------------------------------------------------------------------------------------------------------
// Helpers

/** The newest stored venue, version-of and miss answers about a source at the fence. */
function storedOf(store: Store.Reader, graph: Graph.Graph, sourceObjectId: string, asOfSeq: number) {
  const found: {
    venue?: { artifact: ResearchRecord.Revision<"artifact">; text: string; parsed: OpenAlexSource }
    versionOf?: { artifact: ResearchRecord.Revision<"artifact">; text: string; parsed: { asked: string; answer?: unknown } }
    miss: Partial<Record<"crossref" | "openalex", { artifact: ResearchRecord.Revision<"artifact">; parsed: { service: string; asked: string } }>>
    author: Record<string, { artifact: ResearchRecord.Revision<"artifact">; text: string; parsed: OpenAlexAuthor }>
    authorWorks: Record<string, { artifact: ResearchRecord.Revision<"artifact">; text: string; parsed: StoredAuthorWorks }>
  } = { miss: {}, author: {}, authorWorks: {} }
  const entries = graph.referrers(sourceObjectId)
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (entry.seq > asOfSeq || entry.revision.kind !== "artifact") continue
    const artifact = entry.revision as ResearchRecord.Revision<"artifact">
    const transformation = artifact.body.transformation
    if (![VENUE, VERSION_OF, MISS, AUTHOR, AUTHOR_WORKS].includes(transformation)) continue
    const body = blobText(store, artifact)
    const parsed = json(body)
    if (!isObject(parsed) || body === undefined) continue
    if (transformation === VENUE && found.venue === undefined) found.venue = { artifact, text: body, parsed: parsed as OpenAlexSource }
    if (transformation === VERSION_OF && found.versionOf === undefined && typeof parsed.asked === "string")
      found.versionOf = { artifact, text: body, parsed: parsed as { asked: string; answer?: unknown } }
    if (transformation === MISS && (parsed.service === "crossref" || parsed.service === "openalex") && typeof parsed.asked === "string")
      found.miss[parsed.service] ??= { artifact, parsed: parsed as { service: string; asked: string } }
    if (transformation === AUTHOR && typeof parsed.id === "string")
      found.author[short(parsed.id)] ??= { artifact, text: body, parsed: parsed as OpenAlexAuthor }
    if (transformation === AUTHOR_WORKS && typeof parsed.author === "string")
      found.authorWorks[short(parsed.author)] ??= { artifact, text: body, parsed: parsed as StoredAuthorWorks }
  }
  return found
}

function venueOf(work: unknown) {
  if (!isObject(work)) return undefined
  const id = (work as OpenAlexWork).primary_location?.source?.id
  return typeof id === "string" && id !== "" ? id : undefined
}

/** An OpenAlex id without its URL: S49861241. */
function short(id: string) {
  return id.replace(/^https?:\/\/openalex\.org\//i, "").toUpperCase()
}

function yearOf(issued: unknown) {
  if (!isObject(issued)) return undefined
  const year = (issued["date-parts"] as unknown[][] | undefined)?.[0]?.[0]
  return typeof year === "number" && Number.isFinite(year) ? year : undefined
}

function text(bytes: Uint8Array) {
  return new TextDecoder().decode(bytes)
}

function blobText(store: Store.Reader, artifact: ResearchRecord.Revision<"artifact">) {
  try {
    return text(store.readBlob(artifact.body.output.digest as Canonical.Digest))
  } catch {
    return undefined
  }
}

function json(value: string | undefined): unknown {
  if (value === undefined) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
