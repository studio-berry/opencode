export * as Graph from "./graph.js"

import { Basis } from "./basis.js"
import { Canonical, ContractError } from "./canonical.js"
import { ResearchRecord } from "./record.js"
import { Ref } from "./ref.js"

/** A revision the store accepted, with the commit sequence it was accepted in. Sequences start at 1. */
export interface Entry {
  readonly seq: number
  readonly revision: ResearchRecord.Revision
}

/**
 * A read-only view over accepted, parsed revisions. Building one checks the history: each object's revisions form one
 * line, no object changes kind, every ref resolves to a retained revision of an allowed kind from the same or an
 * earlier commit, and the cross-record rules hold. It is not a second store: the store supplies the sequences.
 *
 * The lookups below are indexes kept as the graph is built, so a tool call pays for what it reads and not for the size
 * of the record. They are worked out from revisions the graph has already checked, and nothing stores them.
 */
export interface Graph {
  readonly projectId: string
  /**
   * The project's hash algorithm. Every revision in the graph uses it. A graph built by the store has its record's,
   * even with no revisions yet; one built without naming it takes its first revision's, or SHA-256 while empty.
   */
  readonly algorithm: Canonical.Algorithm
  readonly entries: readonly Entry[]
  readonly lastSeq: number
  /** Resolves an exact ref, refusing an unknown revision or, when kinds are given, any other kind. */
  get<K extends ResearchRecord.Kind>(ref: Ref.Exact, kind: K): ResearchRecord.Revision<K>
  get(ref: Ref.Exact): ResearchRecord.Revision
  entry(ref: Ref.Exact): Entry
  /** The latest revision of each object at or before `asOfSeq`, in commit order. */
  heads(asOfSeq: number): readonly Entry[]
  /** The newest revision of an object at or before `asOfSeq` (by default, the graph's last commit). */
  latest(objectId: string, asOfSeq?: number): Entry | undefined
  /** True when the entry is its object's newest revision at or before `asOfSeq` (by default, the last commit). */
  isHead(entry: Entry, asOfSeq?: number): boolean
  /** Every revision of a kind, in commit order. */
  ofKind(kind: ResearchRecord.Kind): readonly Entry[]
  /** Every revision written in a session's context, in commit order. */
  inSession(session: string): readonly Entry[]
  /** Every revision written in a run's context, in commit order. */
  inRun(run: string): readonly Entry[]
  /** Every revision whose body refers to some revision of this object, in commit order. */
  referrers(objectId: string): readonly Entry[]
  /** The receipts that name this exact revision among the revisions they wrote, in commit order. */
  writers(ref: Ref.Exact): readonly Entry[]
}

/** The project's hash algorithm: `graph.algorithm`. */
export function algorithmOf(graph: Graph): Canonical.Algorithm {
  return graph.algorithm
}

/**
 * Builds the graph of a project's revisions. `algorithm` is the project's hash algorithm, which the store always names;
 * left out, the first revision's id fixes it.
 */
export function make(projectId: string, input: readonly Entry[], algorithm?: Canonical.Algorithm): Graph {
  Ref.parse({ projectId, objectId: "project", revisionId: "project" })
  if (algorithm !== undefined && !Canonical.isAlgorithm(algorithm))
    throw new ContractError("algorithm-mismatch", `${String(algorithm)} is not a hash algorithm the record knows`)
  return build(
    lineage(projectId, algorithm),
    [...input].sort((a, b) => a.seq - b.seq),
  )
}

/**
 * The graph `make` builds from `graph`'s entries and `added`, refused for exactly the same inputs, without checking
 * `graph`'s entries again. That holds because each entry's checks read only exact refs, which keep resolving to the
 * same entries, and history fenced at or before the entry's own commit, which later commits leave as it was. So when
 * every added entry is in a commit after `graph.lastSeq`, the old entries pass as they did and only the added ones are
 * checked; otherwise it builds the graph again with `make`. `graph` itself is left as it was.
 *
 * The new graph shares its lookups with `graph`, so extending costs what `added` costs. `graph` keeps answering for
 * its own commits only. A graph that has already been extended is built again when it is extended a second way.
 */
export function extend(graph: Graph, added: readonly Entry[]): Graph {
  const view = views.get(graph)
  if (
    view === undefined ||
    view.shared.entries.length !== view.count ||
    !added.every((entry) => entry.seq > graph.lastSeq)
  )
    return make(graph.projectId, [...graph.entries, ...added], view?.shared.algorithm ?? fixedOf(graph))
  return build(
    view.shared,
    [...added].sort((a, b) => a.seq - b.seq),
  )
}

/**
 * The lookups of one line of graphs, each extending the last. Every list is in commit order and only grows at its end,
 * so a graph earlier in the line reads its own part of each by sequence.
 */
interface Lineage {
  readonly projectId: string
  /** The algorithm named when the graph was made, if one was. */
  readonly algorithm: Canonical.Algorithm | undefined
  readonly entries: Entry[]
  readonly byRef: Map<string, Entry>
  readonly byObject: Map<string, Entry[]>
  readonly kinds: Map<string, Entry[]>
  readonly sessions: Map<string, Entry[]>
  readonly runs: Map<string, Entry[]>
  readonly referrers: Map<string, Entry[]>
  readonly writers: Map<string, Entry[]>
}

const views = new WeakMap<Graph, { readonly shared: Lineage; readonly count: number }>()

function lineage(projectId: string, algorithm: Canonical.Algorithm | undefined): Lineage {
  return {
    projectId,
    algorithm,
    entries: [],
    byRef: new Map(),
    byObject: new Map(),
    kinds: new Map(),
    sessions: new Map(),
    runs: new Map(),
    referrers: new Map(),
    writers: new Map(),
  }
}

function push(index: Map<string, Entry[]>, key: string, entry: Entry) {
  const list = index.get(key)
  if (list === undefined) index.set(key, [entry])
  else if (list.at(-1) !== entry) list.push(entry)
}

/** Adds an entry to every list it belongs in. */
function index(shared: Lineage, entry: Entry) {
  const revision = entry.revision
  shared.entries.push(entry)
  shared.byRef.set(Ref.key(ResearchRecord.refOf(revision)), entry)
  push(shared.byObject, revision.objectId, entry)
  push(shared.kinds, revision.kind, entry)
  if (revision.context !== "none") {
    push(shared.sessions, revision.context.session, entry)
    push(shared.runs, revision.context.run, entry)
  }
  ResearchRecord.refs(revision).forEach((dependency) => push(shared.referrers, dependency.ref.objectId, entry))
  if (revision.kind === "receipt") revision.body.written.forEach((ref) => push(shared.writers, Ref.key(ref), entry))
}

/** Takes back every entry after `count`, as if they were never added: a refused extension leaves no trace. */
function truncate(shared: Lineage, count: number) {
  const removed = shared.entries.splice(count)
  if (removed.length === 0) return
  const lastSeq = shared.entries.at(-1)?.seq ?? 0
  const trim = (index: Map<string, Entry[]>, key: string) => {
    const list = index.get(key)
    if (list === undefined) return
    while (list.length > 0 && list.at(-1)!.seq > lastSeq) list.pop()
    if (list.length === 0) index.delete(key)
  }
  removed.forEach((entry) => {
    const revision = entry.revision
    const key = Ref.key(ResearchRecord.refOf(revision))
    if (shared.byRef.get(key) === entry) shared.byRef.delete(key)
    trim(shared.byObject, revision.objectId)
    trim(shared.kinds, revision.kind)
    if (revision.context !== "none") {
      trim(shared.sessions, revision.context.session)
      trim(shared.runs, revision.context.run)
    }
    ResearchRecord.refs(revision).forEach((dependency) => trim(shared.referrers, dependency.ref.objectId))
    if (revision.kind === "receipt") revision.body.written.forEach((ref) => trim(shared.writers, Ref.key(ref)))
  })
}

/** Checks `added`, already sorted and after every entry of `shared`, and adds them; a refusal adds none of them. */
function build(shared: Lineage, added: readonly Entry[]): Graph {
  const projectId = shared.projectId
  const before = shared.entries.length
  try {
    added.forEach((entry) => {
      if (!Number.isSafeInteger(entry.seq) || entry.seq < 1) history("a commit sequence is a safe integer >= 1")
      const ref = Ref.parse(ResearchRecord.refOf(entry.revision), projectId)
      const key = Ref.key(ref)
      if (shared.byRef.has(key)) history("a revision is accepted only once")
      // One project, one hash algorithm: the one the graph was made with, else the first revision's.
      const expected = fixedAlgorithm(shared)
      if (
        expected !== undefined &&
        Canonical.isDigest(entry.revision.revisionId) &&
        Canonical.algorithmOf(entry.revision.revisionId) !== expected
      )
        throw new ContractError(
          "algorithm-mismatch",
          `the project hashes with ${expected}; ${entry.revision.revisionId} uses another algorithm`,
        )
      const head = shared.byObject.get(ref.objectId)?.at(-1)
      if (head === undefined && entry.revision.parent !== "none") history("an object's first revision has no parent")
      if (head !== undefined) {
        if (head.seq === entry.seq) history("one object has at most one revision in a commit")
        if (head.revision.kind !== entry.revision.kind) history("an object cannot change kind")
        // Otherwise an agent could revise an upheld challenge into praise, or re-point evidence at another claim.
        if (ResearchRecord.about(head.revision) !== ResearchRecord.about(entry.revision))
          history("an object cannot change what it is about")
        if (entry.revision.parent === "none" || !Ref.equals(entry.revision.parent, ResearchRecord.refOf(head.revision)))
          history("a revision's parent is its object's current head")
      }
      index(shared, entry)
    })
    const graph = view(shared, shared.entries.length)
    added.forEach((entry) => {
      ResearchRecord.refs(entry.revision).forEach((dependency) => {
        if (resolve(graph, dependency.ref, dependency.kinds).seq > entry.seq)
          history("a ref cannot point at a later commit")
      })
      check(graph, entry)
    })
    return graph
  } catch (error) {
    truncate(shared, before)
    throw error
  }
}

function resolve(graph: Graph, ref: Ref.Exact, kinds: readonly ResearchRecord.Kind[] = []) {
  const view = views.get(graph)!
  const found = view.shared.byRef.get(Ref.key(Ref.parse(ref, graph.projectId)))
  if (found === undefined || found.seq > graph.lastSeq)
    throw new ContractError("dangling-ref", `${Ref.key(ref)} is not retained`)
  if (kinds.length > 0 && !kinds.includes(found.revision.kind))
    throw new ContractError("wrong-kind", `expected ${kinds.join(" or ")}, found ${found.revision.kind}`)
  return found
}

/**
 * The graph of the first `count` entries of a lineage. While it is the newest graph of its line every lookup reads the
 * shared lists as they are; once the line has grown past it, each lookup keeps only the entries up to its own commit.
 */
/** A graph's algorithm when it is fixed: named when made, or set by a first revision; undefined for an empty default. */
function fixedOf(graph: Graph): Canonical.Algorithm | undefined {
  return graph.entries.length > 0 ? graph.algorithm : undefined
}

/** The lineage's algorithm: the one it was made with, else its first revision's; undefined while neither exists. */
function fixedAlgorithm(shared: Lineage, count = shared.entries.length): Canonical.Algorithm | undefined {
  if (shared.algorithm !== undefined) return shared.algorithm
  const first = count > 0 ? shared.entries[0]?.revision.revisionId : undefined
  return first !== undefined && Canonical.isDigest(first) ? Canonical.algorithmOf(first) : undefined
}

function view(shared: Lineage, count: number): Graph {
  const lastSeq = shared.entries[count - 1]?.seq ?? 0
  const current = () => shared.entries.length === count
  const upTo = (list: readonly Entry[] | undefined): readonly Entry[] => {
    if (list === undefined) return []
    if (current() || (list.at(-1)?.seq ?? 0) <= lastSeq) return list
    return list.filter((entry) => entry.seq <= lastSeq)
  }
  let own: readonly Entry[] | undefined
  let tip: readonly Entry[] | undefined
  const graph: Graph = {
    projectId: shared.projectId,
    algorithm: fixedAlgorithm(shared, count) ?? Canonical.DEFAULT_ALGORITHM,
    // A copy, worked out once: the shared list grows when the line does, and a caller may hold this one.
    get entries() {
      return (own ??= shared.entries.slice(0, count))
    },
    lastSeq,
    get: ((ref: Ref.Exact, kind?: ResearchRecord.Kind) =>
      resolve(graph, ref, kind ? [kind] : []).revision) as Graph["get"],
    entry: (ref) => resolve(graph, ref),
    heads: (asOfSeq) => {
      if (!Number.isSafeInteger(asOfSeq) || asOfSeq < 0 || asOfSeq > lastSeq)
        history("asOfSeq is a commit sequence that has happened")
      if (asOfSeq === lastSeq && tip !== undefined) return tip
      const found = [
        ...graph.entries
          .filter((entry) => entry.seq <= asOfSeq)
          .reduce((latest, entry) => latest.set(entry.revision.objectId, entry), new Map<string, Entry>())
          .values(),
      ].toSorted((a, b) => a.seq - b.seq)
      if (asOfSeq === lastSeq) tip = found
      return found
    },
    latest: (objectId, asOfSeq = lastSeq) => {
      const list = upTo(shared.byObject.get(objectId))
      if (asOfSeq >= lastSeq) return list.at(-1)
      return list.findLast((entry) => entry.seq <= asOfSeq)
    },
    isHead: (entry, asOfSeq = lastSeq) => graph.latest(entry.revision.objectId, asOfSeq) === entry,
    ofKind: (kind) => upTo(shared.kinds.get(kind)),
    inSession: (session) => upTo(shared.sessions.get(session)),
    inRun: (run) => upTo(shared.runs.get(run)),
    referrers: (objectId) => upTo(shared.referrers.get(objectId)),
    writers: (ref) => upTo(shared.writers.get(Ref.key(ref))),
  }
  views.set(graph, { shared, count })
  return graph
}

/** Cross-record rules that need the revisions a body points at. */
function check(graph: Graph, entry: Entry) {
  const revision = entry.revision
  if (
    revision.kind === "fragment" &&
    graph.get(revision.body.representation, "representation").body.blob !== revision.body.representationDigest
  )
    throw new ContractError("digest-mismatch", "a fragment's representation digest is its representation's blob")
  if (revision.kind === "claim" && revision.body.addresses !== "none") subquestion(graph, revision.body.addresses)
  if (revision.kind === "evidence" && revision.body.basis.kind === "quote")
    revision.body.basis.cited.forEach((cited) => {
      const quote = new TextEncoder().encode(graph.get(cited.fragment, "fragment").body.selector.quote)
      const offsets = [
        ...cited.read.flatMap((span) => [span.start, span.end]),
        ...cited.insertions.map((insertion) => insertion.at),
      ]
      if (offsets.some((offset) => offset > quote.length || (offset < quote.length && (quote[offset] & 0xc0) === 0x80)))
        invalid("read spans and insertions sit inside the quote, on code point boundaries")
    })
  if (revision.kind === "evidence" && revision.body.basis.kind === "computation") {
    const basis = revision.body.basis
    const run = graph.get(basis.run, "receipt")
    if (
      run.body.step.kind !== "script" ||
      run.body.outcome.status !== "ok" ||
      !run.body.written.some((ref) => Ref.equals(ref, basis.output))
    )
      invalid("a computation is a successful script run that wrote the cited output")
  }
  if (revision.kind === "judgment") {
    const judgment = revision.body
    if (judgment.type === "disputed-part") {
      const link = graph.get(judgment.evidence, "evidence")
      if (link.body.role !== "challenges" && link.body.role !== "qualifies")
        invalid("a disputed part names a detractor: evidence that challenges or qualifies its claim")
      if (!graph.get(link.body.claim, "claim").body.text.includes(judgment.part))
        invalid("a disputed part is words of the claim, copied exactly")
    }
    if (judgment.type === "gap") {
      subquestion(graph, judgment)
      if (
        judgment.searched.some((ref) => {
          const receipt = graph.get(ref, "receipt").body
          return !["tool", "script"].includes(receipt.step.kind) || receipt.outcome.status !== "ok"
        })
      )
        invalid("a gap names the successful tool or script receipts of its searches")
    }
  }
  if (revision.kind === "decision") {
    const decision = revision.body
    if (
      decision.type === "adoption" &&
      decision.evidence.some((ref) => !Ref.equals(graph.get(ref, "evidence").body.claim, decision.claim))
    )
      invalid("an adoption lists evidence for the claim it adopts")
    if (decision.type === "challenge-ruling") {
      const challenge = graph.get(decision.challenge)
      if (challenge.kind !== "judgment" && challenge.kind !== "decision") invalid("a ruling rules on a challenge")
      if ((challenge.kind === "judgment" || challenge.kind === "decision") && challenge.body.type !== "challenge")
        invalid("a ruling rules on a challenge")
    }
    if (
      decision.type === "lens-setting" &&
      decision.overrides !== "none" &&
      graph.get(decision.overrides, "judgment").body.type !== "lens-choice"
    )
      invalid("a lens setting overrides a lens choice")
    if (decision.type === "review-acceptance") {
      const review = graph.get(decision.review, "judgment").body
      if (review.type !== "review") invalid("a review acceptance accepts a finding of a review")
      if (decision.finding > review.findings.length) invalid("a review acceptance names one of the review's findings")
      if (!Ref.equals(review.answer, decision.answer)) invalid("a review acceptance names the answer its review is on")
    }
  }
  if (revision.kind === "snapshot") {
    if (revision.body.asOfSeq >= entry.seq) history("a snapshot's fence is before its own commit")
    const membership = Basis.claim(graph, {
      selected: revision.body.selected,
      asOfSeq: revision.body.asOfSeq,
      rule: revision.body.basisRule,
    })
    if (
      Canonical.json(membership.basis) !== Canonical.json(revision.body.members.basis) ||
      membership.members.length !== revision.body.members.closureCount
    )
      invalid(`a snapshot's basis and closure count are what ${revision.body.basisRule} computes at its fence`)
  }
  if (revision.kind === "receipt" && revision.body.written.some((ref) => graph.entry(ref).seq !== entry.seq))
    invalid("a receipt names only revisions written in its own commit")
}

function subquestion(graph: Graph, target: { readonly protocol: Ref.Exact; readonly subquestion: string }) {
  if (!graph.get(target.protocol, "protocol").body.subquestions.some((item) => item.id === target.subquestion))
    invalid(`sub-question ${target.subquestion} is not in its protocol`)
}

function history(message: string): never {
  throw new ContractError("invalid-history", message)
}

function invalid(message: string): never {
  throw new ContractError("invalid-record", message)
}
