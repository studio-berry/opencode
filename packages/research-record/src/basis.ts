export * as Basis from "./basis.js"

import { ContractError } from "./canonical.js"
import type { Graph } from "./graph.js"
import { ResearchRecord } from "./record.js"
import { Ref } from "./ref.js"
import { Tier } from "./tier.js"

export interface Membership {
  readonly basis: readonly Ref.Exact[]
  readonly members: readonly Ref.Exact[]
}

/** The snapshot basis rules this revision of the contract computes. */
export const RULES = ResearchRecord.BASIS_RULES
export type Rule = (typeof RULES)[number]

/**
 * What a frozen output rests on, so that a reader holding only the members can recompute every tier and flag the
 * output shows.
 *
 * Both rules start from the same core, at the `asOfSeq` fence: the selected claims; the head evidence for them; the
 * researcher's standing rulings on either (adoptions by claim object, challenges, and the rulings on those
 * challenges); the agents' head support and challenge judgments; and lens choices and settings naming any of these.
 *
 * `claim-basis@1` adds the citation amendments for every source the core reaches and the receipts that wrote any of
 * these, and its members are the basis plus everything it reaches by following refs and parents forward. Two things
 * are never followed: a receipt's `written` and any ref out of a snapshot. So its members are not always a record:
 * they can fail to load, and a tier read from them can differ from the one the full record gives.
 *
 * `claim-basis@2` closes that. Its members are the smallest set that holds the core and is closed under five rules:
 * every ref and parent of a member is a member, a receipt's `written` and a snapshot's refs included; every revision
 * of a member's object up to the fence is a member; so are the citation amendments standing on a member source, the
 * re-finds refused as unresolved against a member fragment, and the receipts that wrote a basis revision. The basis
 * is the core plus those amendments, refusals and receipts. Given the same facts, the
 * members load as a graph that gives each selected claim the tier and flags the full record does, and the rule run
 * on that graph returns the same basis and members.
 */
export function claim(
  graph: Graph.Graph,
  input: { readonly selected: readonly Ref.Exact[]; readonly asOfSeq: number; readonly rule?: Rule },
): Membership {
  if (input.selected.length === 0) throw new ContractError("invalid-record", "a snapshot selects at least one claim")
  const rulings = Tier.attested(graph, input.asOfSeq)
  // The heads at the fence that refer to any of these objects, read from the graph's index: every opinion below is
  // about an object it refers to, so no other head could match.
  const referring = (objectIds: Iterable<string>) => [
    ...new Map(
      [...new Set(objectIds)]
        .flatMap((objectId) => Tier.referring(graph, objectId, input.asOfSeq))
        .map((revision) => [revision.revisionId, revision]),
    ).values(),
  ]
  const opinions = (objectIds: Iterable<string>) => [
    ...referring(objectIds).filter((revision) => revision.kind === "judgment"),
    ...rulings,
  ]
  const selected = input.selected.map((ref) => {
    graph.get(ref, "claim")
    if (graph.entry(ref).seq > input.asOfSeq)
      throw new ContractError("invalid-history", "a selected claim is later than the fence")
    return ref
  })
  const claimObjects = new Set(selected.map((ref) => ref.objectId))
  const evidence = referring(claimObjects)
    .filter((revision) => revision.kind === "evidence" && has(selected, revision.body.claim))
    .map(ResearchRecord.refOf)
  const adoptions = rulings.filter(
    (revision) => revision.body.type === "adoption" && claimObjects.has(revision.body.claim.objectId),
  )
  const read = [
    ...evidence,
    ...adoptions.flatMap((revision) => (revision.body.type === "adoption" ? revision.body.evidence : [])),
  ]
  const about = opinions(read.map((ref) => ref.objectId))
    .filter(
      (revision) =>
        (revision.kind === "judgment" || revision.kind === "decision") &&
        (revision.body.type === "support" || revision.body.type === "challenge") &&
        has(read, revision.body.evidence),
    )
    .map(ResearchRecord.refOf)
  const ruledChallenges = rulings.flatMap((revision) => {
    if (revision.body.type !== "challenge-ruling") return []
    const challenge = graph.get(revision.body.challenge)
    return (challenge.kind === "judgment" || challenge.kind === "decision") &&
      challenge.body.type === "challenge" &&
      has(read, challenge.body.evidence)
      ? [revision.body.challenge]
      : []
  })
  const challenged = [...about, ...ruledChallenges]
  const verdicts = rulings
    .filter((revision) => revision.body.type === "challenge-ruling" && has(challenged, revision.body.challenge))
    .map(ResearchRecord.refOf)
  const named = [...selected, ...evidence]
  const lenses = opinions(named.map((ref) => ref.objectId))
    .filter(
      (revision) =>
        (revision.kind === "judgment" || revision.kind === "decision") &&
        (revision.body.type === "lens-choice" || revision.body.type === "lens-setting") &&
        revision.body.subject.some((ref) => has(named, ref)),
    )
    .map(ResearchRecord.refOf)
  const core = [...named, ...adoptions.map(ResearchRecord.refOf), ...challenged, ...verdicts, ...lenses]
  /** The citation amendments standing on these source objects at the fence: the agents' heads and the rulings. */
  const amending = (sources: ReadonlySet<string>) =>
    opinions(sources)
      .filter(
        (revision) =>
          (revision.kind === "judgment" || revision.kind === "decision") &&
          revision.body.type === "metadata" &&
          sources.has(revision.body.source.objectId),
      )
      .map(ResearchRecord.refOf)
  const writing = (ref: Ref.Exact) =>
    graph
      .writers(ref)
      .filter((entry) => entry.seq <= input.asOfSeq)
      .map((entry) => ResearchRecord.refOf(entry.revision))
  const membership =
    (input.rule ?? "claim-basis@1") === "claim-basis@1"
      ? first(graph, core, amending, writing)
      : second(graph, core, input.asOfSeq, amending, writing)
  if (membership.members.some((ref) => graph.entry(ref).seq > input.asOfSeq))
    throw new ContractError("invalid-history", "a snapshot's closure reaches past its fence")
  return membership
}

/**
 * What travels with a snapshot revision so that a reader can load the snapshot itself: the snapshot, its members, and
 * the snapshot's own `output` artifact with what that artifact reaches. The members are worked out from the selected
 * claims alone, so the output is not always among them, and the graph cannot load the snapshot without it.
 *
 * From the snapshot, every ref and parent is followed, a receipt's `written` and an earlier snapshot's refs included
 * (rule 1 of `claim-basis@2`), and every object met that is not already a member brings its head at the snapshot's
 * fence and the revisions between (rule 2). Without the head, a revision the output reaches could read as its object's
 * head inside the fence and change what the snapshot's rule computes there, and the graph would refuse the snapshot.
 *
 * Under `claim-basis@2` the result loads as a graph, the snapshot checks there, and every selected claim reads the tier
 * and flags its members give it. Under `claim-basis@1` the members may not load on their own, and neither may this.
 */
export function carried(graph: Graph.Graph, snapshot: Ref.Exact): readonly Ref.Exact[] {
  const revision = graph.get(snapshot, "snapshot")
  const { selected, asOfSeq, basisRule } = revision.body
  const members = claim(graph, { selected, asOfSeq, rule: basisRule }).members
  const found = new Map<string, Ref.Exact>(members.map((ref) => [Ref.key(ref), ref]))
  const objects = new Set(members.map((ref) => ref.objectId))
  const pending: Ref.Exact[] = [snapshot]
  while (pending.length > 0) {
    const ref = pending.pop()!
    if (found.has(Ref.key(ref))) continue
    found.set(Ref.key(ref), ref)
    const current = graph.get(ref)
    pending.push(
      ...ResearchRecord.refs(current).map((dependency) => dependency.ref),
      ...(current.parent === "none" ? [] : [current.parent]),
    )
    if (objects.has(current.objectId)) continue
    objects.add(current.objectId)
    const head = graph.latest(current.objectId, asOfSeq)
    if (head !== undefined) pending.push(ResearchRecord.refOf(head.revision))
  }
  return sorted([...found.values()])
}

function first(
  graph: Graph.Graph,
  core: readonly Ref.Exact[],
  amending: (sources: ReadonlySet<string>) => readonly Ref.Exact[],
  writing: (ref: Ref.Exact) => readonly Ref.Exact[],
): Membership {
  const sources = new Set(
    closure(graph, core).flatMap((ref) => {
      const revision = graph.get(ref)
      return revision.kind === "source" ? [revision.objectId] : []
    }),
  )
  const written = [...core, ...amending(sources)]
  const basis = sorted([...written, ...written.flatMap(writing)])
  return { basis, members: closure(graph, basis) }
}

/**
 * `claim-basis@2`, worked out one member at a time. Each rule only ever adds, and what it adds depends on the members
 * alone, so the order they are met in does not change the result.
 */
function second(
  graph: Graph.Graph,
  core: readonly Ref.Exact[],
  asOfSeq: number,
  amending: (sources: ReadonlySet<string>) => readonly Ref.Exact[],
  writing: (ref: Ref.Exact) => readonly Ref.Exact[],
): Membership {
  const basis = new Map<string, Ref.Exact>()
  const members = new Map<string, Ref.Exact>()
  const objects = new Set<string>()
  const pending: Ref.Exact[] = []
  const root = (ref: Ref.Exact) => {
    if (basis.has(Ref.key(ref))) return
    basis.set(Ref.key(ref), ref)
    pending.push(ref)
    writing(ref).forEach(root)
  }
  core.forEach(root)
  while (pending.length > 0) {
    const ref = pending.pop()!
    if (members.has(Ref.key(ref))) continue
    members.set(Ref.key(ref), ref)
    const revision = graph.get(ref)
    pending.push(
      ...ResearchRecord.refs(revision).map((dependency) => dependency.ref),
      ...(revision.parent === "none" ? [] : [revision.parent]),
    )
    if (objects.has(revision.objectId)) continue
    objects.add(revision.objectId)
    // The object's head at the fence; its parents are the rest of its line. Without it an older revision would read as
    // the head, and a source's amended fields or a fragment's new place would be lost.
    const head = graph.latest(revision.objectId, asOfSeq)
    if (head !== undefined) pending.push(ResearchRecord.refOf(head.revision))
    if (revision.kind === "source") amending(new Set([revision.objectId])).forEach(root)
    // No ref reaches a refused re-find, and without it a stale fragment reads as current.
    if (revision.kind === "fragment")
      graph
        .referrers(revision.objectId)
        .filter(
          (entry) =>
            entry.seq <= asOfSeq &&
            entry.revision.kind === "receipt" &&
            entry.revision.body.outcome.status === "refused" &&
            entry.revision.body.outcome.refusal.code === "refind-unresolved" &&
            entry.revision.body.outcome.refusal.fragment.objectId === revision.objectId,
        )
        .forEach((entry) => root(ResearchRecord.refOf(entry.revision)))
  }
  return { basis: sorted([...basis.values()]), members: sorted([...members.values()]) }
}

function closure(graph: Graph.Graph, start: readonly Ref.Exact[]) {
  const found = new Map<string, Ref.Exact>()
  const pending = [...start]
  while (pending.length > 0) {
    const ref = pending.pop()!
    if (found.has(Ref.key(ref))) continue
    found.set(Ref.key(ref), ref)
    const revision = graph.get(ref)
    // An earlier snapshot is cited as a whole, not re-opened: its own refs would drag in an unrelated output.
    if (revision.kind === "snapshot") continue
    const written = revision.kind === "receipt" ? revision.body.written : []
    pending.push(
      ...ResearchRecord.refs(revision)
        .map((dependency) => dependency.ref)
        .filter((next) => !has(written, next)),
      ...(revision.parent === "none" ? [] : [revision.parent]),
    )
  }
  return sorted([...found.values()])
}

function has(refs: readonly Ref.Exact[], ref: Ref.Exact) {
  return refs.some((item) => Ref.equals(item, ref))
}

function sorted(refs: readonly Ref.Exact[]) {
  return [...new Map(refs.map((ref) => [Ref.key(ref), ref])).values()].sort(Ref.compare)
}
