import { describe, expect, test } from "bun:test"
import { Basis, Canonical, ContractError, Graph, Ref, ResearchRecord, Tier } from "../src/index"

const file: { projectId: string; revisions: { name: string; seq: number; revision: ResearchRecord.Revision }[] } =
  await Bun.file(new URL("./vectors/revisions.json", import.meta.url)).json()

type Entry = { seq: number; revision: ResearchRecord.Revision }
const RULE = "claim-basis@2"
const base: Entry[] = file.revisions.map((entry) => ({
  seq: entry.seq,
  revision: ResearchRecord.parse(entry.revision),
}))
const last = Math.max(...base.map((entry) => entry.seq))
const named = (name: string) => file.revisions.find((entry) => entry.name === name)!.revision
const refOf = (name: string) => ResearchRecord.refOf(named(name))
const all = { verified: () => true, shown: () => true, replayed: () => true }
const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof ContractError) return error.code
    throw error
  }
  return "ok"
}
const preimage = (revision: ResearchRecord.Revision): Record<string, any> => {
  const { revisionId: _, ...rest } = revision
  return rest
}
/** The next revision of an object: parent set to it, body patched. */
const next = (revision: ResearchRecord.Revision, patch: Record<string, unknown>) =>
  ResearchRecord.create({
    ...preimage(revision),
    parent: ResearchRecord.refOf(revision),
    body: { ...revision.body, ...patch },
  })
/** A new object shaped like a vector revision. */
const like = (name: string, objectId: string, body: Record<string, unknown>) =>
  ResearchRecord.create({ ...preimage(named(name)), objectId, body: { ...named(name).body, ...body } })
const graphWith = (...extra: Entry[]) => Graph.make(file.projectId, [...base, ...extra])
const membersOf = (graph: Graph.Graph, keys: ReadonlySet<string>) =>
  graph.entries.filter((entry) => keys.has(Ref.key(ResearchRecord.refOf(entry.revision))))

/**
 * What claim-basis@2 promises: the members alone load as a graph, that graph gives every selected claim the tier and
 * flags the full record gives and every member source the same citation, and the rule run on it returns itself.
 */
function carries(graph: Graph.Graph, selected: readonly Ref.Exact[], asOfSeq: number) {
  const membership = Basis.claim(graph, { selected, asOfSeq, rule: RULE })
  const keys = new Set(membership.members.map(Ref.key))
  expect(membership.basis.every((ref) => keys.has(Ref.key(ref)))).toBe(true)
  const alone = Graph.make(graph.projectId, membersOf(graph, keys), graph.algorithm)
  selected.forEach((claim) =>
    expect(Tier.derive({ graph: alone, claim, asOfSeq, facts: all })).toEqual(
      Tier.derive({ graph, claim, asOfSeq, facts: all }),
    ),
  )
  membership.members
    .filter((ref) => graph.get(ref).kind === "source")
    .forEach((source) => expect(Tier.citation(alone, source, asOfSeq)).toEqual(Tier.citation(graph, source, asOfSeq)))
  expect(Basis.claim(alone, { selected, asOfSeq, rule: RULE })).toEqual(membership)
  return { membership, alone }
}

/** Every claim revision at every fence from its own commit on, alone and all together. */
function sweep(graph: Graph.Graph) {
  const claims = graph.ofKind("claim")
  claims.forEach((entry) => {
    for (let fence = entry.seq; fence <= graph.lastSeq; fence++)
      carries(graph, [ResearchRecord.refOf(entry.revision)], fence)
  })
  for (let fence = 1; fence <= graph.lastSeq; fence++) {
    const selected = claims.filter((entry) => entry.seq <= fence).map((entry) => ResearchRecord.refOf(entry.revision))
    if (selected.length > 0) carries(graph, selected, fence)
  }
}

const claim = named("claim") as ResearchRecord.Revision<"claim">
const evidence = named("evidence") as ResearchRecord.Revision<"evidence">
const source = named("source") as ResearchRecord.Revision<"source">
const adoption = named("decision adoption") as ResearchRecord.Revision<"decision">

describe("claim-basis@2 members are a record on their own", () => {
  test("the frozen vectors, every claim at every fence", () => sweep(graphWith()))

  test("a fragment a re-find could not place stays stale", () => {
    const graph = graphWith()
    const full = Tier.derive({ graph, claim: refOf("claim"), asOfSeq: 9, facts: all })
    expect(full.flags).toContain("stale")
    const { membership } = carries(graph, [refOf("claim")], 9)
    expect(membership.basis.map(Ref.key)).toContain(Ref.key(refOf("refused refind unresolved")))
    // claim-basis@1 leaves the refusal out, so its members read the fragment as current.
    const first = new Set(Basis.claim(graph, { selected: [refOf("claim")], asOfSeq: 9 }).members.map(Ref.key))
    const alone = Graph.make(graph.projectId, membersOf(graph, first))
    expect(Tier.derive({ graph: alone, claim: refOf("claim"), asOfSeq: 9, facts: all }).flags).not.toContain("stale")
  })

  test("a source corrected after it was cited is read at its head", () => {
    const field = (named("judgment metadata").body as { field: string }).field
    const origin = Object.values(source.body.fields)[0]!.origin
    const corrected = next(source, { fields: { ...source.body.fields, [field]: { value: "program value", origin } } })
    const graph = graphWith({ seq: last + 1, revision: corrected })
    const { membership } = carries(graph, [refOf("claim")], last + 1)
    expect(membership.members.map(Ref.key)).toContain(Ref.key(ResearchRecord.refOf(corrected)))
    sweep(graph)
  })

  test("evidence moved to a corrected claim does not count for the old one", () => {
    const corrected = next(claim, { text: "Corrected claim text." })
    const moved = next(evidence, { claim: ResearchRecord.refOf(corrected) })
    const rejected = next(adoption, { ruling: "reject" })
    const graph = graphWith(
      { seq: last + 1, revision: corrected },
      { seq: last + 2, revision: moved },
      { seq: last + 3, revision: rejected },
    )
    carries(graph, [refOf("claim")], last + 2)
    carries(graph, [refOf("claim")], last + 3)
    sweep(graph)
  })

  test("a challenge revised onto other evidence no longer contests the first", () => {
    const challenge = named("judgment challenge")
    const target = graphWith().get((challenge.body as { evidence: Ref.Exact }).evidence, "evidence")
    const elsewhere = next(target, { note: "Reworded." })
    const graph = graphWith(
      { seq: last + 1, revision: elsewhere },
      { seq: last + 2, revision: next(challenge, { evidence: ResearchRecord.refOf(elsewhere) }) },
      { seq: last + 3, revision: next(elsewhere, { note: "Reworded again." }) },
    )
    sweep(graph)
  })

  test("a receipt's other writes come with it", () => {
    const beside = [like("claim", "claim-x", { text: "Claim X." }), like("claim", "claim-y", { text: "Claim Y." })]
    const written = beside.map(ResearchRecord.refOf).sort(Ref.compare)
    const receipt = like("receipt claim", "receipt-xy", { written })
    const graph = graphWith(...beside.map((revision) => ({ seq: last + 1, revision })), {
      seq: last + 1,
      revision: receipt,
    })
    const selected = [ResearchRecord.refOf(beside[0]!)]
    // claim-basis@1 names the receipt but not what it wrote beside the claim, so its members do not load.
    const first = new Set(Basis.claim(graph, { selected, asOfSeq: last + 1 }).members.map(Ref.key))
    expect(refusal(() => Graph.make(graph.projectId, membersOf(graph, first)))).toBe("dangling-ref")
    const { membership } = carries(graph, selected, last + 1)
    expect(membership.members.map(Ref.key)).toContain(Ref.key(ResearchRecord.refOf(beside[1]!)))
    sweep(graph)
  })

  test("an earlier snapshot used as an input is carried whole, and still checks", () => {
    const third = like("claim computed", "claim-3", { text: "One snapshot came before this one.", addresses: "none" })
    const artifact = like("artifact table", "artifact-from-snapshot", {
      inputs: [refOf("snapshot")],
      output: { digest: Canonical.digest("x"), schema: "none", mediaType: "text/plain" },
    })
    const run = like("receipt script", "receipt-script-2", {
      written: [ResearchRecord.refOf(artifact), ResearchRecord.refOf(third)].sort(Ref.compare),
    })
    const computed = like("evidence computed", "evidence-3", {
      claim: ResearchRecord.refOf(third),
      basis: { kind: "computation", run: ResearchRecord.refOf(run), output: ResearchRecord.refOf(artifact) },
    })
    const entries = [
      { seq: last + 1, revision: third },
      { seq: last + 1, revision: artifact },
      { seq: last + 1, revision: run },
      { seq: last + 2, revision: computed },
    ]
    const graph = graphWith(...entries)
    const selected = [ResearchRecord.refOf(third)]
    const { membership } = carries(graph, selected, last + 2)
    expect(membership.members.map(Ref.key)).toContain(Ref.key(refOf("claim")))
    // The same, with a claim-basis@2 snapshot inside the members.
    const inner = Basis.claim(graph, { selected, asOfSeq: last + 2, rule: RULE })
    const snapshot = like("snapshot", "snapshot-inner", {
      basisRule: RULE,
      selected,
      asOfSeq: last + 2,
      members: { basis: inner.basis, closureCount: inner.members.length },
    })
    const fourth = like("claim computed", "claim-4", { text: "Two came before this one.", addresses: "none" })
    const table = like("artifact table", "artifact-from-inner", {
      inputs: [ResearchRecord.refOf(snapshot)],
      output: { digest: Canonical.digest("y"), schema: "none", mediaType: "text/plain" },
    })
    const rerun = like("receipt script", "receipt-script-3", {
      written: [ResearchRecord.refOf(table), ResearchRecord.refOf(fourth)].sort(Ref.compare),
    })
    const outer = graphWith(
      ...entries,
      { seq: last + 3, revision: snapshot },
      { seq: last + 4, revision: fourth },
      { seq: last + 4, revision: table },
      { seq: last + 4, revision: rerun },
      {
        seq: last + 5,
        revision: like("evidence computed", "evidence-4", {
          claim: ResearchRecord.refOf(fourth),
          basis: { kind: "computation", run: ResearchRecord.refOf(rerun), output: ResearchRecord.refOf(table) },
        }),
      },
      // After the inner snapshot's fence: none of these may change what it computes inside the outer members.
      { seq: last + 6, revision: next(third, { text: "Reworded after the snapshot." }) },
      { seq: last + 6, revision: next(adoption, { ruling: "reject" }) },
    )
    carries(outer, [ResearchRecord.refOf(fourth)], last + 6)
    sweep(outer)
  })
})

describe("a claim-basis@2 snapshot", () => {
  const graph = graphWith()
  const membership = Basis.claim(graph, { selected: [refOf("claim")], asOfSeq: last - 1, rule: RULE })
  const snapshot = (members: { basis: readonly Ref.Exact[]; closureCount: number }) =>
    like("snapshot", "snapshot-second", { basisRule: RULE, members })

  test("is accepted when its basis and count are what the rule computes", () => {
    const revision = snapshot({ basis: membership.basis, closureCount: membership.members.length })
    expect(refusal(() => graphWith({ seq: last + 1, revision }))).toBe("ok")
  })

  test("is refused with claim-basis@1's basis or another count", () => {
    const first = Basis.claim(graph, { selected: [refOf("claim")], asOfSeq: last - 1 })
    expect(first.members.length).toBeLessThan(membership.members.length)
    expect(
      refusal(() =>
        graphWith({
          seq: last + 1,
          revision: snapshot({ basis: first.basis, closureCount: first.members.length }),
        }),
      ),
    ).toBe("invalid-record")
    expect(
      refusal(() =>
        graphWith({
          seq: last + 1,
          revision: snapshot({ basis: membership.basis, closureCount: membership.members.length + 1 }),
        }),
      ),
    ).toBe("invalid-record")
  })

  test("a basis rule this revision does not know is unsupported, not invalid", () => {
    const later = { ...preimage(named("snapshot")), body: { ...named("snapshot").body, basisRule: "claim-basis@3" } }
    expect(refusal(() => ResearchRecord.parsePreimage(later))).toBe("unsupported-schema")
    const blank = { ...preimage(named("snapshot")), body: { ...named("snapshot").body, basisRule: 2 } }
    expect(refusal(() => ResearchRecord.parsePreimage(blank))).toBe("invalid-record")
  })
})

describe("what travels with a claim-basis@2 snapshot", () => {
  /** Loads the carried set alone and checks the snapshot there: it loads, and each selected claim reads as before. */
  function travels(graph: Graph.Graph, snapshot: Ref.Exact) {
    const carried = Basis.carried(graph, snapshot)
    const keys = new Set(carried.map(Ref.key))
    const alone = Graph.make(graph.projectId, membersOf(graph, keys), graph.algorithm)
    const body = alone.get(snapshot, "snapshot").body
    body.selected.forEach((claim) =>
      expect(Tier.derive({ graph: alone, claim, asOfSeq: body.asOfSeq, facts: all })).toEqual(
        Tier.derive({ graph, claim, asOfSeq: body.asOfSeq, facts: all }),
      ),
    )
    return { carried, keys, alone }
  }

  test("the frozen snapshot loads with its members and its output's closure", () => {
    const graph = graphWith()
    const snapshot = refOf("snapshot carried")
    const body = graph.get(snapshot, "snapshot").body
    const members = new Set(
      Basis.claim(graph, { selected: body.selected, asOfSeq: body.asOfSeq, rule: RULE }).members.map(Ref.key),
    )
    // The members are worked out from the selected claims, so the output is not among them.
    expect(members.has(Ref.key(body.output))).toBe(false)
    const bare = new Set([...members, Ref.key(snapshot)])
    expect(refusal(() => Graph.make(graph.projectId, membersOf(graph, bare)))).toBe("dangling-ref")
    const { keys } = travels(graph, snapshot)
    expect(keys.has(Ref.key(body.output))).toBe(true)
    expect([...members].every((key) => keys.has(key))).toBe(true)
  })

  test("an object the output reaches comes at its head inside the fence", () => {
    const old = like("claim", "claim-cited", { text: "An unrelated claim the answer cites." })
    const corrected = next(old, { text: "The same claim, corrected before the fence." })
    const output = like("artifact answer", "artifact-answer-cites", { inputs: [ResearchRecord.refOf(old)] })
    const fence = last + 3
    const entries = [
      { seq: last + 1, revision: old },
      { seq: last + 2, revision: output },
      { seq: last + 3, revision: corrected },
    ]
    const membership = Basis.claim(graphWith(...entries), { selected: [refOf("claim")], asOfSeq: fence, rule: RULE })
    const snapshot = like("snapshot carried", "snapshot-cites", {
      output: ResearchRecord.refOf(output),
      asOfSeq: fence,
      members: { basis: membership.basis, closureCount: membership.members.length },
    })
    const graph = graphWith(...entries, { seq: fence + 1, revision: snapshot })
    const { keys } = travels(graph, ResearchRecord.refOf(snapshot))
    expect(keys.has(Ref.key(ResearchRecord.refOf(old)))).toBe(true)
    expect(keys.has(Ref.key(ResearchRecord.refOf(corrected)))).toBe(true)
  })
})
