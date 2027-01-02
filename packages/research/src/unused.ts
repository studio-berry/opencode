export * as Unused from "./unused.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Receipt, Standing } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Critic } from "./critic.js"
import { facts } from "./facts.js"
import { Integrity } from "./integrity.js"

/**
 * What a run found and then dropped. The record holds every quote and claim, but nothing used to say which of them went
 * no further, so a finding could be lost without anyone deciding to leave it out.
 *
 * A quote no claim cites is listed to the agent that cut it. A claim the draft answer does not use is given back to the
 * writer once a run, to use or to leave out with a reason. After that the answer is written whatever it leaves out, and
 * says how many claims that was: a rule about completeness must never be what leaves a run without an answer.
 *
 * The check is recorded as an artifact written by a `research.unused` receipt that replay reruns. No model is asked.
 */

export const TOOL = "research.unused"
export const VERSION = "1"
export const SCHEMA = "research-unused@1"
export const TRANSFORMATION = "research.unused@1"
/** The words a refusal opens with, so that refusals can be told from other failed calls. */
export const REFUSED = "unused-claims"

export interface LeftOut {
  readonly claim: string
  readonly reason: string
}

export interface Input {
  readonly run: string
  readonly asOfSeq: number
  readonly sentences: readonly { readonly text: string; readonly claim: Ref.Exact | "none" }[]
  readonly leftOut: readonly LeftOut[]
  /** Too little of the budget is left for the writer to compose again: nothing is refused. */
  readonly last: boolean
  /** The critic's pin in the build that ran the check: a claim it wrote is an objection, not a finding to report. */
  readonly critic: string
}

export interface Finding {
  readonly claim: Ref.Exact
  readonly text: string
  readonly subquestion: string
  readonly status: "refused" | "left out" | "unresolved"
  readonly reason: string
}

export interface Output {
  readonly schema: typeof SCHEMA
  readonly run: string
  readonly findings: readonly Finding[]
}

/** The claims of a run that a draft uses nowhere, though it could. Pure over the record at the fence. */
export function check(store: Store.Reader, graph: Graph.Graph, input: Input): Output {
  const at = input.asOfSeq
  const known = facts(store, graph)
  const inRun = graph.inRun(input.run).filter((entry) => entry.seq <= at)
  const asked = inRun.some(
    (entry) =>
      entry.revision.kind === "artifact" &&
      entry.revision.body.transformation === TRANSFORMATION &&
      read(store, entry.revision as ResearchRecord.Revision<"artifact">).findings.some(
        (finding) => finding.status === "refused",
      ),
  )
  const used = new Set(input.sentences.flatMap((item) => (item.claim === "none" ? [] : [item.claim.objectId])))
  const reasons = new Map(input.leftOut.map((item) => [item.claim, item.reason.trim()]))
  const claims = new Map(
    inRun.flatMap((entry) =>
      entry.revision.kind === "claim"
        ? [[entry.revision.objectId, entry.revision as ResearchRecord.Revision<"claim">] as const]
        : [],
    ),
  )
  const findings = [...claims.values()].flatMap((claim): Finding[] => {
    const ref = ResearchRecord.refOf(claim)
    if (used.has(claim.objectId) || Critic.wrote(graph, claim, input.critic)) return []
    // The answer may not cite a claim nothing supports, or one that rests on a retracted source.
    const supporting = Integrity.sourcesOf(graph, ref, at)
    if (Tier.derive({ graph, claim: ref, asOfSeq: at, facts: known }).tier === "unsupported") return []
    if (supporting.some((item) => Standing.BLOCKING.includes(Standing.read(store, graph, item.objectId, at).status)))
      return []
    const reason = reasons.get(claim.objectId) ?? ""
    return [
      {
        claim: ref,
        text: claim.body.text,
        subquestion: claim.body.addresses === "none" ? "" : claim.body.addresses.subquestion,
        status: reason !== "" ? "left out" : asked || input.last ? "unresolved" : "refused",
        reason,
      },
    ]
  })
  return { schema: SCHEMA, run: input.run, findings }
}

/** Records a check that found something, and returns its artifact; nothing is written when the draft uses every claim. */
export function record(store: Store.Store, call: Receipt.Actor, input: Input) {
  const output = check(store, store.graph(), input)
  if (output.findings.length === 0) return undefined
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const inputs = output.findings.map((finding) => finding.claim).toSorted(Ref.compare)
  // The draft is part of the id, so each checked draft has its own artifact and receipt.
  const draft = { run: input.run, sentences: input.sentences, leftOut: input.leftOut, last: input.last }
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ unused: digest, inputs, draft }, store.algorithm)).slice(0, 16)}`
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
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#unused` }) },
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

/** A refusal names every claim, but prints the words of no more than this many: the rest are in research_claims. */
const SHOWN = 20

/** What the writer is told: the claims its draft does not use, and the two ways to settle each. */
export function refusal(output: Output) {
  const open = output.findings.filter((finding) => finding.status === "refused")
  if (open.length === 0) return undefined
  return [
    `${REFUSED}: this run wrote ${open.length === 1 ? "a claim" : `${open.length} claims`} with quotes that the draft does not use. Settle each and compose again: rest a sentence on it, or name it in leave_out with the reason, such as that another claim says the same. You are asked this once.`,
    ...open
      .slice(0, SHOWN)
      .map(
        (finding) =>
          `- ${finding.claim.objectId}${finding.subquestion === "" ? "" : ` (${finding.subquestion})`}: ${clip(finding.text)}`,
      ),
    ...(open.length > SHOWN
      ? [
          `- and ${open
            .slice(SHOWN)
            .map((finding) => finding.claim.objectId)
            .join(", ")}`,
        ]
      : []),
  ].join("\n")
}

export const clip = (text: string, length = 240) => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length <= length ? flat : `${flat.slice(0, length)} …`
}

/** The claims an answer left out, with the writer's reason or none. */
export function leftOut(output: Output) {
  return output.findings
    .filter((finding) => finding.status !== "refused")
    .map((finding) => ({ text: finding.text, ...(finding.reason === "" ? {} : { reason: finding.reason }) }))
}

/** The check an answer was written under, if it left a claim out: the artifact among the answer's inputs. */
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

/** Replays a `research.unused` receipt: the check run again over the record at the fence its input names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    if (tool !== TOOL || version !== VERSION) return undefined
    const parsed = JSON.parse(new TextDecoder().decode(input)) as Input
    return new TextEncoder().encode(Canonical.json(check(store, store.graph(), parsed)))
  }
}

/**
 * The quotes a run cut that no claim cites and no computation reads, oldest first; of one session, when given. A quote
 * whose bytes lie inside a cited one is not listed: its words are in use.
 */
export function quotes(graph: Graph.Graph, run: string, session?: string) {
  const cut = graph
    .inRun(run)
    .flatMap(({ revision }) => (revision.kind === "fragment" ? [revision as ResearchRecord.Revision<"fragment">] : []))
  const cited = new Set(
    cut.flatMap((item) =>
      graph
        .referrers(item.objectId)
        .some(({ revision }) => revision.kind === "evidence" || revision.kind === "artifact")
        ? [item.objectId]
        : [],
    ),
  )
  const spans = cut.filter((item) => cited.has(item.objectId)).map((item) => item.body)
  const seen = new Set<string>()
  return cut.filter((item) => {
    if (cited.has(item.objectId)) return false
    if (session !== undefined && (item.context === "none" || item.context.session !== session)) return false
    const { selector, representationDigest } = item.body
    const key = `${representationDigest}:${selector.start}-${selector.end}`
    if (seen.has(key)) return false
    seen.add(key)
    return !spans.some(
      (span) =>
        span.representationDigest === representationDigest &&
        span.selector.start <= selector.start &&
        span.selector.end >= selector.end,
    )
  })
}
