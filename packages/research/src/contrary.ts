export * as Contrary from "./contrary.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Receipt } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Attribution } from "./attribution.js"
import { Denial } from "./denial.js"
import { fragmentsOf } from "./integrity.js"

/**
 * A check on a draft answer, beside the integrity check and with its own version: a sentence may not say the library or
 * its sources do not support something, or hold nothing on it, when the claim it cites has a challenging quote attached.
 * The run then holds quotes on both sides, so the honest sentence says the evidence is mixed and names the source that
 * disagrees. No model is asked: `Denial` reads the sentence and the record says which quotes the claim has.
 *
 * It refuses such a sentence once per claim, so the writer rewrites it, and then lets the answer through: a rule about
 * wording must never be what leaves a run without an answer. Once the run is past its wrap-up point it refuses one
 * draft at most, and none when too little of the run's model calls or input tokens is left for a rewrite. A sentence let
 * through that way is `unresolved`: the answer marks it, and the check's artifact, among the answer's inputs, names it.
 *
 * A check that finds something is recorded as an artifact written by a `research.contrary` receipt that replay reruns.
 * Its result depends on the words `Denial` reads, so a change to either needs a new version here.
 */

export const TOOL = "research.contrary"
export const VERSION = "1"
export const SCHEMA = "research-contrary@1"
export const TRANSFORMATION = "research.contrary@1"
/** The words a refusal opens with, so that refusals can be told from other failed calls. */
export const REFUSED = "contrary-evidence"

export interface Input {
  readonly run: string
  readonly asOfSeq: number
  readonly sentences: readonly { readonly text: string; readonly claim: Ref.Exact | "none" }[]
  /** The run was past its wrap-up point: at most one draft is refused from there on. */
  readonly over: boolean
  /** Too little of the run's budget was left for the writer to compose again. */
  readonly last: boolean
}

export interface Finding {
  /** The sentence, numbered from 1, and its words. */
  readonly sentence: number
  readonly text: string
  /** The words that deny support, as written. */
  readonly words: string
  /** The claim it cites, or the one it cited when it was refused, if it came back without that claim. */
  readonly claim: Ref.Exact
  readonly supporting: number
  /** The claim's challenging quotes, each with its source as a sentence would cite it. */
  readonly challenging: readonly {
    readonly evidence: Ref.Exact
    readonly source: Ref.Exact
    readonly short: string
    readonly described: string
    readonly quote: string
  }[]
  readonly status: "refused" | "unresolved"
}

export interface Output {
  readonly schema: typeof SCHEMA
  readonly run: string
  readonly findings: readonly Finding[]
}

const fold = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()

/** The sentences of a draft that deny support their claim's challenging quotes show. Pure over the record at the fence. */
export function check(store: Store.Reader, graph: Graph.Graph, input: Input): Output {
  const at = input.asOfSeq
  const earlier = graph
    .inRun(input.run)
    .filter((entry) => entry.seq <= at)
    .flatMap((entry) =>
      entry.revision.kind === "artifact" && entry.revision.body.transformation === TRANSFORMATION
        ? [read(store, entry.revision as ResearchRecord.Revision<"artifact">)]
        : [],
    )
    .flatMap((output) => output.findings.filter((finding) => finding.status === "refused"))
  const open = !input.last && !(input.over && earlier.length > 0)
  const findings = input.sentences.flatMap((sentence, index): Finding[] => {
    const words = Denial.find(sentence.text)
    if (words === undefined) return []
    // A refused sentence sent back word for word without its claim, or on another one, is still the same sentence.
    const same = earlier.find((finding) => fold(finding.text) === fold(sentence.text))
    const cited = sentence.claim === "none" ? [] : contraryTo(graph, sentence.claim, at)
    const claim = cited.length > 0 ? (sentence.claim as Ref.Exact) : same?.claim
    if (claim === undefined) return []
    const refused = same !== undefined || earlier.some((finding) => finding.claim.objectId === claim.objectId)
    return [
      {
        sentence: index + 1,
        text: sentence.text,
        words,
        claim,
        supporting: Tier.counting(graph, claim, at).filter((link) => link.body.role === "supports").length,
        challenging: cited.length > 0 ? cited : same!.challenging,
        status: open && !refused ? "refused" : "unresolved",
      },
    ]
  })
  return { schema: SCHEMA, run: input.run, findings }
}

/** The quotes attached to a claim as challenging it, less any whose challenge the researcher upheld. */
function contraryTo(graph: Graph.Graph, claim: Ref.Exact, at: number): Finding["challenging"] {
  return Tier.counting(graph, claim, at)
    .filter((link) => link.body.role === "challenges")
    .flatMap((link) =>
      fragmentsOf(graph, link).map(({ fragment }) => {
        const representation = graph.get(fragment.body.representation, "representation")
        const source = ResearchRecord.refOf(
          graph.get(graph.get(representation.body.copy, "copy").body.source, "source"),
        )
        const cited = Attribution.cited(graph, source, at)
        return {
          evidence: ResearchRecord.refOf(link),
          source,
          // A source with no stored author is named by its title.
          short:
            cited.authors.length === 0 && cited.title !== undefined ? `“${cited.title}”` : Attribution.short(cited),
          described: Attribution.describe(cited),
          quote: fragment.body.selector.quote,
        }
      }),
    )
}

/** Records a check that found something, and returns its artifact; nothing is written for a draft with no finding. */
export function record(store: Store.Store, call: Receipt.Actor, input: Input) {
  const output = check(store, store.graph(), input)
  if (output.findings.length === 0) return undefined
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const inputs = [
    ...new Map(
      output.findings
        .flatMap((finding) => [finding.claim, ...finding.challenging.map((item) => item.evidence)])
        .map((ref) => [Ref.key(ref), ref]),
    ).values(),
  ].toSorted(Ref.compare)
  // The draft and the budget state are part of the id, so each checked draft has its own artifact and receipt.
  const draft = { run: input.run, sentences: input.sentences, over: input.over, last: input.last }
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ contrary: digest, inputs, draft }, store.algorithm)).slice(0, 16)}`
  const existing = store.graph().latest(objectId)
  if (existing?.revision.kind === "artifact")
    return { artifact: existing.revision as ResearchRecord.Revision<"artifact">, output }
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    { inputs, output: { digest, schema: SCHEMA, mediaType: "application/json" }, transformation: TRANSFORMATION },
    objectId,
  ) as ResearchRecord.Revision<"artifact">
  Receipt.commit(
    store,
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#contrary` }) },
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

/** What the writer is told: which sentence, which quote contradicts it, and what to write instead. */
export function refusal(output: Output, artifact: string) {
  const open = output.findings.filter((finding) => finding.status === "refused")
  if (open.length === 0) return undefined
  return [
    `${REFUSED}: ${open.length === 1 ? "a sentence says" : `${open.length} sentences say`} the library or its sources do not support something, or hold nothing on it, but the claim cited has quotes on both sides (check ${artifact}). Rewrite ${open.length === 1 ? "it" : "each"} and compose again:`,
    ...open.map((finding) => {
      const names = [...new Set(finding.challenging.map((item) => item.short))].join(" and ")
      const quotes = finding.challenging.map((item) => `${item.described}: "${clip(item.quote)}"`).join("; ")
      return `- Sentence ${finding.sentence} ("${finding.words} …"): claim ${finding.claim.objectId} has ${finding.supporting} supporting and ${finding.challenging.length} challenging ${finding.challenging.length === 1 ? "quote" : "quotes"}. Challenging: ${quotes}. To fix: keep the claim, say that the evidence is mixed, and say what ${names} found as well as what the supporting quotes found.`
    }),
  ].join("\n")
}

const clip = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= 300 ? flat : `${flat.slice(0, 300)} …`
}

/** What a sentence let through is marked with in the answer: the sources of the quotes against it, once each. */
export function unresolved(output: Output) {
  return output.findings
    .filter((finding) => finding.status === "unresolved")
    .map((finding) => ({
      sentence: finding.sentence,
      sources: [...new Set(finding.challenging.map((item) => item.short))],
    }))
}

/** The check an answer was written under, if it found something: the artifact among the answer's inputs. */
export function ofAnswer(store: Store.Reader, graph: Graph.Graph, answer: ResearchRecord.Revision<"artifact">) {
  const found = answer.body.inputs
    .map((ref) => graph.get(ref))
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION,
    )
  return found === undefined ? undefined : read(store, found)
}

function read(store: Store.Reader, artifact: ResearchRecord.Revision<"artifact">) {
  return JSON.parse(new TextDecoder().decode(store.readBlob(artifact.body.output.digest as Canonical.Digest))) as Output
}

/** Replays a `research.contrary` receipt: the check run again over the record at the fence its input names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    if (tool !== TOOL || version !== VERSION) return undefined
    const parsed = JSON.parse(new TextDecoder().decode(input)) as Input
    return new TextEncoder().encode(Canonical.json(check(store, store.graph(), parsed)))
  }
}
