export * as Tier from "./tier.js"

import { ContractError } from "./canonical.js"
import type { Graph } from "./graph.js"
import { ResearchRecord } from "./record.js"
import { Ref } from "./ref.js"

export type Tier = "unsupported" | "quoted" | "computed" | "adopted"
export type Flag =
  | "abstract-only"
  | "secondary"
  | "ocr"
  | "agent-metadata"
  | "doi-unverified"
  | "contested"
  | "stale"
  | "rejected"

/**
 * The identifier scheme a source keeps a DOI under when the DOI could not be confirmed against the copy it came with:
 * it may name another work. A claim reading a copy of such a source carries the flag of the same name (revision 6).
 */
export const DOI_UNVERIFIED = "doi-unverified"

/** Facts the record cannot state about itself; the store and replay establish them. */
export interface Facts {
  /** The fragment's quote equals its stored bytes. */
  readonly verified: (fragment: Ref.Exact) => boolean
  /** The fragment was in the evidence's session's shown set before the evidence was written. */
  readonly shown: (evidence: Ref.Exact, fragment: Ref.Exact) => boolean
  /** The script run replayed from its stored inputs to the same output digests. */
  readonly replayed: (run: Ref.Exact) => boolean
}

export interface Derived {
  readonly tier: Tier
  readonly flags: readonly Flag[]
}

type Decision = ResearchRecord.Revision<"decision">

/**
 * A claim revision's tier at a commit fence. Computed each time and never stored, so it cannot drift from the record.
 *
 * Only attested decisions count: an agent can run shell commands, so an unattested decision is never the researcher's,
 * and it cannot displace an attested one either. Rulings bind exact revisions: an adoption or rejection of an older
 * claim revision, or a ruling on an older evidence revision, says nothing about the corrected one.
 */
export function derive(input: {
  readonly graph: Graph.Graph
  readonly claim: Ref.Exact
  readonly asOfSeq: number
  readonly facts: Facts
}): Derived {
  const graph = input.graph
  // Any other kind would read as an unsupported claim with no flags, which says something the record does not.
  graph.get(input.claim, "claim")
  if (graph.entry(input.claim).seq > input.asOfSeq)
    throw new ContractError("invalid-history", "the claim is later than the fence")
  const rulings = attested(graph, input.asOfSeq)
  const evidence = evidenceOn(graph, input.claim, input.asOfSeq)
  const ruled = (challenge: Ref.Exact) =>
    rulings.some(
      (revision) => revision.body.type === "challenge-ruling" && Ref.equals(revision.body.challenge, challenge),
    )
  const upheld = (target: Ref.Exact) => upheldIn(graph, rulings, target)
  const open = (target: Ref.Exact) =>
    [
      ...referring(graph, target.objectId, input.asOfSeq).filter((revision) => revision.kind === "judgment"),
      ...rulings,
    ].some((revision) => challenges(revision, target) && !ruled(ResearchRecord.refOf(revision)))
  const counting = evidence.filter((item) => !upheld(ResearchRecord.refOf(item)))
  const adoption = rulings
    .map((revision) => revision.body)
    .find(
      (body): body is Extract<ResearchRecord.Body<"decision">, { type: "adoption" }> =>
        body.type === "adoption" && Ref.equals(body.claim, input.claim),
    )
  const supports = counting.filter((item) => item.body.role === "supports")
  // A computation's inputs are numbers its author typed, so it counts only when it names the fragments they were read
  // from and each of those passes the same checks a quote's fragments do.
  const readFrom = (item: ResearchRecord.Revision<"evidence">) =>
    item.body.basis.kind === "computation"
      ? graph.get(item.body.basis.output, "artifact").body.inputs.flatMap((ref) => {
          const revision = graph.get(ref)
          return revision.kind === "fragment" ? [revision] : []
        })
      : []
  const computed = supports.some((item) => {
    if (item.body.basis.kind !== "computation" || !input.facts.replayed(item.body.basis.run)) return false
    const fragments = readFrom(item)
    return (
      fragments.length > 0 &&
      fragments.every((fragment) => {
        const ref = ResearchRecord.refOf(fragment)
        return (
          input.facts.verified(ref) &&
          (item.author.voice === "researcher" || input.facts.shown(ResearchRecord.refOf(item), ref))
        )
      })
    )
  })
  const quoted = supports.some(
    (item) =>
      item.body.basis.kind === "quote" &&
      item.body.basis.cited.every(
        (cited) =>
          input.facts.verified(cited.fragment) &&
          (item.author.voice === "researcher" || input.facts.shown(ResearchRecord.refOf(item), cited.fragment)),
      ),
  )
  const tier: Tier =
    adoption?.ruling === "adopt" ? "adopted" : computed ? "computed" : quoted ? "quoted" : "unsupported"

  const cited = counting.flatMap((item) => (item.body.basis.kind === "quote" ? item.body.basis.cited : []))
  const fragments = [...cited.map((item) => graph.get(item.fragment, "fragment")), ...counting.flatMap(readFrom)]
  const representations = fragments.map((fragment) => graph.get(fragment.body.representation, "representation"))
  const copies = representations.map((representation) => graph.get(representation.body.copy, "copy"))
  const read = adoption?.ruling === "adopt" ? adoption.evidence : []
  const flags: Flag[] = [
    ...(copies.some((copy) => copy.body.content === "abstract") ? ["abstract-only" as const] : []),
    ...(cited.some((item) => item.secondary !== "no") ? ["secondary" as const] : []),
    ...(representations.some((representation) => representation.body.ocr) ? ["ocr" as const] : []),
    ...(copies.some((copy) =>
      Object.values(citation(graph, copy.body.source, input.asOfSeq)).some((field) => field.from === "agent"),
    )
      ? ["agent-metadata" as const]
      : []),
    ...(copies.some((copy) => doiUnverified(graph, copy.body.source, input.asOfSeq))
      ? ["doi-unverified" as const]
      : []),
    ...(evidence.some((item) => open(ResearchRecord.refOf(item))) || read.some(upheld) ? ["contested" as const] : []),
    ...(fragments.some((fragment) => stale(graph, fragment, input.asOfSeq)) ? ["stale" as const] : []),
    ...(adoption?.ruling === "reject" ? ["rejected" as const] : []),
  ]
  return { tier, flags: flags.toSorted() }
}

/**
 * The source's head revision at the fence keeps a DOI it could not confirm. The head, not the revision the copy names:
 * a later revision that confirms the DOI clears the flag for every copy of the source, like a citation amendment.
 */
export function doiUnverified(graph: Graph.Graph, source: Ref.Exact, asOfSeq: number) {
  return headSource(graph, source, asOfSeq).body.identifiers.some((each) => each.scheme === DOI_UNVERIFIED)
}

/** A source object's head revision at the fence; the named revision when the head is somehow not a source. */
export function headSource(graph: Graph.Graph, source: Ref.Exact, asOfSeq: number): ResearchRecord.Revision<"source"> {
  const head = graph.latest(source.objectId, asOfSeq)?.revision
  return head?.kind === "source" ? head : graph.get(source, "source")
}

/** The head evidence on exactly this claim revision at the fence, in commit order. */
function evidenceOn(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return referring(graph, claim.objectId, asOfSeq).filter(
    (revision): revision is ResearchRecord.Revision<"evidence"> =>
      revision.kind === "evidence" && Ref.equals(revision.body.claim, claim),
  )
}

/** Upheld rulings are found from the rulings themselves, so revising the challenge afterwards cannot erase one. */
function upheldIn(graph: Graph.Graph, rulings: readonly Decision[], target: Ref.Exact) {
  return rulings.some(
    (revision) =>
      revision.body.type === "challenge-ruling" &&
      revision.body.ruling === "upheld" &&
      challenges(graph.get(revision.body.challenge), target),
  )
}

/**
 * The evidence on a claim revision that counts toward its tier at the fence: every head evidence on exactly that
 * revision, less any whose challenge a standing ruling upheld. The integrity check reads the same set.
 */
export function counting(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  const rulings = attested(graph, asOfSeq)
  return evidenceOn(graph, claim, asOfSeq).filter((item) => !upheldIn(graph, rulings, ResearchRecord.refOf(item)))
}

export interface Field {
  readonly value: unknown
  readonly from: "program" | "researcher" | "agent"
}

/**
 * A source's effective citation fields at a fence: the program's, overridden by attested researcher decisions, with
 * agent judgments filling only the fields neither has. Each field says whose it is, so an agent's never reads as
 * measured. Among amendments in one voice, the latest commit wins, and within one commit the greater revision id: the
 * result depends on the revisions and their sequences alone, not on the order the graph was given them in.
 */
export function citation(graph: Graph.Graph, source: Ref.Exact, asOfSeq: number): Readonly<Record<string, Field>> {
  const heads = inCommitOrder(graph, referring(graph, source.objectId, asOfSeq))
  const program = headSource(graph, source, asOfSeq).body.fields
  const amendments = (revisions: readonly ResearchRecord.Revision[], from: "researcher" | "agent") =>
    revisions.flatMap((revision) =>
      (revision.kind === "judgment" || revision.kind === "decision") &&
      revision.body.type === "metadata" &&
      revision.body.source.objectId === source.objectId
        ? [[revision.body.field, { value: revision.body.value, from }] as const]
        : [],
    )
  return {
    ...Object.fromEntries(
      amendments(
        heads.filter((revision) => revision.kind === "judgment"),
        "agent",
      ),
    ),
    ...Object.fromEntries(
      Object.entries(program).map(([name, field]) => [name, { value: field.value, from: "program" as const }]),
    ),
    ...Object.fromEntries(amendments(inCommitOrder(graph, attested(graph, asOfSeq)), "researcher")),
  }
}

/**
 * Revisions by commit sequence, then by revision id within a commit, so that a later entry wins a tie the same way
 * for every reader. A store keeps its insertion order, but a graph rebuilt from revisions and sequences alone (an
 * export, a snapshot's members) need not.
 */
function inCommitOrder<R extends ResearchRecord.Revision>(graph: Graph.Graph, revisions: readonly R[]): readonly R[] {
  return revisions
    .map((revision) => ({ revision, seq: graph.entry(ResearchRecord.refOf(revision)).seq }))
    .toSorted((a, b) => a.seq - b.seq || compareIds(a.revision.revisionId, b.revision.revisionId))
    .map((item) => item.revision)
}

/** Code unit order, the same in every locale. */
function compareIds(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** The latest attested revision of each decision object at the fence, in commit order: the researcher's standing rulings. */
export function attested(graph: Graph.Graph, asOfSeq: number): readonly Decision[] {
  const latest = new Map<string, Graph.Entry>()
  graph
    .ofKind("decision")
    .filter(
      (entry) =>
        entry.seq <= asOfSeq &&
        entry.revision.kind === "decision" &&
        entry.revision.body.attestation.level !== "unattested",
    )
    .forEach((entry) => latest.set(entry.revision.objectId, entry))
  return [...latest.values()]
    .toSorted((a, b) => a.seq - b.seq)
    .map((entry) => entry.revision)
    .filter((revision): revision is Decision => revision.kind === "decision")
}

/** True when a revision is a challenge to exactly this evidence revision. */
function challenges(revision: ResearchRecord.Revision, evidence: Ref.Exact) {
  return (
    (revision.kind === "judgment" || revision.kind === "decision") &&
    revision.body.type === "challenge" &&
    Ref.equals(revision.body.evidence, evidence)
  )
}

/**
 * A re-find against newer text found no match, and the fragment object has not since been placed on that text. An
 * ambiguous re-find is not stale: the researcher places it.
 */
function stale(graph: Graph.Graph, fragment: ResearchRecord.Revision<"fragment">, asOfSeq: number) {
  const placed = graph.latest(fragment.objectId, asOfSeq)?.revision
  // A refused re-find names the fragment, so it is among the revisions that refer to it.
  return graph
    .referrers(fragment.objectId)
    .some(
      (entry) =>
        entry.seq <= asOfSeq &&
        entry.revision.kind === "receipt" &&
        entry.revision.body.outcome.status === "refused" &&
        entry.revision.body.outcome.refusal.code === "refind-unresolved" &&
        Ref.equals(entry.revision.body.outcome.refusal.fragment, ResearchRecord.refOf(fragment)) &&
        !(
          placed?.kind === "fragment" &&
          Ref.equals(placed.body.representation, entry.revision.body.outcome.refusal.against)
        ),
    )
}

/**
 * The heads at the fence of the objects with some revision that refers to `objectId`, in commit order: the same
 * revisions as the heads at the fence that refer to it, read from the graph's index instead of the whole record. A head
 * that no longer refers to it is not in the index's list, and an older revision that did is not a head.
 */
export function referring(graph: Graph.Graph, objectId: string, asOfSeq: number) {
  return graph
    .referrers(objectId)
    .filter((entry) => entry.seq <= asOfSeq && graph.isHead(entry, asOfSeq))
    .map((entry) => entry.revision)
}
