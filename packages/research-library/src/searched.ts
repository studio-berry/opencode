export * as Searched from "./searched.js"

import { Canonical, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Option, Schema } from "effect"
import { Receipt } from "./receipt.js"
import { Search } from "./search.js"

/**
 * How a search is kept in the record, so that a recheck needs no network and the method can name every
 * database a run searched.
 *
 * Each provider's raw answer is stored as a blob, written as a program `artifact` with no inputs (as a skill's files
 * are) whose transformation names the provider, and the `library.find` receipt names those artifacts in `written`. The
 * contract then requires every answer's bytes (an artifact's output is a required blob), so `verify` fails a record
 * that lost one. The receipt's output (`library.find-output@3`) lists, per provider, the works read from its answer and
 * the answer's origin in the contract's own spelling, `{ by: "service", service, response }`, the shape a source's
 * fields already use. Nothing here adds to `research-record@1`: an artifact, its transformation id and a blob schema are
 * all open names the contract leaves to the layer that owns them, so no contract revision is needed and every earlier
 * record keeps its ids.
 */

export const TOOL = "library.find"
/** The output schema version that stores each provider's answer. Version 2 named one source; version 1 was bare works. */
export const OUTPUT_VERSION = 3
export const OUTPUT = `${TOOL}-output@${OUTPUT_VERSION}`
/** A stored answer's blob schema: the provider's own wire format, opaque to the record, as a model call's body is. */
export const RESPONSE = "search-response-body@1"

/** The transformation of the artifact that holds `provider`'s answer to a search. */
export const transformation = (provider: Search.Provider) => `search.${provider}@1`

/** The provider whose answer an artifact holds, or undefined for any other artifact. */
export function providerOf(revision: ResearchRecord.Revision<"artifact">) {
  const named = /^search\.([a-z]+)@1$/.exec(revision.body.transformation)?.[1]
  return Search.isProvider(named) ? named : undefined
}

export interface Origin {
  readonly by: "service"
  readonly service: Search.Provider
  readonly response: Canonical.Digest
}

/** One provider's part of a search, as the receipt's output records it. */
export interface Entry {
  readonly provider: Search.Provider
  readonly works: readonly Search.Work[]
  readonly origin: Origin
  /** The artifact that holds the answer. */
  readonly artifact: Ref.Exact
  /** The request that drew the answer, credentials and the polite-pool address left out. */
  readonly request: string
  /** When the answer was fetched, when it came from the process's cache rather than a new request. */
  readonly cachedAt?: string
}

export interface Output {
  /** What the call asked for: `auto`, or the providers it named. */
  readonly asked: Search.Mode | readonly Search.Provider[]
  readonly searches: readonly Entry[]
  readonly missed: readonly Search.Miss[]
}

/**
 * The artifacts that store each result's answer, and the output entries that cite them. An answer whose bytes the
 * record already holds under the same provider (a cached search asked again) cites the artifact already written, so a
 * repeated search adds no revision.
 */
export function store(store: Store.Store, actor: Receipt.Actor, results: readonly Search.Result[]) {
  const made = results.map((result) => {
    const digest = store.admit(result.response.bytes).digest
    const held = heldArtifact(store, digest, transformation(result.source))
    const artifact =
      held ??
      Receipt.program(store, actor, "artifact", {
        inputs: [],
        output: { digest, schema: RESPONSE, mediaType: result.response.mediaType },
        transformation: transformation(result.source),
      })
    const entry: Entry = {
      provider: result.source,
      works: result.works,
      origin: { by: "service", service: result.source, response: digest },
      artifact: ResearchRecord.refOf(artifact),
      request: result.response.url,
      ...(result.cachedAt === undefined ? {} : { cachedAt: result.cachedAt }),
    }
    return { entry, revision: held === undefined ? artifact : undefined }
  })
  return {
    entries: made.map((item) => item.entry),
    revisions: made.flatMap((item) => (item.revision === undefined ? [] : [item.revision])),
  }
}

function heldArtifact(reader: Store.Reader, digest: string, wanted: string) {
  return reader
    .graph()
    .ofKind("artifact")
    .map((entry) => entry.revision)
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" &&
        revision.body.transformation === wanted &&
        revision.body.output.digest === digest,
    )
}

const Work = Schema.Struct({
  title: Schema.String,
  doi: Schema.optional(Schema.String),
  year: Schema.optional(Schema.Number),
  trial: Schema.optional(Schema.String),
  pmid: Schema.optional(Schema.String),
})

const Stored = Schema.Struct({
  searches: Schema.Array(
    Schema.Struct({
      provider: Schema.String,
      works: Schema.Array(Work),
      origin: Schema.Struct({ by: Schema.Literal("service"), service: Schema.String, response: Schema.String }),
    }),
  ),
})

const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(Stored))

/** Version 2's output: the source that answered and its works. */
const Older = Schema.Struct({ source: Schema.optional(Schema.String), works: Schema.Array(Work) })
const decodeOlder = Schema.decodeUnknownOption(Schema.fromJsonString(Older))

/** One provider a receipt's search asked and answered, with how many works it gave. */
export interface Asked {
  readonly provider: Search.Provider
  readonly works: number
}

/**
 * The providers a `library.find` receipt's stored output shows answering, in order. Version 1 outputs predate any other
 * source and are OpenAlex's; version 2 names its one source. An output that cannot be read shows none.
 */
export function providers(schema: string, output: Uint8Array): readonly Asked[] {
  const text = new TextDecoder().decode(output)
  if (schema === OUTPUT)
    return Option.match(decodeStored(text), {
      onNone: () => [],
      onSome: (value) =>
        value.searches.flatMap((item) =>
          Search.isProvider(item.provider) ? [{ provider: item.provider, works: item.works.length }] : [],
        ),
    })
  return Option.match(decodeOlder(text), {
    onNone: () => [],
    onSome: (value) => {
      const provider = value.source ?? "openalex"
      return Search.isProvider(provider) ? [{ provider, works: value.works.length }] : []
    },
  })
}

/**
 * Rechecks a `library.find` receipt from what it stored, for replay: each provider's stored answer is read again with
 * that provider's reader, and the works must be the ones the receipt recorded. No network is asked. Undefined for any
 * other step, and for outputs written before answers were stored (version 2 and earlier), whose files replay checks
 * for intactness alone.
 */
export function recheck(
  step: { readonly tool: string; readonly output: "none" | { readonly schema: string } },
  output: Uint8Array,
  read: (digest: string) => Uint8Array,
): { readonly ok: boolean; readonly detail: string } | undefined {
  if (step.tool !== TOOL || step.output === "none" || step.output.schema !== OUTPUT) return undefined
  const stored = decodeStored(new TextDecoder().decode(output))
  if (Option.isNone(stored)) return { ok: false, detail: "the stored output is not a search output" }
  const problems = stored.value.searches.flatMap((item) => {
    const provider = item.provider
    if (!Search.isProvider(provider) || item.origin.service !== provider)
      return [`${provider}: not a provider this build reads`]
    const again = Option.liftThrowable(() => Search.read(provider, read(item.origin.response)))()
    if (Option.isNone(again)) return [`${Search.NAME[provider]}: its stored answer cannot be read`]
    return Canonical.json(again.value) === Canonical.json(item.works)
      ? []
      : [`${Search.NAME[provider]}: its stored answer lists other works than the receipt recorded`]
  })
  const names = stored.value.searches.map((item) =>
    Search.isProvider(item.provider) ? Search.NAME[item.provider] : item.provider,
  )
  return problems.length === 0
    ? { ok: true, detail: `the works were read again from the stored answers of ${names.join(", ")}, with no network` }
    : { ok: false, detail: problems.join("; ") }
}
