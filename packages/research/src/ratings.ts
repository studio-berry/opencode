export * as Ratings from "./ratings.js"

import { Canonical, type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import { Rating, Receipt } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"

/**
 * The authority ratings an answer was composed under (#59): each cited source's card rated by the rubric, recorded as
 * one program artifact over the sources and the stored answers their cards read, written by a `research.rating`
 * receipt that pins the rubric as a skill and that replay reruns. The answer names the artifact among its inputs.
 */

export const TOOL = "research.rating"
export const VERSION = "1"
export const TRANSFORMATION = "research.rating@1"
export const SCHEMA = "research-rating@1"

export interface Input {
  /** The record position the cards were read at. */
  readonly asOfSeq: number
  readonly sources: readonly string[]
  readonly rubric: { readonly id: string; readonly version: number; readonly digest: string }
}

export interface Output {
  readonly rubric: Input["rubric"]
  readonly asOfSeq: number
  readonly ratings: readonly Rating.Rated[]
}

/** The sources' ratings at `asOfSeq`, under the rubric the input names, which this build must ship. */
export function rate(store: Store.Reader, graph: Graph.Graph, input: Input): Output {
  const rubric = Rating.byDigest(input.rubric.digest)
  if (rubric === undefined)
    throw new Error(`this build ships no authority rubric with the digest ${input.rubric.digest}`)
  return {
    rubric: input.rubric,
    asOfSeq: input.asOfSeq,
    ratings: input.sources.map((source) => Rating.read(store, graph, source, input.asOfSeq, rubric)),
  }
}

/** The input that rates `sources` at the record's head under the current rubric. */
export function inputOf(graph: Graph.Graph, sources: readonly string[]): Input {
  const rubric = Rating.CURRENT
  return {
    asOfSeq: graph.lastSeq,
    sources: [...new Set(sources)].toSorted(),
    rubric: { id: rubric.id, version: rubric.version, digest: Rating.digest(rubric) },
  }
}

/**
 * Records the ratings. The artifact's id is derived from the ratings and their inputs, not the record position, so
 * composing again over cards that have not changed writes nothing new and returns the ratings first recorded.
 */
export function record(store: Store.Store, call: Receipt.Actor, input: Input) {
  const output = rate(store, store.graph(), input)
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const graph = store.graph()
  const inputs = [
    ...new Map(
      [
        ...input.sources.map((source) => ResearchRecord.refOf(graph.latest(source)!.revision)),
        ...output.ratings.flatMap((item) => item.basis),
      ].map((ref) => [Ref.key(ref), ref]),
    ).values(),
  ].toSorted(Ref.compare)
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ ratings: output.ratings, rubric: output.rubric, inputs }, store.algorithm)).slice(0, 16)}`
  const existing = graph.latest(objectId)
  if (existing?.revision.kind === "artifact") {
    const artifact = existing.revision as ResearchRecord.Revision<"artifact">
    return { artifact, output: stored(store, artifact) }
  }
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    { inputs, output: { digest, schema: SCHEMA, mediaType: "application/json" }, transformation: TRANSFORMATION },
    objectId,
  ) as ResearchRecord.Revision<"artifact">
  // Its own key and its own pin: the receipt shows the rubric version the ratings were made under.
  Receipt.commit(
    store,
    {
      ...call,
      ...(call.key === undefined ? {} : { key: `${call.key}#rating` }),
      skills: [...(call.skills ?? []), Rating.source(Rating.byDigest(input.rubric.digest)!)],
    },
    started,
    {
      tool: TOOL,
      version: VERSION,
      replay: "rerun",
      input,
      output,
      schema: { input: `${TOOL}-input@1`, output: SCHEMA },
    },
    [artifact],
  )
  return { artifact, output }
}

/** The ratings an answer artifact was composed under: the rating artifact among its inputs, if any. */
export function ofAnswer(store: Store.Reader, graph: Graph.Graph, answer: ResearchRecord.Revision<"artifact">) {
  const found = answer.body.inputs
    .map((ref) => graph.get(ref))
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION,
    )
  if (found === undefined) return undefined
  return stored(store, found)
}

function stored(store: Store.Reader, artifact: ResearchRecord.Revision<"artifact">) {
  return JSON.parse(new TextDecoder().decode(store.readBlob(artifact.body.output.digest as Canonical.Digest))) as Output
}

/** Replays a `research.rating` receipt: the cards read again at its fence and rated by the rubric it names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    if (tool !== TOOL || version !== VERSION) return undefined
    const parsed = JSON.parse(new TextDecoder().decode(input)) as Input
    // Only a rubric this build ships can be rerun; another is unverifiable here, not a mismatch.
    if (Rating.byDigest(parsed.rubric.digest) === undefined) return undefined
    return new TextEncoder().encode(Canonical.json(rate(store, store.graph(), parsed)))
  }
}
