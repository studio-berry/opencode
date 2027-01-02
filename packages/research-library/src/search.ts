export * as Search from "./search.js"

import { Option, Schema } from "effect"
import { Fetch } from "./fetch.js"

/**
 * Scholarly search with a second source.
 *
 * OpenAlex charges for search: $0.001 a query, out of $1 a day with a free key ($0.10 without one), reset at 00:00 UTC.
 * Its single-work lookups (DOI, open-access copies, standing, cards) cost nothing, so only search needs a second
 * source. Crossref is the second: free, no key, and already the library's citation service. Semantic Scholar is the
 * third: free, better ranking for a topic query, but about one request a second (with `S2_API_KEY`) or
 * a shared unkeyed pool without one.
 *
 * The two indexes rank differently and hold different works, so a search's results depend on which one answered. That
 * makes the source a variable of any comparison between runs: every result names the source that served it and the
 * sources that failed before it, and a run can pin one source (`OPENCODE_RESEARCH_SEARCH`), so that no experiment
 * cell mixes them unawares. Pinned, a source that cannot answer is an error, never a quiet switch.
 */

/**
 * The providers a search can ask. The first three are general scholarly indexes and form the `auto` chain
 * (`SOURCES`). Europe PMC indexes the life sciences (PubMed, PMC, preprints, patents and guidelines), and
 * ClinicalTrials.gov registers trials, which journal indexes miss when a trial is unpublished or still running. No
 * single database retrieves every included reference of a review (Bramer et al. 2017, doi:10.1186/s13643-017-0644-y),
 * so a run may ask several on purpose (`findAll`), and the record shows each one's answer.
 *
 * Licensed databases (Scopus, Web of Science, Embase) stay out until a licence exists; a provider is a name, an
 * endpoint and a function from the raw answer to works, so one slots in here.
 */
export type Provider = "openalex" | "crossref" | "semanticscholar" | "europepmc" | "clinicaltrials"

/** A provider. The name from before the registry, kept for callers that read it. */
export type Source = Provider

/** `auto`: OpenAlex, then Crossref, then Semantic Scholar, the first that answers. A provider's name: it alone. */
export type Mode = "auto" | Provider

/** Every provider, in the order a listing shows them. */
export const PROVIDERS: readonly Provider[] = ["openalex", "crossref", "semanticscholar", "europepmc", "clinicaltrials"]

/** The `auto` chain: general indexes only. A biomedical or trial search is asked for by name, never fallen into. */
export const SOURCES: readonly Provider[] = ["openalex", "crossref", "semanticscholar"]

/** How a provider is named to a reader, in a method sentence and in a tool's text. */
export const NAME: Record<Provider, string> = {
  openalex: "OpenAlex",
  crossref: "Crossref",
  semanticscholar: "Semantic Scholar",
  europepmc: "Europe PMC",
  clinicaltrials: "ClinicalTrials.gov",
}

/** True for a provider's name. */
export const isProvider = (value: unknown): value is Provider =>
  typeof value === "string" && (PROVIDERS as readonly string[]).includes(value)

/**
 * Set in the environment of the server and of `opencode research run`, like `OPENCODE_RESEARCH_PROMPTS`: a runner
 * sets it per process, and no forgotten config file can change it.
 */
export const VARIABLE = "OPENCODE_RESEARCH_SEARCH"

export const OPENALEX = "https://api.openalex.org/works"
export const CROSSREF = "https://api.crossref.org/works"
export const SEMANTIC_SCHOLAR = "https://api.semanticscholar.org/graph/v1/paper/search"
export const EUROPE_PMC = "https://www.ebi.ac.uk/europepmc/webservices/rest/search"
export const CLINICAL_TRIALS = "https://clinicaltrials.gov/api/v2/studies"

/** The search mode `env` asks for: a provider's name, or `auto` for anything else (unset included). */
export function mode(env: Record<string, string | undefined> = process.env): Mode {
  const value = env[VARIABLE]?.trim().toLowerCase()
  return isProvider(value) ? value : "auto"
}

export interface Work {
  readonly title: string
  readonly doi?: string
  readonly year?: number
  /** A ClinicalTrials.gov registration, `NCT` and eight digits: what `library_add` takes as `trial`. */
  readonly trial?: string
  /** The PubMed id Europe PMC gave, when it gave one. */
  readonly pmid?: string
}

/** A ClinicalTrials.gov id in its one spelling (`NCT01234567`), or undefined when `value` is not one. */
export function trialId(value: string) {
  const id = value.trim().toUpperCase()
  return /^NCT\d{8}$/.test(id) ? id : undefined
}

/** The ClinicalTrials.gov ids printed in `text`, in their one spelling. */
export function trialsIn(text: string) {
  return [...text.matchAll(/\bNCT\d{8}\b/gi)].map((match) => match[0].toUpperCase())
}

/**
 * A provider's answer as it came over the wire: its bytes and the request that drew them. The caller stores the bytes,
 * so a recheck reads the stored answer and needs no network. The URL never carries a credential (keys go in headers)
 * or the Crossref polite-pool address.
 */
export interface Response {
  readonly bytes: Uint8Array
  readonly url: string
  readonly mediaType: string
}

/** A source that was asked and could not answer, and why. */
export interface Miss {
  readonly source: Provider
  readonly reason: string
}

export interface Result {
  readonly works: readonly Work[]
  /** The provider whose answer `works` is. */
  readonly source: Provider
  /** The providers asked before it that could not answer, in order. Empty when the first one answered. */
  readonly missed: readonly Miss[]
  /** When the answer was fetched, if it came from this process's cache rather than a new request. */
  readonly cachedAt?: string
  /** The raw answer `works` was read from. */
  readonly response: Response
}

/** A search of several providers at once: each one's answer, and the ones that could not answer. */
export interface Several {
  readonly results: readonly Result[]
  readonly missed: readonly Miss[]
}

export interface Options {
  readonly allow: Fetch.Options["allow"]
  readonly mode?: Mode
  /**
   * The databases the user allows. In `auto` the others are left out and listed in `missed`, so the record shows the
   * search was narrowed; without a general index among them, `auto` tries what is allowed. A named one is the caller's
   * to check. All, when absent.
   */
  readonly allowed?: readonly Provider[]
  readonly fetch?: typeof fetch
  /** The endpoints, for tests. */
  readonly openalex?: string
  readonly crossref?: string
  readonly semanticScholar?: string
  readonly europePmc?: string
  readonly clinicalTrials?: string
  /** An address for Crossref's polite pool; `CROSSREF_MAILTO` when absent. None is sent without one. */
  readonly mailto?: string
  /** The clock, for tests. */
  readonly now?: () => number
  /** The least time between two Semantic Scholar requests, process-wide; `S2_GAP_MS` by default. For tests. */
  readonly s2GapMs?: number
  /** The least time between two Crossref queries, process-wide; by default as its pool allows. For tests. */
  readonly crossrefGapMs?: number
}

export class SearchError extends Error {
  constructor(
    message: string,
    readonly missed: readonly Miss[],
  ) {
    super(message)
    this.name = "SearchError"
  }
}

/**
 * When OpenAlex last refused for spent credit, the time its allowance resets (next 00:00 UTC). Until then `auto` goes
 * straight to Crossref instead of asking OpenAlex again on every search. Process-wide: the allowance is the key's.
 */
let spentUntil: number | undefined

/**
 * Answers already fetched, by source, query and size: a run's agents often repeat a search, and OpenAlex charges for
 * each one. Process-wide, for `CACHE_MS`, at most `CACHE_SIZE` entries (the oldest dropped first). A hit is the same
 * answer, so it is recorded like a fetch, with `cachedAt` saying when it was fetched.
 */
const cache = new Map<string, { readonly works: readonly Work[]; readonly response: Response; readonly at: number }>()
export const CACHE_MS = 24 * 60 * 60 * 1000
export const CACHE_SIZE = 1000

/** Semantic Scholar allows about one request a second per key: its requests are spaced this far apart. */
export const S2_GAP_MS = 1100
/**
 * Crossref's public pool allows one query a second, one at a time (its polite pool, with `CROSSREF_MAILTO`, three a
 * second): its queries go one at a time, spaced this far apart. Concurrent readers otherwise draw 429s together.
 */
export const CROSSREF_GAP_MS = 1100
export const CROSSREF_POLITE_GAP_MS = 350
/**
 * Europe PMC and ClinicalTrials.gov publish no fixed per-second allowance for their search APIs, so their requests go
 * one at a time with a conservative gap, as Crossref's do: a run's readers search at once.
 */
export const EUROPE_PMC_GAP_MS = 350
export const CLINICAL_TRIALS_GAP_MS = 1200

/** Forgets that OpenAlex's credit was spent, the cache, and the sources' pacing. For tests. */
export function reset() {
  spentUntil = undefined
  cache.clear()
  lanes.clear()
}

const cacheKey = (source: Provider, query: string, size: number) =>
  `${source}\u0000${size}\u0000${query.trim().replace(/\s+/g, " ").toLowerCase()}`

const nextMidnightUtc = (now: number) => {
  const day = new Date(now)
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1)
}

/** Works matching `query`, from the source the mode names, or in `auto` from the first source that answers. */
export async function find(query: string, limit: number, options: Options): Promise<Result> {
  const wanted = options.mode ?? mode()
  const now = options.now ?? Date.now
  const size = Math.min(Math.max(Math.round(limit), 1), 50)
  const off = wanted === "auto" ? SOURCES.filter((source) => options.allowed?.includes(source) === false) : []
  const general = SOURCES.filter((source) => !off.includes(source))
  const order: readonly Provider[] =
    wanted !== "auto" ? [wanted] : general.length > 0 ? general : (options.allowed ?? SOURCES)
  const missed: Miss[] = off.map((source) => ({ source, reason: "turned off in settings" }))
  for (const source of order) {
    const key = cacheKey(source, query, size)
    const hit = cache.get(key)
    if (hit !== undefined && now() - hit.at < CACHE_MS)
      return { works: hit.works, source, missed, cachedAt: new Date(hit.at).toISOString(), response: hit.response }
    if (hit !== undefined) cache.delete(key)
    if (wanted === "auto" && source === "openalex" && spentUntil !== undefined) {
      if (now() < spentUntil) {
        missed.push({ source, reason: `daily credit spent; resets ${new Date(spentUntil).toISOString()}` })
        continue
      }
      spentUntil = undefined
    }
    try {
      const answered = await inLane(source, gapOf(source, options), () => SEARCH[source](query, size, options))
      cache.set(key, { ...answered, at: now() })
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
      return { ...answered, source, missed }
    } catch (error) {
      const spent = error instanceof Fetch.FetchError && error.code === "status" && error.status === 429
      if (spent && source === "openalex") spentUntil = nextMidnightUtc(now())
      missed.push({
        source,
        reason: spent ? `rate limit or daily credit spent (429): ${message(error)}` : message(error),
      })
    }
  }
  const tried = missed.map((miss) => `${miss.source}: ${miss.reason}`).join("; ")
  throw new SearchError(
    wanted === "auto"
      ? `no search source could answer (${tried})`
      : `this run pins its search source to ${wanted} (${VARIABLE}), which could not answer: ${tried}`,
    missed,
  )
}

/**
 * Asks each of `providers` on its own, all at once (each paced in its own lane), so the record can show a deliberate
 * search of several databases rather than the first that answered. One that fails does not stop the others: it is
 * listed in `missed`. Only when none answers is it an error. A provider named twice is asked once.
 */
export async function findAll(
  query: string,
  limit: number,
  providers: readonly Provider[],
  options: Options,
): Promise<Several> {
  const asked = [...new Set(providers)]
  if (asked.length === 0) throw new SearchError("no search provider was named", [])
  const settled = await Promise.all(
    asked.map((provider) =>
      find(query, limit, { ...options, mode: provider }).then(
        (result) => ({ ok: true as const, result }),
        (error: unknown) => ({
          ok: false as const,
          miss: {
            source: provider,
            reason: error instanceof SearchError ? (error.missed[0]?.reason ?? error.message) : message(error),
          },
        }),
      ),
    ),
  )
  const results = settled.flatMap((item) => (item.ok ? [item.result] : []))
  const missed = settled.flatMap((item) => (item.ok ? [] : [item.miss]))
  if (results.length === 0)
    throw new SearchError(
      `no provider asked could answer (${missed.map((miss) => `${miss.source}: ${miss.reason}`).join("; ")})`,
      missed,
    )
  return { results, missed }
}

/** The least time between two requests to a provider, or none for OpenAlex, which limits by credit, not by rate. */
function gapOf(source: Provider, options: Options) {
  if (source === "europepmc") return EUROPE_PMC_GAP_MS
  if (source === "clinicaltrials") return CLINICAL_TRIALS_GAP_MS
  if (source === "semanticscholar") return options.s2GapMs ?? S2_GAP_MS
  if (source === "crossref")
    return options.crossrefGapMs ?? (crossrefMailto(options) === undefined ? CROSSREF_GAP_MS : CROSSREF_POLITE_GAP_MS)
  return 0
}

/** Each paced source's queue: when the next request may start, and the request before it. Process-wide. */
const lanes = new Map<string, { next: number; tail: Promise<unknown> }>()

/**
 * Runs `work` in `lane`, one request at a time, each starting at least `gap` after the one before it ended, so
 * concurrent readers never send two at once, and a request that waited out a 429 inside `work` is not followed at
 * once by the next. A lane with no gap runs `work` at once.
 */
export async function inLane<T>(lane: string, gap: number, work: () => Promise<T>): Promise<T> {
  if (gap <= 0) return work()
  const state = lanes.get(lane) ?? { next: 0, tail: Promise.resolve() }
  lanes.set(lane, state)
  const turn = state.tail.then(async () => {
    const wait = state.next - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    try {
      return await work()
    } finally {
      state.next = Date.now() + gap
    }
  })
  state.tail = turn.catch(() => undefined)
  return turn
}

/** The address for Crossref's polite pool, if one is set: `mailto`, or `CROSSREF_MAILTO`. */
export function crossrefMailto(options: { readonly mailto?: string }) {
  const mailto = (options.mailto ?? process.env.CROSSREF_MAILTO)?.trim()
  return mailto === undefined || mailto === "" ? undefined : mailto
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const Text = Schema.optional(Schema.NullOr(Schema.String))

/** The part of an OpenAlex works answer a search lists. OpenAlex sends null for a field it does not know. */
const OpenAlexAnswer = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({ title: Text, doi: Text, publication_year: Schema.optional(Schema.NullOr(Schema.Number)) }),
  ),
})

const decodeOpenAlex = Schema.decodeUnknownOption(Schema.fromJsonString(OpenAlexAnswer))

interface Answered {
  readonly works: readonly Work[]
  readonly response: Response
}

/** The request as recorded: the Crossref polite-pool address left out, since it is the researcher's own. */
function recorded(url: URL, fetched: Fetch.Fetched): Response {
  const shown = new URL(url)
  shown.searchParams.delete("mailto")
  return { bytes: fetched.bytes, url: shown.href, mediaType: fetched.mediaType }
}

async function openalex(query: string, size: number, options: Options): Promise<Answered> {
  const url = new URL(options.openalex ?? OPENALEX)
  url.searchParams.set("search", query)
  url.searchParams.set("per-page", String(size))
  const fetched = await Fetch.get(url, { allow: options.allow, fetch: options.fetch, maxBytes: 5 * 1024 * 1024 })
  return { works: readOpenAlex(fetched.bytes), response: recorded(url, fetched) }
}

function readOpenAlex(bytes: Uint8Array): Work[] {
  const answer = decodeOpenAlex(new TextDecoder().decode(bytes))
  if (Option.isNone(answer)) throw new Error("OpenAlex did not answer with a list of works")
  return answer.value.results.flatMap((work) =>
    work.title === undefined || work.title === null
      ? []
      : [
          {
            title: work.title,
            ...(typeof work.doi === "string" ? { doi: work.doi.replace(/^https:\/\/doi\.org\//, "") } : {}),
            ...(typeof work.publication_year === "number" ? { year: work.publication_year } : {}),
          },
        ],
  )
}

/**
 * Crossref types that are research works or their versions. Crossref also lists journal issues, peer reviews,
 * components, grants and the like, which a search for works should not return. OpenAlex's search does not filter by
 * type, so this is one of the ways the two sources differ, and why their results are not pooled.
 */
export const CROSSREF_TYPES = [
  "journal-article",
  "proceedings-article",
  "book-chapter",
  "book",
  "monograph",
  "edited-book",
  "reference-entry",
  "posted-content",
  "report",
  "dissertation",
] as const

const Parts = Schema.optional(
  Schema.NullOr(
    Schema.Struct({ "date-parts": Schema.optional(Schema.Array(Schema.Array(Schema.NullOr(Schema.Number)))) }),
  ),
)

const CrossrefAnswer = Schema.Struct({
  message: Schema.Struct({
    items: Schema.Array(
      Schema.Struct({
        title: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
        DOI: Text,
        issued: Parts,
        published: Parts,
      }),
    ),
  }),
})

const decodeCrossref = Schema.decodeUnknownOption(Schema.fromJsonString(CrossrefAnswer))

async function crossref(query: string, size: number, options: Options): Promise<Answered> {
  const url = new URL(options.crossref ?? CROSSREF)
  url.searchParams.set("query", query)
  url.searchParams.set("rows", String(size))
  url.searchParams.set("select", "DOI,title,issued,published")
  url.searchParams.set("filter", CROSSREF_TYPES.map((type) => `type:${type}`).join(","))
  const mailto = crossrefMailto(options)
  if (mailto !== undefined) url.searchParams.set("mailto", mailto)
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  return { works: readCrossref(fetched.bytes), response: recorded(url, fetched) }
}

function readCrossref(bytes: Uint8Array): Work[] {
  const answer = decodeCrossref(new TextDecoder().decode(bytes))
  if (Option.isNone(answer)) throw new Error("Crossref did not answer with a list of works")
  return answer.value.message.items.flatMap((item) => {
    const title = plain(item.title?.[0] ?? "")
    if (title === "") return []
    const year = item.issued?.["date-parts"]?.[0]?.[0] ?? item.published?.["date-parts"]?.[0]?.[0]
    return [
      {
        title,
        ...(typeof item.DOI === "string" && item.DOI !== "" ? { doi: item.DOI.toLowerCase() } : {}),
        ...(typeof year === "number" ? { year } : {}),
      },
    ]
  })
}

/**
 * A Crossref title as text: its JATS or HTML markup removed and its spaces collapsed. Tags are removed until none is
 * left, since removing one can join the pieces of another (`<<i>script>`), and any angle bracket left over goes too:
 * a title is text, never markup, wherever it is shown.
 */
function plain(title: string) {
  let text = title
  for (let previous = ""; previous !== text; ) {
    previous = text
    text = text.replace(/<[^<>]*>/g, "")
  }
  return text.replace(/[<>]/g, "").replace(/\s+/g, " ").trim()
}

const S2Answer = Schema.Struct({
  data: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          title: Text,
          year: Schema.optional(Schema.NullOr(Schema.Number)),
          externalIds: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
        }),
      ),
    ),
  ),
})

const decodeS2 = Schema.decodeUnknownOption(Schema.fromJsonString(S2Answer))

async function semanticScholar(query: string, size: number, options: Options): Promise<Answered> {
  const url = new URL(options.semanticScholar ?? SEMANTIC_SCHOLAR)
  url.searchParams.set("query", query)
  url.searchParams.set("limit", String(size))
  url.searchParams.set("fields", "title,year,externalIds")
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  return { works: readSemanticScholar(fetched.bytes), response: recorded(url, fetched) }
}

function readSemanticScholar(bytes: Uint8Array): Work[] {
  const answer = decodeS2(new TextDecoder().decode(bytes))
  if (Option.isNone(answer)) throw new Error("Semantic Scholar did not answer with a list of papers")
  return (answer.value.data ?? []).flatMap((paper) => {
    const title = typeof paper.title === "string" ? paper.title.replace(/\s+/g, " ").trim() : ""
    if (title === "") return []
    const doi = paper.externalIds?.["DOI"]
    return [
      {
        title,
        ...(typeof doi === "string" && doi !== "" ? { doi: doi.toLowerCase() } : {}),
        ...(typeof paper.year === "number" ? { year: paper.year } : {}),
      },
    ]
  })
}

/**
 * Europe PMC's `search`, core-free `lite` results. Its fields follow its REST documentation (`resultList.result[]`
 * with `title`, `doi`, `pubYear`, `pmid`); they have not been checked against a live answer from this environment.
 */
const EuropePmcAnswer = Schema.Struct({
  resultList: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        result: Schema.optional(
          Schema.NullOr(
            Schema.Array(
              Schema.Struct({
                title: Text,
                doi: Text,
                pmid: Text,
                pubYear: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
              }),
            ),
          ),
        ),
      }),
    ),
  ),
})

const decodeEuropePmc = Schema.decodeUnknownOption(Schema.fromJsonString(EuropePmcAnswer))

async function europePmc(query: string, size: number, options: Options): Promise<Answered> {
  const url = new URL(options.europePmc ?? EUROPE_PMC)
  url.searchParams.set("query", query)
  url.searchParams.set("format", "json")
  url.searchParams.set("pageSize", String(size))
  url.searchParams.set("resultType", "lite")
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  return { works: readEuropePmc(fetched.bytes), response: recorded(url, fetched) }
}

function readEuropePmc(bytes: Uint8Array): Work[] {
  const answer = decodeEuropePmc(new TextDecoder().decode(bytes))
  if (Option.isNone(answer) || answer.value.resultList === undefined || answer.value.resultList === null)
    throw new Error("Europe PMC did not answer with a list of results")
  return (answer.value.resultList.result ?? []).flatMap((item) => {
    // Europe PMC ends most titles with a full stop the work's own title does not carry.
    const title = plain(item.title ?? "").replace(/\.$/, "")
    if (title === "") return []
    const year = Number(item.pubYear)
    return [
      {
        title,
        ...(typeof item.doi === "string" && item.doi !== "" ? { doi: item.doi.toLowerCase() } : {}),
        ...(Number.isInteger(year) && year > 0 ? { year } : {}),
        ...(typeof item.pmid === "string" && item.pmid !== "" ? { pmid: item.pmid } : {}),
      },
    ]
  })
}

/**
 * ClinicalTrials.gov's API v2 `studies` search, asked for the few fields a listing needs (its documented piece names),
 * so fifty full registrations never pass the size cap. As with Europe PMC, the shape follows the documentation and has
 * not been checked live from this environment.
 */
const TrialsAnswer = Schema.Struct({
  studies: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          protocolSection: Schema.optional(
            Schema.NullOr(
              Schema.Struct({
                identificationModule: Schema.optional(
                  Schema.NullOr(Schema.Struct({ nctId: Text, briefTitle: Text, officialTitle: Text })),
                ),
                statusModule: Schema.optional(
                  Schema.NullOr(
                    Schema.Struct({ startDateStruct: Schema.optional(Schema.NullOr(Schema.Struct({ date: Text }))) }),
                  ),
                ),
              }),
            ),
          ),
        }),
      ),
    ),
  ),
})

const decodeTrials = Schema.decodeUnknownOption(Schema.fromJsonString(TrialsAnswer))

export const TRIAL_FIELDS = ["NCTId", "BriefTitle", "OfficialTitle", "StartDate", "OverallStatus"] as const

async function clinicalTrials(query: string, size: number, options: Options): Promise<Answered> {
  const url = new URL(options.clinicalTrials ?? CLINICAL_TRIALS)
  url.searchParams.set("query.term", query)
  url.searchParams.set("pageSize", String(size))
  url.searchParams.set("format", "json")
  url.searchParams.set("fields", TRIAL_FIELDS.join(","))
  const fetched = await Fetch.get(url, {
    allow: options.allow,
    fetch: options.fetch,
    maxBytes: 5 * 1024 * 1024,
    retries: Fetch.API_RETRIES,
  })
  return { works: readClinicalTrials(fetched.bytes), response: recorded(url, fetched) }
}

function readClinicalTrials(bytes: Uint8Array): Work[] {
  const answer = decodeTrials(new TextDecoder().decode(bytes))
  if (Option.isNone(answer) || answer.value.studies === undefined || answer.value.studies === null)
    throw new Error("ClinicalTrials.gov did not answer with a list of studies")
  return answer.value.studies.flatMap((study) => {
    const id = study.protocolSection?.identificationModule
    const trial = trialId(id?.nctId ?? "")
    const title = (id?.briefTitle ?? id?.officialTitle ?? "").replace(/\s+/g, " ").trim()
    if (trial === undefined || title === "") return []
    const year = Number(/^(\d{4})/.exec(study.protocolSection?.statusModule?.startDateStruct?.date ?? "")?.[1])
    return [{ title, trial, ...(Number.isInteger(year) ? { year } : {}) }]
  })
}

/**
 * The works a provider's stored answer lists, read exactly as a search reads them. A recheck reads a receipt's stored
 * answer with this and compares the works the receipt recorded: no network is asked. Throws when the bytes are not an
 * answer of that provider.
 */
export function read(provider: Provider, bytes: Uint8Array): Work[] {
  return READ[provider](bytes)
}

const READ: Record<Provider, (bytes: Uint8Array) => Work[]> = {
  openalex: readOpenAlex,
  crossref: readCrossref,
  semanticscholar: readSemanticScholar,
  europepmc: readEuropePmc,
  clinicaltrials: readClinicalTrials,
}

const SEARCH: Record<Provider, (query: string, size: number, options: Options) => Promise<Answered>> = {
  openalex,
  crossref,
  semanticscholar: semanticScholar,
  europepmc: europePmc,
  clinicaltrials: clinicalTrials,
}
