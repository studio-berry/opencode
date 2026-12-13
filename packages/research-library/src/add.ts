export * as Add from "./add.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import path from "node:path"
import { Extract } from "./extract.js"
import { Fetch } from "./fetch.js"
import { Match } from "./match.js"
import { Metadata } from "./metadata.js"
import { Ocr } from "./ocr.js"
import { Pdf } from "./pdf.js"
import { Polite } from "./polite.js"
import { Receipt } from "./receipt.js"
import { Render } from "./render.js"
import { Resolve } from "./resolve.js"
import { Search } from "./search.js"
import { Card } from "./card.js"
import { Standing } from "./standing.js"
import { Title } from "./title.js"
import { Tree } from "./tree.js"
import { Trial } from "./trial.js"

export interface Input {
  readonly file?: string
  readonly url?: string
  readonly doi?: string
  /** A ClinicalTrials.gov registration (`NCT01234567`): added as a dataset whose text is the registry record's fields. */
  readonly trial?: string
  /** A title the caller proposes. It is recorded as the initiator's own metadata, never as a measured field. */
  readonly title?: string
}

export interface Options extends Receipt.Actor {
  /** Asked before every request, redirects included. Permissions belong to the caller, not the library. */
  readonly allow: Fetch.Options["allow"]
  readonly fetch?: typeof fetch
  readonly maxBytes?: number
  /** Crossref's works endpoint, such as a mirror's. */
  readonly crossref?: string
  /** OpenAlex's works endpoint, asked for a DOI's open-access PDF. */
  readonly openalex?: string
  /** DataCite's CSL endpoint, asked for an arXiv preprint's citation. */
  readonly datacite?: string
  /** ClinicalTrials.gov's study endpoint, asked for a registration. */
  readonly clinicalTrials?: string
  /** robots.txt and the gap between requests to a host. The process's shared rules unless given. */
  readonly polite?: Polite.Polite
  /** Renders a page that needs JavaScript before its PDF is looked for; false never renders. Headless Chromium unless given. */
  readonly render?: Render.Renderer | false
  /** How a researcher's title was confirmed. An agent's title is a judgment and needs none. */
  readonly attestation?: { readonly level: "tty" | "tui-gesture" | "unattested"; readonly surface: string }
  /** False skips looking up whether the work was retracted, corrected or drew an expression of concern (#59). */
  readonly standing?: false
  /**
   * False never asks Crossref for the record of a PDF that came with no citation and no DOI, by the title read from
   * the PDF (#159). Its record is used only when the copy carries its title, an author and its year.
   */
  readonly titleSearch?: false
  /**
   * Reads PDF pages that have no text layer; false never runs OCR. Unless given, the installed Tesseract, or else the
   * one this package carries (`Ocr.engine`).
   */
  readonly ocr?: Ocr.Engine | false
  /** The address for Crossref's polite pool on DOI lookups, as for a search; `CROSSREF_MAILTO` unless given. */
  readonly mailto?: string
}

/**
 * `added`: a source with a full-text copy and its text. `abstract-only`: the copy is an abstract. `metadata-only`: no
 * copy could be had. `no-text`: the copy is stored but no text was extracted (a scanned PDF with no OCR engine at hand). `existing`: these bytes
 * were already in the library, and their source is returned.
 */
export type Status = "added" | "abstract-only" | "metadata-only" | "no-text" | "existing"

export interface Added {
  readonly status: Status
  readonly source: Ref.Exact
  readonly copy?: Ref.Exact
  readonly representation?: Ref.Exact
  /** How a given DOI's citation compared with the copy, when it was compared. Anything but `match` needs review. */
  readonly doi?: DoiCheck
  /** Whether the work was retracted, corrected or drew an expression of concern, when its confirmed DOI was looked up. */
  readonly standing?: StandingCheck
  readonly receipt: Ref.Exact
  readonly seq: number
  readonly notes: readonly string[]
}

/**
 * A given DOI checked against the copy (#55). `unknown`: no registry knows the DOI. Every verdict but `match` needs
 * the researcher's review, and `fields` names what disagreed. The artifact holds the whole comparison.
 */
export interface DoiCheck {
  readonly doi: string
  readonly verdict: Match.Verdict | "unknown"
  readonly needsReview: boolean
  readonly fields: readonly Match.Field[]
  readonly artifact: Ref.Exact
}

/**
 * A confirmed DOI's standing as Crossref and OpenAlex answered (#59), in the shape of `DoiCheck`: anything that holds
 * a claim citing the work (a retraction, a concern, a notice the rules cannot settle) or that the answer discloses (a
 * correction) needs review. `artifacts` are the stored answers the standing was read from.
 */
export interface StandingCheck {
  readonly doi: string
  readonly status: Standing.Status
  readonly needsReview: boolean
  readonly detail: string
  readonly artifacts: readonly Ref.Exact[]
}

/**
 * The identifier scheme a DOI is kept under when it could not be confirmed against the copy it was given with. The
 * record's tier reads the same scheme, so every claim quoting such a source carries the `doi-unverified` flag.
 */
export const UNVERIFIED = Tier.DOI_UNVERIFIED

export const TOOL = "library.add"
export const VERSION = "1"
export const CROSSREF = "https://api.crossref.org/works/"

interface Draft {
  readonly type: string
  readonly identifiers: readonly { readonly scheme: string; readonly value: string }[]
  /** Fields measured from the copy itself, and fields a service answered with. */
  readonly page: Metadata.Fields
  /** Fields the work's landing page gave when the copy is the PDF it led to, with the page's bytes. */
  readonly landing?: { readonly fields: Metadata.Fields; readonly response: Uint8Array }
  /** Fields a citation service answered with: Crossref unless named otherwise. */
  readonly service?: { readonly name?: string; readonly fields: Metadata.Fields; readonly response: Uint8Array }
  readonly copy?: {
    readonly bytes: Uint8Array
    readonly mediaType: string
    readonly content: "full-text" | "abstract"
    readonly from: string
  }
  /** A DOI the caller gave, with what its registry answered. Checked against the copy when the source is built. */
  readonly claimed?: Claimed
  /** Whether the copy's title is a `citation_title` tag rather than a page's `og:title` or `<title>`. */
  readonly titleTagged?: boolean
  /** The copy's text, when it was already extracted to check it. */
  readonly extraction?: Extraction
  /** What OpenAlex answered for the DOI, when it was asked for an open-access copy: its standing reads the same answer. */
  readonly openalex?: Standing.Answer
  /** What Crossref and OpenAlex answered about the DOI's standing and card. Recorded only if the DOI is confirmed. */
  readonly standing?: Card.Asked
  /** The title read from a PDF that came with no citation, and Crossref's answer when it was asked by that title. */
  readonly proposed?: Proposed
  readonly notes: readonly string[]
}

interface Proposed {
  readonly considered: Title.Considered
  readonly search?: Searched
}

/** A Crossref search by a PDF's title: what was asked, its answer, and how each record it named compared. */
interface Searched {
  readonly query: string
  readonly response?: Uint8Array
  readonly error?: string
  readonly tried: readonly {
    readonly doi: string
    readonly verdict: Match.Verdict
    readonly author: Match.Result
    readonly year: Match.Result
  }[]
  readonly taken?: { readonly doi: string; readonly cited: Cited }
}

interface Claimed {
  readonly doi: string
  readonly lookup: Cited | "unknown" | { readonly error: string }
  /**
   * The DOI is what was asked for and the copy was found for it: its citation is the source's whatever the copy says,
   * and a copy that names another work was already turned away.
   */
  readonly anchored?: true
}

/**
 * Acquires one work into the library and commits, with the receipt of the call, a source, a copy of its bytes and
 * the text extracted from them, as far as each could be had. Identical bytes resolve to the source that already
 * holds them.
 */
export async function add(store: Store.Store, input: Input, given: Options): Promise<Added> {
  const options = { ...given, polite: given.polite ?? Polite.shared }
  const started = Receipt.now(options)
  const known = held(store, input)
  if (known !== undefined) return commitHeld(store, input, options, started, known)
  return commit(store, input, options, started, await acquire(input, options))
}

/** One work of a batch: what was added, or why it could not be. */
export type Outcome = ({ readonly ok: true } & Added) | { readonly ok: false; readonly error: string }

/** How many works of a batch are fetched at once. Requests to one site still wait their turn. */
export const CONCURRENCY = 6

/**
 * Adds several works. They are fetched at once, `CONCURRENCY` at a time, so works on different sites do not wait
 * for each other, while the shared guest rules keep each site's gap; they are committed one at a time, in order, each
 * with its own receipt. One work failing never stops the others.
 */
export async function addMany(store: Store.Store, inputs: readonly Input[], given: Options): Promise<Outcome[]> {
  const options = { ...given, polite: given.polite ?? Polite.shared }
  const optionsOf = (index: number): Options =>
    options.key === undefined ? options : { ...options, key: `${options.key}#${index}` }
  let queue: Promise<unknown> = Promise.resolve()
  // Commits run in input order: each waits for the one before it, so the library never sees two at once.
  const serial = <T>(work: () => Promise<T>) => {
    const next = queue.then(work, work)
    queue = next.catch(() => undefined)
    return next
  }
  const fail = (error: unknown): Outcome => ({ ok: false, error: message(error) })
  const results: Promise<Outcome>[] = []
  let running = 0
  const waiting: (() => void)[] = []
  const slot = async () => {
    if (running >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve))
    running += 1
  }
  const free = () => {
    running -= 1
    waiting.shift()?.()
  }
  for (const [index, input] of inputs.entries()) {
    const each = optionsOf(index)
    const started = Receipt.now(each)
    const acquired = (async () => {
      await slot()
      try {
        // A work already held is answered without fetching; whether it is, is read when its turn to commit comes.
        return held(store, input) !== undefined ? undefined : await acquire(input, each)
      } finally {
        free()
      }
    })().then(
      (draft) => ({ ok: true as const, draft }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    // Queued now, in input order, so a later input whose fetch finishes first still commits after this one.
    results.push(
      serial(async () => {
        const fetched = await acquired
        if (!fetched.ok) return fail(fetched.error)
        const draft = fetched.draft
        const known = held(store, input)
        if (known !== undefined) return { ok: true as const, ...(await commitHeld(store, input, each, started, known)) }
        if (draft === undefined) return { ok: true as const, ...(await add(store, input, each)) }
        return { ok: true as const, ...(await commit(store, input, each, started, draft)) }
      }).catch(fail),
    )
  }
  return Promise.all(results)
}

interface Held {
  readonly source: Ref.Exact
  readonly copy: Ref.Exact
}

/**
 * The work the library already holds under the DOI or URL asked for, with a full-text copy whose text was extracted.
 * Such a work is not fetched again. A work held only as an abstract or without text is fetched, since a fuller copy
 * may be had now.
 */
export function held(store: Store.Store, input: Input): Held | undefined {
  if (input.file !== undefined) return undefined
  const wanted = keysOf(input)
  if (wanted.size === 0) return undefined
  const graph = store.graph()
  if (graph.lastSeq === 0) return undefined
  for (const entry of graph.ofKind("source")) {
    if (!graph.isHead(entry) || entry.revision.kind !== "source") continue
    const matched = entry.revision.body.identifiers.some((each) => wanted.has(keyOf(each.scheme, each.value)))
    if (!matched) continue
    for (const referrer of graph.referrers(entry.revision.objectId)) {
      const copy = referrer.revision
      if (copy.kind !== "copy" || !graph.isHead(referrer)) continue
      if (copy.body.content !== "full-text" || !hasText(graph, copy)) continue
      return { source: ResearchRecord.refOf(entry.revision), copy: ResearchRecord.refOf(copy) }
    }
  }
  return undefined
}

function keysOf(input: Input) {
  const keys = new Set<string>()
  const trial = input.trial === undefined ? undefined : Search.trialId(input.trial)
  if (trial !== undefined) keys.add(keyOf(Trial.SCHEME, trial))
  if (input.doi !== undefined) keys.add(keyOf("doi", input.doi))
  // A URL given with a DOI is held only under that DOI: held under the URL alone, the DOI would go unchecked.
  if (input.doi === undefined && input.url !== undefined && URL.canParse(input.url)) {
    const url = new URL(input.url)
    keys.add(keyOf("url", url.href))
    const doi = Resolve.doiOf(url)
    if (doi !== undefined) keys.add(keyOf("doi", doi))
  }
  return keys
}

function keyOf(scheme: string, value: string) {
  if (scheme === "doi")
    return `doi:${value
      .trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
      .toLowerCase()}`
  return `${scheme}:${value.trim()}`
}

async function commitHeld(store: Store.Store, input: Input, options: Options, started: string, known: Held) {
  const retitled = await retitle(store, options, known.source, known.copy)
  const output = {
    status: "existing" as const,
    source: retitled?.source ?? known.source,
    copy: known.copy,
    ...(retitled?.doi === undefined ? {} : { doi: retitled.doi }),
  }
  const metadata =
    input.title === undefined
      ? []
      : [title(store, options, retitled?.revision ?? store.graph().get(known.source, "source"), input.title)]
  const written = Receipt.commit(store, options, started, tool(input, output), [
    ...(retitled?.revisions ?? []),
    ...metadata,
  ])
  return {
    ...output,
    ...(retitled?.standing === undefined ? {} : { standing: checkOf(store, retitled.standing) }),
    receipt: written.receipt,
    seq: written.seq,
    notes: ["the library already holds this work's full text, so it was not fetched again", ...(retitled?.notes ?? [])],
  }
}

/**
 * A PDF the library already holds, whose source has no title, gets one now (#159), as an add of it would give: a new
 * revision of the same source, so whatever cites it by id still does, with the title artifact and, when Crossref's
 * record was found and confirmed by the title, its verdict. Undefined when the source has a title or none was read.
 */
async function retitle(
  store: Store.Store,
  options: Options,
  sourceRef: Ref.Exact,
  copyRef: Ref.Exact,
  representation?: ResearchRecord.Revision<"representation">,
) {
  const graph = store.graph()
  const head = (graph.latest(sourceRef.objectId)?.revision ??
    graph.get(sourceRef, "source")) as ResearchRecord.Revision<"source">
  if (head.body.fields.title !== undefined) return undefined
  const copy = graph.get(copyRef, "copy")
  if (copy.body.mediaType !== Extract.PDF_MIME) return undefined
  const bytes = store.readBlob(copy.body.blob as Canonical.Digest)
  const draft: Draft = {
    type: head.body.type,
    identifiers: head.body.identifiers,
    page: {},
    copy: { bytes, mediaType: copy.body.mediaType, content: copy.body.content, from: copy.body.retrieved.from },
    notes: [],
  }
  const extraction = await extract(draft, options)
  const proposed = await proposeTitle(draft, extraction, options)
  const value = proposed.proposed?.considered.proposal?.title
  const checked = check(proposed, extraction)
  const cited = checked?.trusted === true ? checked.cited : undefined
  // Nothing new to record: a later add tries again, rather than piling up artifacts that found nothing.
  if (proposed.proposed === undefined || (value === undefined && cited === undefined)) return undefined
  const source = ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: "source",
      schema: "source@1",
      objectId: head.objectId,
      parent: ResearchRecord.refOf(head),
      author: { voice: "program", id: options.program },
      context: options.context,
      body: {
        type: cited?.type ?? head.body.type,
        identifiers: checked?.trusted === true ? identifiersOf(head.body.identifiers, checked) : head.body.identifiers,
        fields: {
          ...head.body.fields,
          ...(value === undefined ? {} : originate({ title: value }, { by: "file", copy: copy.body.blob })),
          ...(cited === undefined
            ? {}
            : originate(cited.fields, {
                by: "service",
                service: cited.name,
                response: store.admit(cited.response).digest,
              })),
        },
      },
    },
    store.algorithm,
  ) as ResearchRecord.Revision<"source">
  const over = [source, copy, representation ?? textOf(graph, copy)]
  const read = titled(store, options, proposed.proposed, over)
  const verdict = checked === undefined ? undefined : written(store, options, checked, over)
  const standing = standingOf(store, options, proposed, source)
  return {
    source: ResearchRecord.refOf(source),
    revision: source,
    revisions: [
      source,
      read.artifact,
      ...(verdict === undefined ? [] : [verdict.artifact]),
      ...(standing?.revisions ?? []),
    ],
    notes: [...read.notes, ...(verdict === undefined ? [] : [verdict.note]), ...(standing?.notes ?? [])],
    ...(verdict === undefined ? {} : { doi: verdict.doi }),
    ...(standing === undefined ? {} : { standing }),
  }
}

async function commit(store: Store.Store, input: Input, options: Options, started: string, draft: Draft) {
  const copyBytes = draft.copy?.bytes
  const existing =
    copyBytes === undefined ? undefined : store.copiesOf(Canonical.blobDigest(copyBytes, store.algorithm)).at(0)
  if (existing !== undefined) {
    const graph = store.graph()
    // A copy stored before its format could be read (a PDF before PDFs were) gets its text now; nothing else changes.
    const copy = graph.get(existing.copy, "copy")
    const recheck = draft.claimed !== undefined && draft.claimed.anchored !== true
    const text = hasText(graph, copy) && !recheck ? undefined : await extract(draft, options)
    const extracted = hasText(graph, copy) ? undefined : represent(store, options, copy, text)
    const representation = extracted?.representation
    // A DOI given with bytes already held is checked again, so a DOI that could not be confirmed before can be now.
    const checked = recheck ? check(draft, text) : undefined
    const rechecked =
      checked === undefined
        ? undefined
        : again(store, graph, options, checked, copy, representation ?? textOf(graph, copy))
    // Bytes held from before titles were read, or whose text is only now extracted, get a title now, when no DOI is
    // being checked against them.
    const retitled =
      rechecked !== undefined
        ? undefined
        : await retitle(store, options, existing.source, existing.copy, representation)
    // The standing asked for while fetching is recorded against the source as it now stands: a DOI confirmed only now included.
    const head =
      rechecked?.revision ??
      retitled?.revision ??
      (graph.latest(existing.source.objectId)?.revision as ResearchRecord.Revision<"source"> | undefined) ??
      graph.get(existing.source, "source")
    const standing = retitled?.standing ?? standingOf(store, options, draft, head)
    const output = {
      status: "existing" as const,
      // The head as it now stands, so a title or DOI added by an earlier add shows in what this one reports.
      source: ResearchRecord.refOf(head),
      copy: existing.copy,
      ...(representation === undefined ? {} : { representation: ResearchRecord.refOf(representation) }),
      ...(rechecked === undefined ? {} : { doi: rechecked.doi }),
      ...(retitled?.doi === undefined ? {} : { doi: retitled.doi }),
    }
    // A proposed title still counts: it is recorded against the source that already holds the bytes.
    const metadata = input.title === undefined ? [] : [title(store, options, head, input.title)]
    const committed = Receipt.commit(store, options, started, tool(input, output), [
      ...(representation === undefined ? [] : [representation]),
      ...(rechecked?.revisions ?? []),
      ...(retitled?.revisions ?? []),
      ...(retitled?.standing === undefined ? (standing?.revisions ?? []) : []),
      ...metadata,
    ])
    return {
      ...output,
      ...(standing === undefined ? {} : { standing: checkOf(store, standing) }),
      receipt: committed.receipt,
      seq: committed.seq,
      notes: [
        "these bytes were already in the library",
        ...(representation === undefined ? [] : ["their text had not been extracted, and now is"]),
        ...(extracted?.notes ?? []),
        ...(standing?.notes ?? []),
        ...(rechecked === undefined ? [] : [rechecked.note]),
        ...(retitled?.notes ?? []),
      ].filter((note, index, all) => all.indexOf(note) === index),
    }
  }
  const extraction = await extract(draft, options)
  const revisions = build(store, input, options, await proposeTitle(draft, extraction, options), extraction)
  const output = {
    status: revisions.status,
    source: ResearchRecord.refOf(revisions.source),
    ...(revisions.copy === undefined ? {} : { copy: ResearchRecord.refOf(revisions.copy) }),
    ...(revisions.representation === undefined
      ? {}
      : { representation: ResearchRecord.refOf(revisions.representation) }),
    ...(revisions.doi === undefined ? {} : { doi: revisions.doi }),
  }
  const committed = Receipt.commit(store, options, started, tool(input, output), revisions.all)
  return {
    ...output,
    ...(revisions.standing === undefined ? {} : { standing: checkOf(store, revisions.standing) }),
    receipt: committed.receipt,
    seq: committed.seq,
    notes: [...draft.notes, ...revisions.notes],
  }
}

/**
 * A given DOI checked against bytes the library already holds. The source is revised only when its DOI changes
 * standing: confirmed now (`doi`, with the DOI's citation fields, and every unconfirmed DOI dropped; the history keeps
 * them), or named for the first time (`doi-unverified`). A source that holds a `doi` is never given an unconfirmed one:
 * the verdict says what was tried.
 */
function again(
  store: Store.Store,
  graph: Graph.Graph,
  options: Options,
  checked: Checked,
  copy: ResearchRecord.Revision<"copy">,
  representation: ResearchRecord.Revision<"representation"> | undefined,
) {
  const latest = graph.latest(copy.body.source.objectId)?.revision ?? graph.get(copy.body.source)
  const head = graph.get(ResearchRecord.refOf(latest), "source")
  const wanted = Match.normalDoi(checked.claimed.doi)
  const held = head.body.identifiers.filter((each) => each.scheme === "doi").map((each) => each.value)
  const kept = checked.trusted ? undefined : held.at(0)
  const identifiers = kept === undefined ? identifiersOf(head.body.identifiers, checked) : head.body.identifiers
  const already = held.some((value) => Match.normalDoi(value) === wanted)
  const cited = kept === undefined && checked.keep && !already ? checked.cited : undefined
  // Order aside: the same identifiers in another order are no reason for a new revision.
  const sorted = (list: Draft["identifiers"]) =>
    Canonical.json(list.map((each) => `${each.scheme}:${each.value}`).toSorted())
  const changed = sorted(identifiers) !== sorted(head.body.identifiers)
  const source = !changed
    ? head
    : (ResearchRecord.create(
        {
          projectId: store.projectId,
          kind: "source",
          schema: "source@1",
          objectId: head.objectId,
          parent: ResearchRecord.refOf(head),
          author: { voice: "program", id: options.program },
          context: options.context,
          body: {
            type: cited?.type ?? head.body.type,
            identifiers,
            fields:
              cited === undefined
                ? head.body.fields
                : {
                    ...head.body.fields,
                    ...originate(cited.fields, {
                      by: "service",
                      service: cited.name,
                      response: store.admit(cited.response).digest,
                    }),
                  },
          },
        },
        store.algorithm,
      ) as ResearchRecord.Revision<"source">)
  const verdict = written(store, options, checked, [source, copy, representation], kept)
  return {
    source: ResearchRecord.refOf(source),
    revision: source,
    doi: verdict.doi,
    revisions: [...(changed ? [source] : []), verdict.artifact],
    note: verdict.note,
  }
}

/** The copy's head representation, if its text was extracted. */
function textOf(graph: Graph.Graph, copy: ResearchRecord.Revision<"copy">) {
  const found = graph
    .heads(graph.lastSeq)
    .find((entry) => entry.revision.kind === "representation" && entry.revision.body.copy.objectId === copy.objectId)
  return found === undefined ? undefined : graph.get(ResearchRecord.refOf(found.revision), "representation")
}

/** The file's media type from its extension. */
export function mediaTypeOf(file: string) {
  const extension = path.extname(file).toLowerCase()
  if (extension === ".pdf") return Extract.PDF_MIME
  if (extension === ".html" || extension === ".htm") return Extract.HTML_MIME
  if (extension === ".md" || extension === ".markdown") return Extract.MARKDOWN_MIME
  return Extract.TEXT_MIME
}

async function acquire(input: Input, options: Options): Promise<Draft> {
  const draft = await draftOf(input, options)
  if (options.standing === false) return draft
  // Asked while fetching, for the DOI the work may end up with; recorded only if that DOI is confirmed.
  const doi = draft.claimed?.doi ?? draft.identifiers.find((each) => each.scheme === "doi")?.value
  if (doi === undefined) return draft
  const wanted = Match.normalDoi(doi)
  const lookup = draft.claimed?.lookup
  const cited =
    lookup !== undefined && lookup !== "unknown" && !("error" in lookup) && lookup.name === "crossref"
      ? lookup
      : undefined
  const fromCrossref = [
    cited,
    draft.service === undefined ? undefined : { name: draft.service.name ?? "crossref", ...draft.service },
  ]
    .filter((item) => item !== undefined)
    .find((item) => item.name === "crossref" && Match.normalDoi(stringField(item.fields.DOI) ?? "") === wanted)
  const standing = await Card.lookup(doi, options, {
    ...(fromCrossref === undefined ? {} : { crossref: { bytes: fromCrossref.response } }),
    ...(draft.openalex === undefined ? {} : { openalex: draft.openalex }),
  })
  return { ...draft, standing }
}

async function draftOf(input: Input, options: Options): Promise<Draft> {
  if (input.trial !== undefined) return fromTrial(input.trial, options)
  if (input.file !== undefined) return fromFile(input.file, input, options)
  if (input.url !== undefined) return fromUrl(input.url, input, options)
  if (input.doi !== undefined) return fromDoi(input.doi, options)
  throw new Error("give a file, a url, a doi or a trial")
}

/**
 * A trial registration's draft: the registry's JSON is both the copy and the citation service's answer, so every field
 * names it as its origin, and the text is the record's fields laid out as sections (`Trial.read`), not a paper's.
 */
async function fromTrial(value: string, options: Options): Promise<Draft> {
  const id = Search.trialId(value)
  if (id === undefined) throw new Error(`${value} is not a ClinicalTrials.gov id (NCT and eight digits)`)
  const study = await Trial.fetchStudy(id, options)
  return {
    type: Trial.TYPE,
    identifiers: [{ scheme: Trial.SCHEME, value: id }],
    page: {},
    service: { name: "clinicaltrials", fields: study.record.fields, response: study.bytes },
    copy: { bytes: study.bytes, mediaType: Trial.MEDIA_TYPE, content: "full-text", from: study.url },
    extraction: { blocks: study.record.blocks, extractor: Trial.EXTRACTOR, notes: [] },
    notes: [`${id} is a trial registration: its text is the registry record's fields, not a paper`],
  }
}

async function fromFile(file: string, input: Input, options: Options): Promise<Draft> {
  const limit = options.maxBytes ?? Fetch.MAX_BYTES
  const size = Bun.file(file).size
  if (size > limit) throw new Error(`${file} is ${size} bytes; the limit is ${limit}`)
  const bytes = new Uint8Array(await Bun.file(file).arrayBuffer())
  const mediaType = mediaTypeOf(file)
  // A file is still added when no registry can be reached; its own metadata is used instead, and the DOI is unchecked.
  const claimed = input.doi === undefined ? undefined : { doi: input.doi, lookup: await lookupDoi(input.doi, options) }
  const html = mediaType === Extract.HTML_MIME ? new TextDecoder().decode(bytes) : undefined
  const found = html === undefined ? undefined : Metadata.ofPage(Metadata.page(html))
  return {
    type: found?.type ?? "document",
    identifiers: identifiers({ doi: input.doi, tagged: stringField(found?.fields.DOI) }),
    page: found?.fields ?? {},
    copy: { bytes, mediaType, content: "full-text", from: "file" },
    ...(claimed === undefined ? {} : { claimed }),
    ...(html === undefined ? {} : { titleTagged: titleTagged(html) }),
    notes: [],
  }
}

/**
 * What the registries answer for a DOI: Crossref, then DataCite (arXiv's and Zenodo's DOIs are DataCite's). `unknown`
 * when neither knows it; an error when either could not be asked, which leaves the DOI unchecked rather than unknown.
 */
async function lookupDoi(doi: string, options: Options): Promise<Claimed["lookup"]> {
  const fromCrossref = await crossref(doi, options).then(
    (found): Cited | undefined =>
      found === undefined
        ? undefined
        : { name: "crossref", type: found.work.type, fields: found.work.fields, response: found.response },
    (error: unknown) => ({ error: `Crossref could not be asked: ${message(error)}` }),
  )
  if (fromCrossref !== undefined) return fromCrossref
  const fromDatacite = await datacite(doi, options).catch((error: unknown) => ({
    error: `Crossref does not know it and DataCite could not be asked: ${message(error)}`,
  }))
  return fromDatacite ?? "unknown"
}

function titleTagged(html: string) {
  return /<meta\b[^>]*\bcitation_title\b/i.test(html)
}

export const DATACITE = "https://api.datacite.org/dois/application/vnd.citationstyles.csl+json/"

/** A URL's draft. A DOI given with it is looked up while the page is fetched, and checked against the copy. */
async function fromUrl(url: string, input: Input, options: Options): Promise<Draft> {
  const doi = input.doi
  const lookup = doi === undefined ? undefined : lookupDoi(doi, options)
  const draft = await fromPage(url, input, options)
  return doi === undefined || lookup === undefined ? draft : { ...draft, claimed: { doi, lookup: await lookup } }
}

async function fromPage(url: string, input: Input, options: Options): Promise<Draft> {
  const known = URL.canParse(url) ? Resolve.direct(new URL(url)) : undefined
  const skipped = known === undefined ? undefined : await directly(new URL(url), known, options)
  if (skipped !== undefined && "draft" in skipped) return skipped.draft
  const fetched = await Fetch.get(url, options)
  const redirected = fetched.url.href === new URL(url).href ? [] : [`${url} redirected to ${fetched.url.href}`]
  const mediaType = mediaTypeOfResponse(fetched)
  // A URL that promises a PDF and answered with neither a PDF nor a page did not give the work: a stand-in stored in its
  // place would hide the failure behind a source (#154). A page is followed first, since a viewer or a landing page
  // (also one a redirect moved to) may lead to the PDF; it is refused below when it does not.
  const promised = Resolve.promisesPdf(new URL(url))
  if (promised && mediaType !== Extract.PDF_MIME && mediaType !== Extract.HTML_MIME)
    throw notPdf(url, fetched, mediaType, input.doi, skipped?.notes ?? [])
  if (mediaType !== Extract.HTML_MIME)
    return {
      type: mediaType === Extract.PDF_MIME ? "document" : "webpage",
      identifiers: identifiers({ url: fetched.url.href, doi: input.doi }),
      page: {},
      copy: { bytes: fetched.bytes, mediaType, content: "full-text", from: fetched.url.href },
      notes: redirected,
    }
  const landing = await follow(fetched, options, input.doi, skipped?.notes ?? [])
  const found = Metadata.ofPage(Metadata.page(landing.html, landing.url.href), true)
  const doi = { doi: input.doi, tagged: stringField(found.fields.DOI) }
  // The PDF's own URL served a page (a viewer) that led to no PDF: the page is not the work either.
  if (landing.pdf === undefined && promised)
    throw notPdf(
      url,
      fetched,
      mediaType,
      input.doi,
      landing.notes.filter((note) => note !== PAGE_STORED),
    )
  if (landing.pdf === undefined)
    return {
      type: found.type,
      identifiers: identifiers({ url: landing.url.href, ...doi }),
      page: found.fields,
      titleTagged: titleTagged(landing.html),
      copy: { bytes: landing.bytes, mediaType, content: "full-text", from: landing.url.href },
      ...(landing.openalex === undefined ? {} : { openalex: landing.openalex }),
      notes: [...redirected, ...landing.notes],
    }
  // The copy is the PDF; what the page said about the work is kept as the page's answer, with the page's bytes.
  // A PDF is a document, not a web page, unless the page names the journal it is in.
  return {
    type: Metadata.ofPage(Metadata.page(landing.html, landing.url.href)).type,
    identifiers: identifiers({ url: landing.url.href, ...doi }),
    page: {},
    ...(Object.keys(found.fields).length === 0 ? {} : { landing: { fields: found.fields, response: landing.bytes } }),
    titleTagged: titleTagged(landing.html),
    copy: { bytes: landing.pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: landing.pdf.url.href },
    ...(landing.openalex === undefined ? {} : { openalex: landing.openalex }),
    notes: [...redirected, ...landing.notes],
  }
}

const PAGE_STORED = "no PDF of the full text was found, so the page itself is stored"

/**
 * The refusal of a URL that promised a PDF and gave something else, after any page it served was followed. Nothing is
 * stored.
 */
function notPdf(
  url: string,
  fetched: Fetch.Fetched,
  mediaType: string,
  doi: string | undefined,
  notes: readonly string[] = [],
) {
  const what = mediaType === Extract.HTML_MIME ? "an HTML page" : `${fetched.mediaType || "an unnamed type"}, not a PDF`
  const where =
    fetched.url.href === new URL(url).href
      ? `${url} promised a PDF but answered with ${what}`
      : `${url} promised a PDF but redirected to ${fetched.url.href}, ${what}`
  const why = mediaType === Extract.HTML_MIME ? " (a maintenance, sign-in or error page?)" : ""
  const led = notes.length === 0 ? "" : `, which led to no PDF (${notes.join("; ")})`
  // An add made by DOI already took that route to this URL: only the file is left to try.
  const next = doi === undefined ? "Add the PDF as a file, or add the work by its DOI" : "Add the PDF as a file"
  return new Fetch.FetchError("unwanted", `${where}${why}${led}, so nothing was stored. ${next}`)
}

/**
 * A preprint whose PDF and DOI its URL names: the PDF and the citation are fetched at once, from different hosts, and
 * the page is never fetched. Answers notes instead of a draft when either cannot be had, and the page is read as usual.
 */
async function directly(
  url: URL,
  known: Resolve.Direct,
  options: Options,
): Promise<{ readonly draft: Draft } | { readonly notes: readonly string[] }> {
  const citation: Promise<Cited | undefined> =
    known.arxiv === undefined
      ? crossref(known.doi, options).then((found) =>
          found === undefined
            ? undefined
            : { name: "crossref", type: found.work.type, fields: found.work.fields, response: found.response },
        )
      : datacite(known.doi, options)
  const failed = (error: unknown) => ({ error: message(error) })
  const [pdf, cited] = await Promise.all([pdfAt(known.pdf, options, new Set()).catch(failed), citation.catch(failed)])
  if (pdf === undefined || "error" in pdf)
    return {
      notes: [
        `${known.pdf.href} could not be fetched directly (${pdf === undefined ? "it is not a PDF" : pdf.error}), so the page was read`,
      ],
    }
  if (cited === undefined || "error" in cited)
    return {
      notes: [
        `the citation for ${known.doi} could not be had (${cited === undefined ? "not found" : cited.error}), so the page was read for it`,
      ],
    }
  return {
    draft: {
      type: cited.type,
      identifiers: [
        { scheme: "doi", value: known.doi },
        ...(known.arxiv === undefined ? [] : [{ scheme: "arxiv", value: known.arxiv }]),
        { scheme: "url", value: url.href },
      ],
      page: {},
      service: { name: cited.name, fields: cited.fields, response: cited.response },
      copy: { bytes: pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: pdf.url.href },
      notes: [
        `the PDF was fetched directly from ${pdf.url.href}, and the citation from ${cited.name}, without the page`,
      ],
    },
  }
}

interface Cited {
  readonly name: string
  readonly type: string
  readonly fields: Metadata.Fields
  readonly response: Uint8Array
}

/** The citation DataCite registered for a DOI, such as an arXiv preprint's. arXiv's own API forbids crawlers. */
async function datacite(doi: string, options: Options): Promise<Cited | undefined> {
  const fetched = await Fetch.get(`${options.datacite ?? DATACITE}${doi}`, {
    ...options,
    maxBytes: 2 * 1024 * 1024,
  }).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404) return undefined
    throw error
  })
  if (fetched === undefined) return undefined
  const found = Metadata.csl(new TextDecoder().decode(fetched.bytes))
  return found === undefined ? undefined : { name: "datacite", ...found, response: fetched.bytes }
}

interface Followed {
  /** The page the work was found on, as served or as rendered. */
  readonly url: URL
  readonly html: string
  readonly bytes: Uint8Array
  readonly pdf?: Fetch.Fetched
  /** OpenAlex's answer, when it was asked for an open-access copy. */
  readonly openalex?: Standing.Answer
  readonly notes: readonly string[]
}

/**
 * The full text a landing page leads to: the PDF its tags, links or platform name; failing those, the page rendered
 * with JavaScript; failing that, the PDF OpenAlex knows for its DOI. At most `Resolve.MAX_CANDIDATES` URLs are tried
 * at each step, and every one is asked of the caller's rules.
 */
async function follow(
  page: Fetch.Fetched,
  options: Options,
  doi: string | undefined,
  before: readonly string[],
): Promise<Followed> {
  const notes: string[] = [...before]
  const sink: { openalex?: Standing.Answer } = {}
  let url = page.url
  let bytes = page.bytes
  let html = new TextDecoder().decode(bytes)
  const archived = Resolve.archiveItem(url)
  const tried = new Set<string>()
  const attempt = async (candidates: readonly Resolve.Candidate[]) => {
    for (const candidate of candidates) {
      if (tried.has(candidate.url.href)) continue
      tried.add(candidate.url.href)
      const pdf = await pdfAt(candidate.url, options, tried).catch((error: unknown) => {
        notes.push(`${candidate.url.href} (${candidate.how}) could not be fetched: ${message(error)}`)
        return undefined
      })
      if (pdf !== undefined) {
        notes.push(`the PDF was found through ${candidate.how}: ${pdf.url.href}`)
        return pdf
      }
    }
    return undefined
  }
  const done = (pdf?: Fetch.Fetched): Followed => ({
    url,
    html,
    bytes,
    ...(pdf === undefined ? {} : { pdf }),
    ...(sink.openalex === undefined ? {} : { openalex: sink.openalex }),
    notes,
  })
  if (archived !== undefined) {
    const metadata = await Fetch.get(`https://archive.org/metadata/${encodeURIComponent(archived)}`, options).catch(
      (error: unknown) => {
        notes.push(`archive.org's metadata for ${archived} could not be fetched: ${message(error)}`)
        return undefined
      },
    )
    const candidate =
      metadata === undefined ? undefined : Resolve.archivePdf(archived, new TextDecoder().decode(metadata.bytes))
    const pdf = candidate === undefined ? undefined : await attempt([candidate])
    if (pdf !== undefined) return done(pdf)
  }
  const fromPage = await attempt(Resolve.candidates(html, url))
  if (fromPage !== undefined) return done(fromPage)
  // An archive.org item's files are known from its API; its page is a script shell with nothing more to give.
  if (archived === undefined && options.render !== false && Render.needsScripts(html)) {
    const rendered = await (options.render ?? Render.chromium)(url, options.allow).catch((error: unknown) => {
      notes.push(`the page seems to need JavaScript, but could not be rendered: ${message(error)}`)
      return undefined
    })
    if (rendered !== undefined) {
      url = rendered.url
      html = rendered.html
      bytes = new TextEncoder().encode(rendered.html)
      notes.push("the page was rendered with JavaScript, and the rendered page is what is stored")
      const fromRendered = await attempt(Resolve.candidates(html, url))
      if (fromRendered !== undefined) return done(fromRendered)
    }
  }
  const pageDoi = doi ?? Metadata.page(html, url.href).doi
  if (pageDoi !== undefined) {
    const fromOpenAlex = await openAccess(pageDoi, options, notes, sink)
    const pdf = await attempt(fromOpenAlex)
    if (pdf !== undefined) return done(pdf)
  }
  notes.push(PAGE_STORED)
  return done()
}

/** The PDF at `url`, or behind the one viewer page it serves (an OJS galley, a repository's item page). */
async function pdfAt(url: URL, options: Options, tried: Set<string>): Promise<Fetch.Fetched | undefined> {
  // A PDF, or a viewer page that may lead to one; anything else is cancelled after its first bytes.
  const fetched = await Fetch.get(url, {
    ...options,
    accept: (type, head) => Resolve.isPdf(head) || type === "text/html" || type === "application/xhtml+xml",
  })
  if (Resolve.isPdf(fetched.bytes)) return fetched
  if (mediaTypeOfResponse(fetched) !== Extract.HTML_MIME) return undefined
  for (const candidate of Resolve.candidates(new TextDecoder().decode(fetched.bytes), fetched.url)) {
    if (tried.has(candidate.url.href)) continue
    tried.add(candidate.url.href)
    const inner = await Fetch.get(candidate.url, { ...options, accept: (_, head) => Resolve.isPdf(head) }).catch(
      () => undefined,
    )
    if (inner !== undefined && Resolve.isPdf(inner.bytes)) return inner
  }
  return undefined
}

/** The open-access copies OpenAlex lists for a DOI. Not finding the work, or not reaching OpenAlex, is a note. */
async function openAccess(doi: string, options: Options, notes: string[], sink?: { openalex?: Standing.Answer }) {
  const url = `${options.openalex ?? Resolve.OPENALEX}doi:${encodeURIComponent(doi)}`
  // OpenAlex answers a DOI it does not hold with 404, which is an answer: it lists no copy.
  const fetched = await Fetch.get(url, options).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404) return null
    notes.push(`OpenAlex could not be asked for an open-access copy of ${doi}: ${message(error)}`)
    if (sink !== undefined) sink.openalex = { error: message(error) }
    return undefined
  })
  if (fetched === null && sink !== undefined) sink.openalex = { found: false }
  if (fetched === null) notes.push(`OpenAlex lists no open-access copy of ${doi}`)
  if (fetched === undefined || fetched === null) return []
  if (sink !== undefined) sink.openalex = { bytes: fetched.bytes }
  const found = Resolve.openAlexLocations(new TextDecoder().decode(fetched.bytes))
  if (found.length === 0) notes.push(`OpenAlex lists no open-access copy of ${doi}`)
  return found
}

async function fromDoi(doi: string, options: Options): Promise<Draft> {
  const notes: string[] = []
  // Crossref gives the citation and OpenAlex the open-access copies; they are different hosts, so both are asked at once.
  const sink: { openalex?: Standing.Answer } = {}
  const [fromCrossref, openlyAt] = await Promise.all([crossref(doi, options), openAccess(doi, options, notes, sink)])
  // arXiv's and Zenodo's DOIs are DataCite's: asked when Crossref does not know the DOI.
  const fromDatacite = fromCrossref === undefined ? await datacite(doi, options) : undefined
  if (fromCrossref === undefined && fromDatacite === undefined)
    throw new Error(`neither Crossref nor DataCite knows the DOI ${doi}`)
  const service =
    fromCrossref !== undefined
      ? { name: "crossref", work: fromCrossref.work, response: fromCrossref.response }
      : {
          name: "datacite",
          work: { type: fromDatacite!.type, fields: fromDatacite!.fields },
          response: fromDatacite!.response,
        }
  const cited = { name: service.name, type: service.work.type, fields: service.work.fields, response: service.response }
  // An arXiv DOI names its PDF, which is tried first.
  const arxiv = /^10\.48550\/arxiv\.(.+)$/i.exec(doi.trim())?.[1]
  const located = [
    ...(arxiv === undefined ? [] : [{ url: new URL(`https://arxiv.org/pdf/${arxiv}`), how: "arXiv" }]),
    ...openlyAt.filter((each) => arxiv === undefined || !each.url.href.startsWith(`https://arxiv.org/pdf/${arxiv}`)),
  ]
  // An open-access copy is the full text; the citation still comes from Crossref. A PDF whose opening does not carry
  // the DOI's title is another work (a landing page's or a shadow source's wrong file), and is turned away.
  for (const candidate of located) {
    const pdf = await pdfAt(candidate.url, options, new Set()).catch((error: unknown) => {
      notes.push(`${candidate.url.href} (${candidate.how}) could not be fetched: ${message(error)}`)
      return undefined
    })
    if (pdf === undefined) continue
    const extraction = await extractPdf(pdf.bytes, options)
    // A scan with no text to compare is kept, and the verdict says it could not be checked.
    const compared = compareCopy(doi, service.work.fields, { fields: {} }, extraction)
    if (compared.verdict === "mismatch") {
      notes.push(
        `${pdf.url.href} (${candidate.how}) was turned away: ${failedOf(compared).join(", ")} did not match the DOI's`,
      )
      continue
    }
    return {
      type: service.work.type,
      identifiers: identifiers({ doi }),
      page: {},
      service: { name: service.name, fields: service.work.fields, response: service.response },
      copy: { bytes: pdf.bytes, mediaType: Extract.PDF_MIME, content: "full-text", from: pdf.url.href },
      claimed: { doi, lookup: cited, anchored: true },
      extraction,
      ...(sink.openalex === undefined ? {} : { openalex: sink.openalex }),
      notes: [...notes, `the PDF was found through ${candidate.how}: ${pdf.url.href}`],
    }
  }
  const abstract = fromCrossref?.work.abstract
  return {
    type: service.work.type,
    identifiers: identifiers({ doi }),
    page: {},
    service: { name: service.name, fields: service.work.fields, response: service.response },
    ...(sink.openalex === undefined ? {} : { openalex: sink.openalex }),
    ...(abstract === undefined
      ? {}
      : {
          copy: {
            bytes: new TextEncoder().encode(abstract),
            mediaType: Extract.TEXT_MIME,
            content: "abstract" as const,
            from: `https://doi.org/${encodeURI(doi)}`,
          },
        }),
    notes: [
      abstract === undefined
        ? `${service.name === "crossref" ? "Crossref" : "DataCite"} supplied no abstract and no full text; add a file or a URL to quote from it`
        : "only the abstract is stored, so every quote from it is flagged abstract-only",
      ...notes,
    ],
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

interface Extraction {
  readonly blocks: readonly Extract.Block[]
  readonly extractor: { readonly id: string; readonly version: string }
  /** The pages whose text OCR made, when any did. */
  readonly ocr?: readonly number[]
  readonly notes: readonly string[]
}

/** The copy's text as blocks. A PDF that pdf.js cannot open is still stored; it just has no text. */
async function extract(draft: Draft, options: Options): Promise<Extraction | undefined> {
  if (draft.extraction !== undefined) return draft.extraction
  if (draft.copy === undefined) return undefined
  const { bytes, mediaType } = draft.copy
  if (mediaType !== Extract.PDF_MIME) {
    const blocks = Extract.blocksOf(mediaType, bytes)
    return blocks === undefined
      ? undefined
      : { blocks, extractor: { id: extractorOf(mediaType), version: "1" }, notes: [] }
  }
  return extractPdf(bytes, options)
}

/**
 * A PDF's text. Pages with no text layer are read by OCR when an engine is at hand; the extractor's version then
 * names the engine, its version and language (`3+pdfjs-6.4.299+ocr-tesseract-5.4.0-eng`), since another engine
 * reads the same scan differently, and the representation is marked as OCR-made.
 */
async function extractPdf(bytes: Uint8Array, options: Options): Promise<Extraction> {
  const engine = options.ocr === false ? undefined : (options.ocr ?? Ocr.engine)
  const read = await Pdf.blocks(bytes, engine === undefined ? {} : { ocr: engine }).then(
    (value) => value,
    (error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }),
  )
  if ("error" in read)
    return {
      blocks: [],
      extractor: { id: Pdf.ID, version: Pdf.VERSION },
      notes: [`the PDF could not be read: ${read.error}`],
    }
  return {
    blocks: read.blocks,
    extractor: { id: Pdf.ID, version: read.ocr === undefined ? Pdf.VERSION : `${Pdf.VERSION}+ocr-${read.ocr.engine}` },
    ...(read.ocr === undefined ? {} : { ocr: read.ocr.pages }),
    notes: [
      ...(read.dropped > 0 ? [`${read.dropped} running header, footer and page-number lines were left out`] : []),
      ...(read.ocr === undefined
        ? []
        : [
            `${pages(read.ocr.pages)} had no text layer and ${read.ocr.pages.length === 1 ? "was" : "were"} read by OCR (${read.ocr.engine})`,
          ]),
      ...(read.unread === undefined
        ? []
        : [
            engine === undefined
              ? `${pages(read.unread)} had no text (a scan, or a blank page), and OCR was turned off`
              : read.noEngine
                ? `${pages(read.unread)} had no text (a scan, or a blank page), and no OCR engine could be started`
                : `OCR could not read ${pages(read.unread)}`,
          ]),
    ],
  }
}

/** `page 3`, `pages 1-4, 7`. */
function pages(numbers: readonly number[]) {
  const runs: string[] = []
  for (const number of numbers) {
    const last = runs.at(-1)
    const end = last === undefined ? undefined : Number(/(\d+)$/.exec(last)![1])
    if (last !== undefined && end === number - 1) runs[runs.length - 1] = `${last.replace(/-\d+$/, "")}-${number}`
    else runs.push(String(number))
  }
  return `${numbers.length === 1 ? "page" : "pages"} ${runs.join(", ")}`
}

/** The revisions an add writes. Every field names where it came from: the service's stored answer, or the copy. */
function build(store: Store.Store, input: Input, options: Options, draft: Draft, extraction: Extraction | undefined) {
  const checked = check(draft, extraction)
  const cites = citesOf(draft, checked)
  const service = cites.service
  const response = service === undefined ? undefined : store.admit(service.response).digest
  const landing = draft.landing === undefined ? undefined : store.admit(draft.landing.response).digest
  const copyBlob = draft.copy === undefined ? undefined : store.admit(draft.copy.bytes).digest
  const proposedTitle = draft.proposed?.considered.proposal?.title
  const fields = {
    ...(copyBlob === undefined ? {} : originate(draft.page, { by: "file", copy: copyBlob })),
    // Read from the PDF itself; a landing page's or a registry's title, when there is one, replaces it below.
    ...(copyBlob === undefined || proposedTitle === undefined
      ? {}
      : originate({ title: proposedTitle }, { by: "file", copy: copyBlob })),
    ...(landing === undefined || draft.landing === undefined
      ? {}
      : originate(draft.landing.fields, { by: "service", service: "landing-page", response: landing })),
    ...(response === undefined || service === undefined
      ? {}
      : originate(service.fields, { by: "service", service: service.name ?? "crossref", response })),
  }
  const source = Receipt.program(store, options, "source", {
    type: cites.type,
    identifiers: checked === undefined ? draft.identifiers : identifiersOf(draft.identifiers, checked),
    fields,
  })
  const metadata = input.title === undefined ? [] : [title(store, options, source, input.title)]
  const built = assemble(store, options, draft, extraction, source, copyBlob)
  const standing = standingOf(store, options, draft, source)
  const read =
    draft.proposed === undefined
      ? undefined
      : titled(store, options, draft.proposed, [source, built.copy, built.representation])
  const extra = {
    all: [...(read === undefined ? [] : [read.artifact]), ...(standing?.revisions ?? [])],
    notes: [...(read?.notes ?? []), ...(standing?.notes ?? [])],
  }
  const withStanding = standing === undefined ? {} : { standing }
  if (checked === undefined)
    return {
      ...built,
      ...withStanding,
      doi: undefined,
      all: [...built.all, ...extra.all, ...metadata],
      notes: [...built.notes, ...extra.notes],
    }
  const verdict = written(store, options, checked, [source, built.copy, built.representation])
  return {
    ...built,
    ...withStanding,
    doi: verdict.doi,
    all: [...built.all, verdict.artifact, ...extra.all, ...metadata],
    notes: [...built.notes, ...extra.notes, verdict.note],
  }
}

/**
 * The standing answers a draft holds, recorded over `source` when the DOI they answer for is one of its confirmed
 * DOIs. A `doi-unverified` DOI may name another work, so its retraction is never recorded as this one's.
 */
function standingOf(store: Store.Store, options: Options, draft: Draft, source: ResearchRecord.Revision<"source">) {
  const asked = draft.standing
  if (asked === undefined) return undefined
  const wanted = Match.normalDoi(asked.doi)
  const confirmed = source.body.identifiers.some(
    (each) => each.scheme === "doi" && Match.normalDoi(each.value) === wanted,
  )
  // The DOI's own verdict already says it needs review; its standing waits until it is confirmed.
  if (!confirmed) return undefined
  const made = Card.revisions(store, options, source, asked)
  return { revisions: made.revisions, notes: made.notes, doi: asked.doi, source: source.objectId }
}

/**
 * What `library_add` reports of a source's standing, read from the record once the answers are committed: an earlier
 * notice still counts when this lookup could not be made.
 */
function checkOf(store: Store.Store, standing: { readonly doi: string; readonly source: string }): StandingCheck {
  const read = Standing.read(store, store.graph(), standing.source)
  return {
    doi: standing.doi,
    status: read.status,
    needsReview: [...Standing.BLOCKING, ...Standing.DISCLOSED].includes(read.status),
    detail: Standing.describe(read),
    artifacts: read.read,
  }
}

/** The source's copy and its text, as far as each could be had. */
function assemble(
  store: Store.Store,
  options: Options,
  draft: Draft,
  extraction: Extraction | undefined,
  source: ResearchRecord.Revision<"source">,
  copyBlob: Canonical.Digest | undefined,
) {
  if (draft.copy === undefined || copyBlob === undefined)
    return { status: "metadata-only" as const, source, all: [source], notes: [] }
  const copy = Receipt.program(store, options, "copy", {
    source: ResearchRecord.refOf(source),
    blob: copyBlob,
    mediaType: draft.copy.mediaType,
    size: draft.copy.bytes.length,
    content: draft.copy.content,
    retrieved: { from: draft.copy.from, at: Receipt.now(options) },
    licence: "none",
  })
  const extracted = represent(store, options, copy, extraction)
  if (extracted.representation === undefined)
    return { status: "no-text" as const, source, copy, all: [source, copy], notes: extracted.notes }
  return {
    status: draft.copy.content === "abstract" ? ("abstract-only" as const) : ("added" as const),
    source,
    copy,
    representation: extracted.representation,
    all: [source, copy, extracted.representation],
    notes: extracted.notes,
  }
}

interface Checked {
  readonly claimed: Claimed
  readonly verdict: DoiCheck["verdict"]
  readonly compared?: Match.Compared
  /** What the registry answered, when it knew the DOI. */
  readonly cited?: Cited
  /** The DOI is the source's `doi` identifier. Otherwise it is kept as `doi-unverified`. */
  readonly trusted: boolean
  /** The DOI's citation fields are the source's. Never so when they name another work, or no registry knows them. */
  readonly keep: boolean
}

/**
 * A DOI's citation compared with a copy's fields and the opening of its text. OCR can misread a title, so where the
 * text is OCR-made and does not match, the copy is judged as a scan without text was: on its fields alone.
 */
function compareCopy(
  doi: string,
  fields: Parameters<typeof Match.compare>[1],
  stored: Parameters<typeof Match.compare>[2],
  extraction: Extraction | undefined,
) {
  const text = extraction === undefined ? "" : opening(extraction.blocks)
  const compared = Match.compare(doi, fields, { ...stored, ...(text.trim() === "" ? {} : { text }) })
  if (compared.verdict !== "mismatch" || extraction?.ocr === undefined) return compared
  return Match.compare(doi, fields, stored)
}

/** A given DOI's citation compared with the copy. Undefined when no DOI was given, or the copy is the DOI's abstract. */
function check(draft: Draft, extraction: Extraction | undefined): Checked | undefined {
  const claimed = draft.claimed
  if (claimed === undefined) return undefined
  const lookup = claimed.lookup
  const cited = lookup === "unknown" || "error" in lookup ? undefined : lookup
  const compared =
    cited === undefined
      ? undefined
      : compareCopy(
          claimed.doi,
          cited.fields,
          {
            fields: draft.landing?.fields ?? draft.page,
            ...(draft.titleTagged === undefined ? {} : { citationTitle: draft.titleTagged }),
          },
          extraction,
        )
  const verdict = lookup === "unknown" ? "unknown" : (compared?.verdict ?? "unchecked")
  const trusted = claimed.anchored === true || verdict === "match" || verdict === "differs"
  return {
    claimed,
    verdict,
    ...(compared === undefined ? {} : { compared }),
    ...(cited === undefined ? {} : { cited }),
    trusted,
    keep: trusted || verdict === "unchecked",
  }
}

/** The citation service whose answer the source cites, and the type it gives: the draft's own, or the DOI's when it may be kept. */
function citesOf(draft: Draft, checked: Checked | undefined) {
  const own = { service: draft.service, type: draft.type }
  if (checked === undefined || (checked.keep && draft.service !== undefined)) return own
  const cited = checked.cited
  if (checked.keep && cited !== undefined)
    return { service: { name: cited.name, fields: cited.fields, response: cited.response }, type: cited.type }
  if (checked.keep) return own
  // A preprint page's own DOI, named by its URL, still cites the page's work when the given DOI is another's.
  const tagged = stringField(draft.service?.fields.DOI)
  const another = tagged !== undefined && Match.normalDoi(tagged) !== Match.normalDoi(checked.claimed.doi)
  return another ? own : { service: undefined, type: draft.type }
}

/**
 * The given DOI stays the source's `doi` only when it was confirmed, and then the DOIs that could not be are dropped.
 * Otherwise it is named, but as `doi-unverified`.
 */
function identifiersOf(found: Draft["identifiers"], checked: Checked) {
  const wanted = Match.normalDoi(checked.claimed.doi)
  const scheme = checked.trusted ? "doi" : UNVERIFIED
  const others = found.filter(
    (each) =>
      !(checked.trusted && each.scheme === UNVERIFIED) &&
      !((each.scheme === "doi" || each.scheme === UNVERIFIED) && Match.normalDoi(each.value) === wanted),
  )
  return [{ scheme, value: checked.claimed.doi }, ...others]
}

/**
 * The comparison as a program artifact over the source, its copy and its text. It holds the DOI's citation fields
 * themselves, so the verdict can be checked again from the record alone, without the registry.
 */
function written(
  store: Store.Store,
  options: Options,
  checked: Checked,
  over: readonly (ResearchRecord.Revision | undefined)[],
  kept?: string,
) {
  const output = {
    doi: checked.claimed.doi,
    verdict: checked.verdict,
    anchored: checked.claimed.anchored === true,
    lookup: lookupOf(store, checked.claimed.lookup),
    ...(checked.cited === undefined ? {} : { claimed: checked.cited.fields }),
    fields: checked.compared?.fields ?? [],
    rules: Match.RULES,
  }
  const artifact = Receipt.program(store, options, "artifact", {
    inputs: over
      .filter((revision) => revision !== undefined)
      .map(ResearchRecord.refOf)
      .toSorted(Ref.compare),
    output: {
      digest: store.admit(new TextEncoder().encode(Canonical.json(output))).digest,
      schema: Match.SCHEMA,
      mediaType: "application/json",
    },
    transformation: Match.TRANSFORMATION,
  })
  const fields = checked.compared === undefined ? [] : failedOf(checked.compared)
  const doi: DoiCheck = {
    doi: checked.claimed.doi,
    verdict: checked.verdict,
    needsReview: checked.verdict !== "match",
    fields,
    artifact: ResearchRecord.refOf(artifact),
  }
  return { artifact, doi, note: noteOf(checked, fields, kept) }
}

/** What the registry answered, as the verdict records it. Its answer is stored, so the record holds what was compared. */
function lookupOf(store: Store.Store, lookup: Claimed["lookup"]) {
  if (lookup === "unknown") return { found: false }
  if ("error" in lookup) return { error: lookup.error }
  return { service: lookup.name, response: store.admit(lookup.response).digest }
}

function noteOf(checked: Checked, fields: readonly string[], kept: string | undefined) {
  const doi = checked.claimed.doi
  const lookup = checked.claimed.lookup
  const failed = fields.join(", ")
  if (checked.verdict === "match") return `the DOI ${doi}'s citation matches the copy`
  if (kept !== undefined && !checked.trusted)
    return `the DOI ${doi} could not be confirmed against this copy (${checked.verdict}${failed === "" ? "" : `: ${failed}`}); the source keeps its DOI ${kept} and was not changed`
  if (checked.verdict === "differs")
    return `the DOI ${doi} names this work, but its ${failed} differ from the copy's (a preprint or another edition, perhaps); the source needs review`
  if (checked.verdict === "unknown")
    return `neither Crossref nor DataCite knows the DOI ${doi}, so it is kept as ${UNVERIFIED}; the source needs review`
  if (checked.verdict === "mismatch")
    return `the DOI ${doi} does not match the copy (${failed}): one of them is another work. Its citation was not used, the DOI is kept as ${UNVERIFIED}, and the source needs review`
  const short = checked.compared?.fields.find((item) => item.field === "title")?.short
  const why =
    lookup !== "unknown" && "error" in lookup
      ? lookup.error
      : short === "found"
        ? `its title has fewer than ${Match.RULES.mainTitleWords} content words, so the copy's opening must also name its authors and year, and it does not name both`
        : short === "missing"
          ? `its title has fewer than ${Match.RULES.mainTitleWords} content words and is not in the copy's opening`
          : "the copy has no title or text to compare"
  if (checked.claimed.anchored)
    return `the copy could not be checked against the DOI ${doi} (${why}); the source needs review`
  return `the DOI ${doi} could not be checked against the copy (${why}), so it is kept as ${UNVERIFIED}; the source needs review`
}

function failedOf(compared: Match.Compared) {
  return compared.fields.filter((item) => item.result === "mismatch").map((item) => item.field)
}

const REFERENCES = /^(\d+\.?\s*)?(references|bibliography|works cited|literature cited|notes)$/i

/** The opening of a copy's text: its first pages when it has pages, otherwise its first characters. */
function opening(all: readonly Extract.Block[]) {
  // A reference list names other works' titles, authors, years and DOIs, so the opening stops where it starts.
  const end = all.findIndex((block) => block.kind === "heading" && REFERENCES.test(block.text.trim()))
  const blocks = end === -1 ? all : all.slice(0, end)
  const paged = blocks.some((block) => block.layout !== undefined && block.layout.length > 0)
  if (paged)
    return blocks
      .filter((block) => (block.layout?.[0]?.page ?? Infinity) <= Match.RULES.openingPages)
      .map((block) => block.text)
      .join("\n")
  return blocks
    .map((block) => block.text)
    .join("\n")
    .slice(0, Match.RULES.openingChars)
}

/** The representation of a copy's text, or the reason there is none. */
function represent(
  store: Store.Store,
  options: Options,
  copy: ResearchRecord.Revision<"copy">,
  extraction: Extraction | undefined,
) {
  const extracted = extraction === undefined ? undefined : Tree.build(extraction.blocks, extraction.ocr)
  const notes = extraction?.notes ?? []
  if (extraction === undefined || extracted === undefined || extracted.text.trim() === "") {
    const note =
      copy.body.mediaType === Extract.PDF_MIME
        ? "the PDF has no text layer that could be read (a scan, perhaps); the file is stored, but it cannot be quoted"
        : "the extractor found no text in this file"
    return { representation: undefined, notes: [...notes, note] }
  }
  const representation = Receipt.program(store, options, "representation", {
    copy: ResearchRecord.refOf(copy),
    blob: store.admit(new TextEncoder().encode(extracted.text)).digest,
    extractor: extraction.extractor,
    tree: { digest: store.admit(Tree.encode(extracted.tree)).digest, schema: Tree.SCHEMA },
    ocr: extraction.ocr !== undefined,
  })
  return { representation, notes }
}

function hasText(graph: Graph.Graph, copy: ResearchRecord.Revision<"copy">) {
  return graph
    .heads(graph.lastSeq)
    .some((entry) => entry.revision.kind === "representation" && entry.revision.body.copy.objectId === copy.objectId)
}

/**
 * A proposed title is the initiator's metadata: an agent's is a judgment, flagged on every claim that cites the
 * source; a researcher's is a decision, with how it was confirmed.
 */
function title(store: Store.Store, options: Options, source: ResearchRecord.Revision<"source">, value: string) {
  const initiator = options.context.initiator
  const body = { type: "metadata", source: ResearchRecord.refOf(source), field: "title", value }
  if (initiator.voice === "program") throw new Error("a title is proposed by an agent or the researcher")
  const decision = initiator.voice === "researcher"
  const content = decision
    ? {
        ...body,
        reason: "the researcher gave the title when adding the work",
        attestation: options.attestation ?? { level: "unattested", surface: TOOL },
      }
    : { ...body, reason: "the agent gave the title when adding the work" }
  const objectId = decision
    ? ResearchRecord.decisionObjectId(content as ResearchRecord.Body<"decision">, store.algorithm)
    : Receipt.objectId("judgment")
  // A decision's object id is derived from its subject, so a second title for the same source revises the first.
  const previous = decision ? store.latest(objectId) : undefined
  return ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: decision ? "decision" : "judgment",
      schema: decision ? "decision@1" : "judgment@1",
      objectId,
      parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
      author: initiator,
      context: options.context,
      body: content,
    },
    store.algorithm,
  )
}

function tool(input: Input, output: unknown): Receipt.Tool {
  return {
    tool: TOOL,
    version: VERSION,
    replay: "stored",
    input,
    output,
    schema: { input: "library-add-input@1", output: "library-add-output@1" },
  }
}

/**
 * Crossref's public pool allows five DOI lookups a second, one at a time (its polite pool, with `CROSSREF_MAILTO`, ten):
 * lookups go one at a time, spaced this far apart, and a 429 is asked again as for a search.
 */
export const CROSSREF_DOI_GAP_MS = 220
export const CROSSREF_DOI_POLITE_GAP_MS = 110

async function crossref(doi: string, options: Options) {
  const url = new URL(`${options.crossref ?? CROSSREF}${encodeURIComponent(doi)}`)
  const mailto = Search.crossrefMailto(options)
  if (mailto !== undefined) url.searchParams.set("mailto", mailto)
  const gap = mailto === undefined ? CROSSREF_DOI_GAP_MS : CROSSREF_DOI_POLITE_GAP_MS
  // Crossref answers an unknown DOI with 404; any other failure, a rate limit included, is the caller's to see.
  const fetched = await Search.inLane("crossref-doi", gap, () =>
    Fetch.get(url, { ...options, retries: Fetch.API_RETRIES }),
  ).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404) return undefined
    throw error
  })
  if (fetched === undefined) return undefined
  const work = Metadata.crossref(new TextDecoder().decode(fetched.bytes))
  return work === undefined ? undefined : { work, response: fetched.bytes }
}

/**
 * A PDF that came with no title from a page or a registry gets one read from itself (#159). With no DOI given, Crossref
 * is asked by that title, and a record it names is used only when the copy's opening carries the record's title, one
 * of its authors and its year: the check a given DOI gets (#55), with the year required, never against the guess.
 */
async function proposeTitle(draft: Draft, extraction: Extraction | undefined, options: Options): Promise<Draft> {
  if (draft.copy?.mediaType !== Extract.PDF_MIME || hasTitle(draft)) return draft
  const metadata = await Pdf.metadata(draft.copy.bytes).catch(() => ({}))
  const considered = Title.propose(metadata, extraction?.blocks ?? [], extraction?.ocr ?? [])
  const proposal = considered.proposal
  const doi =
    draft.claimed !== undefined || draft.identifiers.some((each) => each.scheme === "doi" || each.scheme === UNVERIFIED)
  if (proposal === undefined || doi || options.titleSearch === false || extraction === undefined)
    return { ...draft, proposed: { considered } }
  const search = await searchByTitle(proposal.title, extraction, options)
  const taken = search.taken
  // A DOI found by the title is looked up for its standing as a given one is while fetching (`acquire`).
  const standing =
    taken === undefined || options.standing === false
      ? undefined
      : await Card.lookup(taken.doi, options, { crossref: { bytes: taken.cited.response } })
  return {
    ...draft,
    proposed: { considered, search },
    ...(taken === undefined ? {} : { claimed: { doi: taken.doi, lookup: taken.cited } }),
    ...(standing === undefined ? {} : { standing }),
  }
}

/** Whether a page, a landing page or a registry already gave the work a title. */
function hasTitle(draft: Draft) {
  return [draft.page.title, draft.landing?.fields.title, draft.service?.fields.title].some(
    (value) => typeof value === "string" && value.trim() !== "",
  )
}

async function searchByTitle(query: string, extraction: Extraction, options: Options): Promise<Searched> {
  const base = (options.crossref ?? CROSSREF).replace(/\/+$/, "")
  const url = `${base}?query.bibliographic=${encodeURIComponent(query)}&rows=${Title.RULES.searchRows}`
  const fetched = await Fetch.get(url, { ...options, maxBytes: 2 * 1024 * 1024 }).catch((error: unknown) => ({
    error: message(error),
  }))
  if ("error" in fetched) return { query, error: fetched.error, tried: [] }
  const tried: { doi: string; verdict: Match.Verdict; author: Match.Result; year: Match.Result }[] = []
  for (const item of Metadata.crossrefItems(new TextDecoder().decode(fetched.bytes))) {
    const doi = stringField(item.fields.DOI)
    if (doi === undefined) continue
    // Compared with the copy's text alone: the title read from the PDF is what was asked, so it proves nothing.
    const compared = compareCopy(doi, item.fields, { fields: {} }, extraction)
    const result = (field: Match.Field) => compared.fields.find((each) => each.field === field)?.result ?? "unchecked"
    const author = result("author")
    const year = result("year")
    tried.push({ doi, verdict: compared.verdict, author, year })
    // A year missing from the text proves nothing for a given DOI, but a search names reprints and book chapters of
    // the same title by the same author: the copy must carry the record's year too.
    if (compared.verdict !== "match" || author !== "match" || year !== "match") continue
    // The record is fetched on its own, so the source cites the same answer a given DOI's would.
    const found = await crossref(doi, options).catch(() => undefined)
    if (found === undefined) continue
    const cited = { name: "crossref", type: found.work.type, fields: found.work.fields, response: found.response }
    return { query, response: fetched.bytes, tried, taken: { doi, cited } }
  }
  return { query, response: fetched.bytes, tried }
}

/** What was read for a PDF's title and why, as a program artifact over the source, its copy and its text. */
function titled(
  store: Store.Store,
  options: Options,
  proposed: Proposed,
  over: readonly (ResearchRecord.Revision | undefined)[],
) {
  const { considered, search } = proposed
  const proposal = considered.proposal
  const output = {
    ...(proposal === undefined ? {} : { title: proposal.title, method: proposal.method }),
    candidates: considered.candidates,
    ...(search === undefined
      ? {}
      : {
          search: {
            query: search.query,
            ...(search.response === undefined ? {} : { response: store.admit(search.response).digest }),
            ...(search.error === undefined ? {} : { error: search.error }),
            tried: search.tried,
            ...(search.taken === undefined ? {} : { taken: search.taken.doi }),
          },
        }),
    rules: Title.RULES,
  }
  const artifact = Receipt.program(store, options, "artifact", {
    inputs: over
      .filter((revision) => revision !== undefined)
      .map(ResearchRecord.refOf)
      .toSorted(Ref.compare),
    output: {
      digest: store.admit(new TextEncoder().encode(Canonical.json(output))).digest,
      schema: Title.SCHEMA,
      mediaType: "application/json",
    },
    transformation: Title.TRANSFORMATION,
  })
  return { artifact, notes: titleNotes(proposed) }
}

function titleNotes({ considered, search }: Proposed) {
  const proposal = considered.proposal
  const read =
    proposal === undefined
      ? "the PDF came with no title, and none could be read from it: its metadata names none that its text carries, and no line stands out in size"
      : proposal.method === "layout"
        ? `the PDF came with no title, so "${proposal.title}" was taken from the largest type on its first page`
        : `the PDF came with no title, so "${proposal.title}" was read from its ${proposal.method === "xmp" ? "XMP metadata" : "document information"}, which its text also carries`
  if (search === undefined) return [read]
  if (search.error !== undefined)
    return [read, `Crossref could not be asked for the work by its title: ${search.error}`]
  if (search.taken !== undefined)
    return [
      read,
      `Crossref's record ${search.taken.doi} names a title, an author and a year the copy carries, so its citation is used`,
    ]
  return [
    read,
    "Crossref names no record whose title, author and year the copy carries, so the title read from the PDF stands",
  ]
}

function originate(fields: Metadata.Fields, origin: unknown) {
  return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value, origin }]))
}

/** A given DOI, and the DOI the copy's own tags name when it is another: both are the copy's to state. */
function identifiers(found: { readonly doi?: string; readonly tagged?: string; readonly url?: string }) {
  const tagged =
    found.tagged !== undefined &&
    (found.doi === undefined || Match.normalDoi(found.doi) !== Match.normalDoi(found.tagged))
      ? [found.tagged]
      : []
  return [
    ...[...(found.doi === undefined ? [] : [found.doi]), ...tagged].map((value) => ({ scheme: "doi", value })),
    ...(found.url === undefined ? [] : [{ scheme: "url", value: found.url }]),
  ]
}

function stringField(value: Metadata.Fields[string] | undefined) {
  return typeof value === "string" ? value : undefined
}

/** A response's media type from its header, or from its bytes when it is a PDF the server did not call one. */
function mediaTypeOfResponse(fetched: Fetch.Fetched) {
  return Resolve.isPdf(fetched.bytes) ? Extract.PDF_MIME : mediaTypeOfHeader(fetched.mediaType)
}

function mediaTypeOfHeader(header: string) {
  if (header === "application/pdf") return Extract.PDF_MIME
  if (header === "text/html" || header === "application/xhtml+xml") return Extract.HTML_MIME
  if (header === "text/markdown") return Extract.MARKDOWN_MIME
  return Extract.TEXT_MIME
}

function extractorOf(mediaType: string) {
  if (mediaType === Extract.HTML_MIME) return "research-html"
  if (mediaType === Extract.MARKDOWN_MIME) return "research-markdown"
  return "research-text"
}
