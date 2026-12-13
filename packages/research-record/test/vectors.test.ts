import { createHash } from "node:crypto"
import { describe, expect, test } from "bun:test"
import { Basis, Canonical, ContractError, Fragment, Graph, Ref, ResearchRecord, Tier } from "../src/index"

const file: {
  projectId: string
  revisions: { name: string; seq: number; revision: ResearchRecord.Revision }[]
  fragments: {
    name: string
    text: string
    representationDigest: Canonical.Digest
    selector: ResearchRecord.Selector
    result: string
  }[]
  refusals: { name: string; revision: unknown; code: string }[]
  skills: { name: string; files: Record<string, string>; digest: string }[]
} = await Bun.file(new URL("./vectors/revisions.json", import.meta.url)).json()

const encoder = new TextEncoder()
const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof ContractError) return error.code
    throw error
  }
  return "ok"
}
const named = (name: string) => file.revisions.find((entry) => entry.name === name)!
const refOf = (name: string) => ResearchRecord.refOf(named(name).revision)
const entries = file.revisions.map((entry) => ({ seq: entry.seq, revision: ResearchRecord.parse(entry.revision) }))
const graph = Graph.make(file.projectId, entries)
const all = { verified: () => true, shown: () => true, replayed: () => true }

describe("frozen revision identities", () => {
  test.each(file.revisions)("$name", (entry) => {
    expect(ResearchRecord.parse(entry.revision).revisionId).toBe(entry.revision.revisionId)
  })

  test("cover every kind and every variant", () => {
    const revisions = file.revisions.map((entry) => entry.revision)
    expect(new Set(revisions.map((revision) => revision.kind))).toEqual(new Set(ResearchRecord.Kinds))
    const variants = (kind: "judgment" | "decision") =>
      new Set(revisions.flatMap((revision) => (revision.kind === kind ? [revision.body.type] : [])))
    expect(variants("judgment")).toEqual(
      new Set([
        "screening",
        "support",
        "challenge",
        "gap",
        "metadata",
        "lens-choice",
        "integrity",
        "disputed-part",
        "review",
      ]),
    )
    expect(variants("decision")).toEqual(
      new Set([
        "adoption",
        "challenge",
        "challenge-ruling",
        "metadata",
        "lens-setting",
        "lens-adoption",
        "integrity-acceptance",
        "review-acceptance",
      ]),
    )
    const receipts = revisions.flatMap((revision) => (revision.kind === "receipt" ? [revision.body] : []))
    expect(new Set(receipts.map((receipt) => receipt.step.kind))).toEqual(
      new Set(["tool", "script", "model", "command"]),
    )
    expect(
      new Set(
        receipts.flatMap((receipt) => (receipt.outcome.status === "refused" ? [receipt.outcome.refusal.code] : [])),
      ),
    ).toEqual(
      new Set([
        "lens-works-missing",
        "not-shown",
        "no-match",
        "ambiguous-match",
        "refind-unresolved",
        "refind-ambiguous",
      ]),
    )
  })

  test.each(file.refusals)("refuse $name", (vector) => {
    expect(refusal(() => ResearchRecord.parse(vector.revision))).toBe(vector.code)
  })

  test("refuse a revision whose id is not its digest", () => {
    const revision = named("claim").revision
    expect(refusal(() => ResearchRecord.parse({ ...revision, revisionId: Canonical.digest("other") }))).toBe(
      "digest-mismatch",
    )
    expect(refusal(() => ResearchRecord.parse({ ...revision, body: { ...revision.body, text: "changed" } }))).toBe(
      "digest-mismatch",
    )
  })
})

describe("the vector project as a graph", () => {
  test("keeps the old revision of a corrected object resolvable", () => {
    const first = refOf("fragment")
    const second = refOf("fragment refound")
    expect(first.objectId).toBe(second.objectId)
    expect(graph.get(first, "fragment").body.page).not.toBe("none")
    const heads = graph.heads(graph.lastSeq).map((entry) => Ref.key(ResearchRecord.refOf(entry.revision)))
    expect(heads).toContain(Ref.key(second))
    expect(heads).not.toContain(Ref.key(first))
  })

  test("recomputes the snapshot's basis", () => {
    const snapshot = graph.get(refOf("snapshot"), "snapshot")
    const membership = Basis.claim(graph, { selected: snapshot.body.selected, asOfSeq: snapshot.body.asOfSeq })
    expect(membership.basis).toEqual(snapshot.body.members.basis)
    expect(membership.members).toHaveLength(snapshot.body.members.closureCount)
    const keys = membership.members.map(Ref.key)
    expect(keys).toContain(Ref.key(refOf("fragment")))
    expect(keys).toContain(Ref.key(refOf("receipt claim")))
    expect(keys).toContain(Ref.key(refOf("decision adoption")))
    // A receipt's written list is provenance, so the add receipt does not pull in the copy through it.
    expect(keys).not.toContain(Ref.key(refOf("receipt add")))
    expect(keys).not.toContain(Ref.key(refOf("claim computed")))
  })

  test("derives tiers and flags", () => {
    const at = (name: string, facts: Partial<Tier.Facts> = {}, asOfSeq = graph.lastSeq) =>
      Tier.derive({ graph, claim: refOf(name), asOfSeq, facts: { ...all, ...facts } })
    expect(at("claim")).toEqual({ tier: "adopted", flags: ["agent-metadata"] })
    // Before the fragment was re-placed on the newer text, its unresolved re-find marked it stale.
    expect(at("claim", {}, 9)).toEqual({ tier: "adopted", flags: ["agent-metadata", "stale"] })
    // The unattested adoption counts for nothing, and the open researcher challenge marks it contested.
    // The computation read its numbers from the fragment, so the fragment's source carries its flags to the claim.
    expect(at("claim computed")).toEqual({ tier: "computed", flags: ["agent-metadata", "contested"] })
    expect(at("claim computed", { replayed: () => false }).tier).toBe("unsupported")
    // A computation counts only while the fragment it read verifies and was shown to its session.
    expect(at("claim computed", { verified: () => false }).tier).toBe("unsupported")
    expect(at("claim computed", { shown: () => false }).tier).toBe("unsupported")
    // Before the rulings: the checker's challenge is open, and nothing is adopted yet.
    expect(at("claim", {}, 7)).toEqual({ tier: "quoted", flags: ["agent-metadata", "contested"] })
    expect(at("claim", { shown: () => false }, 7).tier).toBe("unsupported")
    expect(at("claim", { verified: () => false }, 7).tier).toBe("unsupported")
  })

  test("derives the effective citation, with each field's voice", () => {
    expect(Tier.citation(graph, refOf("source"), graph.lastSeq)).toEqual({
      title: { value: "Unions, Norms, and Wage Inequality", from: "researcher" },
      issued: { value: { "date-parts": [[2011]] }, from: "program" },
      publisher: { value: "SAGE", from: "agent" },
    })
  })
})

describe("fragment verification", () => {
  test.each(file.fragments)("$name", (vector) => {
    const bytes = encoder.encode(vector.text)
    expect(
      refusal(() =>
        Fragment.verify({ representationDigest: vector.representationDigest, selector: vector.selector, bytes }),
      ),
    ).toBe(vector.result)
  })

  test("checks a fragment in a graph against its representation's bytes", () => {
    const fragment = graph.get(refOf("fragment"), "fragment")
    const text = file.fragments[0].text
    expect(Fragment.verify({ graph, fragment: refOf("fragment"), bytes: encoder.encode(text) }).quote).toBe(
      fragment.body.selector.quote,
    )
    expect(
      refusal(() => Fragment.verify({ graph, fragment: refOf("fragment"), bytes: encoder.encode(`${text} `) })),
    ).toBe("digest-mismatch")
  })

  test("refuses text that is not UTF-8 anywhere, even outside the span", () => {
    const bytes = new Uint8Array([...encoder.encode("abc"), 0xff])
    expect(
      refusal(() =>
        Fragment.verify({
          representationDigest: Canonical.blobDigest(bytes),
          selector: { profile: "utf8-bytes@1", start: 0, end: 3, quote: "abc" },
          bytes,
        }),
      ),
    ).toBe("selector-mismatch")
  })
})

describe("skill digests", () => {
  test.each(file.skills)("$name", (vector) => {
    const files = Object.fromEntries(Object.entries(vector.files).map(([path, text]) => [path, encoder.encode(text)]))
    expect(ResearchRecord.skillDigest(files)).toBe(vector.digest as Canonical.Digest)
  })
})

describe("a disputed part (revision 2)", () => {
  const swap = (part: string, evidence?: Ref.Exact) => {
    const { revisionId: _id, ...preimage } = named("judgment disputed part")
      .revision as ResearchRecord.Revision<"judgment">
    const body = { ...preimage.body, part, ...(evidence === undefined ? {} : { evidence }) }
    const revision = ResearchRecord.create({ ...preimage, body })
    return file.revisions.map((entry) =>
      entry.name === "judgment disputed part"
        ? { seq: entry.seq, revision }
        : { seq: entry.seq, revision: ResearchRecord.parse(entry.revision) },
    )
  }
  const refused = (entries: { seq: number; revision: ResearchRecord.Revision }[]) =>
    refusal(() => Graph.make(file.projectId, entries))

  test("is words of the claim, copied exactly", () => {
    expect(refused(swap("a decline of more than 20 points"))).toBe("ok")
    expect(refused(swap("a decline of 20 points"))).toBe("invalid-record")
  })

  test("names a detractor, not supporting evidence", () => {
    expect(refused(swap("Two of the five sources", refOf("evidence computed")))).toBe("invalid-record")
  })
})

describe("a review and its acceptance (revision 5)", () => {
  /** The vector graph with one revision rebuilt with `body` changes; a decision keeps its derived object id. */
  const swap = (name: string, change: Record<string, unknown>) => {
    const { revisionId: _id, ...preimage } = named(name).revision
    const body = { ...preimage.body, ...change } as ResearchRecord.Body<"decision">
    const objectId = preimage.kind === "decision" ? ResearchRecord.decisionObjectId(body) : preimage.objectId
    const revision = ResearchRecord.create({ ...preimage, objectId, body })
    // A rebuilt review has a new id, so the acceptance of the old one is left out.
    return file.revisions
      .filter((entry) => name !== "judgment review" || entry.name !== "decision review acceptance")
      .map((entry) =>
        entry.name === name
          ? { seq: entry.seq, revision }
          : { seq: entry.seq, revision: ResearchRecord.parse(entry.revision) },
      )
  }
  const refused = (entries: { seq: number; revision: ResearchRecord.Revision }[]) =>
    refusal(() => Graph.make(file.projectId, entries))
  const findings = (named("judgment review").revision as ResearchRecord.Revision<"judgment">).body as Extract<
    ResearchRecord.Body<"judgment">,
    { type: "review" }
  >

  test("a finding's basis is a claim, evidence or fragment the record holds", () => {
    const basis = (ref: Ref.Exact) => swap("judgment review", { findings: [{ ...findings.findings[0], basis: ref }] })
    expect(refused(basis(refOf("fragment")))).toBe("ok")
    expect(refused(basis(refOf("source")))).toBe("wrong-kind")
    expect(refused(basis({ ...refOf("claim"), revisionId: refOf("source").revisionId }))).not.toBe("ok")
  })

  test("is on an artifact", () => {
    expect(refused(swap("judgment review", { answer: refOf("claim") }))).toBe("wrong-kind")
  })

  test("an acceptance names one of the review's findings, on the review's answer", () => {
    expect(refused(swap("decision review acceptance", { finding: 2 }))).toBe("ok")
    expect(refused(swap("decision review acceptance", { finding: 3 }))).toBe("invalid-record")
    expect(refused(swap("decision review acceptance", { answer: refOf("artifact lens manifest") }))).toBe(
      "invalid-record",
    )
    expect(refused(swap("decision review acceptance", { review: refOf("judgment integrity") }))).toBe("invalid-record")
  })

  test("an acceptance gives its reason", () => {
    expect(refusal(() => swap("decision review acceptance", { reason: " " }))).toBe("invalid-record")
  })

  test("a reader of revision 4 refuses them by name, so it never misreads them", () => {
    const { revisionId: _id, ...preimage } = named("judgment review").revision
    const unknown = { ...preimage, body: { ...preimage.body, type: "peer-review" } }
    expect(refusal(() => ResearchRecord.create(unknown))).toBe("unsupported-schema")
  })
})

const sha3: typeof file = await Bun.file(new URL("./vectors/revisions-sha3-256.json", import.meta.url)).json()

describe("a SHA3-256 project (revision 3)", () => {
  const sha3Entries = sha3.revisions.map((entry) => ({
    seq: entry.seq,
    revision: ResearchRecord.parse(entry.revision),
  }))
  const sha3Named = (name: string) => sha3.revisions.find((entry) => entry.name === name)!.revision

  test.each(sha3.revisions)("$name", (entry) => {
    expect(entry.revision.revisionId.startsWith("sha3-256:")).toBe(true)
    expect(ResearchRecord.parse(entry.revision).revisionId).toBe(entry.revision.revisionId)
  })

  test("names no SHA-256 digest anywhere", () => {
    expect(JSON.stringify(sha3)).not.toContain('"sha256:')
  })

  test("is the same project as the SHA-256 vectors, with the same rules and derivations", () => {
    const sha3Graph = Graph.make(sha3.projectId, sha3Entries)
    expect(sha3Graph.entries).toHaveLength(graph.entries.length)
    const snapshot = sha3Graph.get(ResearchRecord.refOf(sha3Named("snapshot")), "snapshot")
    const membership = Basis.claim(sha3Graph, { selected: snapshot.body.selected, asOfSeq: snapshot.body.asOfSeq })
    expect(membership.basis).toEqual(snapshot.body.members.basis)
    const claim = ResearchRecord.refOf(sha3Named("claim"))
    expect(Tier.derive({ graph: sha3Graph, claim, asOfSeq: sha3Graph.lastSeq, facts: all })).toEqual({
      tier: "adopted",
      flags: ["agent-metadata"],
    })
  })

  test.each(sha3.refusals)("refuse $name", (vector) => {
    expect(refusal(() => ResearchRecord.parse(vector.revision))).toBe(vector.code)
  })

  test.each(sha3.fragments)("fragment: $name", (vector) => {
    const bytes = encoder.encode(vector.text)
    expect(
      refusal(() =>
        Fragment.verify({ representationDigest: vector.representationDigest, selector: vector.selector, bytes }),
      ),
    ).toBe(vector.result)
  })

  test.each(sha3.skills)("skill: $name", (vector) => {
    const files = Object.fromEntries(Object.entries(vector.files).map(([path, text]) => [path, encoder.encode(text)]))
    expect(ResearchRecord.skillDigest(files, "sha3-256")).toBe(vector.digest as Canonical.Digest)
  })

  test("refuses a revision that names a digest of the other algorithm", () => {
    const { revisionId: _id, ...preimage } = sha3Named("evidence") as ResearchRecord.Revision<"evidence">
    const mixed = { ...preimage, body: { ...preimage.body, claim: refOf("claim") } }
    expect(refusal(() => ResearchRecord.create(mixed, "sha3-256"))).toBe("algorithm-mismatch")
    expect(refusal(() => ResearchRecord.parse({ ...mixed, revisionId: Canonical.digest(mixed, "sha3-256") }))).toBe(
      "algorithm-mismatch",
    )
  })

  test("refuses a receipt whose skill pin is in the other algorithm", () => {
    const receipt = sha3.revisions.map((vector) => vector.revision).find((revision) => revision.kind === "receipt")
    const { revisionId: _id, ...preimage } = receipt as ResearchRecord.Revision<"receipt">
    const pinned = {
      ...preimage,
      body: { ...preimage.body, skills: [{ name: "critic", digest: Canonical.digest("skill", "sha256") }] },
    }
    expect(refusal(() => ResearchRecord.create(pinned, "sha3-256"))).toBe("algorithm-mismatch")
  })

  test("refuses a refused receipt that names a missing work in the other algorithm", () => {
    const receipt = sha3.revisions.map((vector) => vector.revision).find((revision) => revision.kind === "receipt")
    const { revisionId: _id, ...preimage } = receipt as ResearchRecord.Revision<"receipt">
    const refused = (missing: Canonical.Digest) => ({
      ...preimage,
      objectId: "receipt-lens-works-missing",
      body: {
        ...preimage.body,
        written: [],
        outcome: { status: "refused", refusal: { code: "lens-works-missing", missing: [missing] } },
      },
    })
    expect(ResearchRecord.create(refused(Canonical.digest("work", "sha3-256")), "sha3-256").kind).toBe("receipt")
    expect(refusal(() => ResearchRecord.create(refused(Canonical.digest("work", "sha256")), "sha3-256"))).toBe(
      "algorithm-mismatch",
    )
  })

  test("refuses a graph that mixes the two algorithms", () => {
    const { revisionId: _id, ...preimage } = sha3Named("protocol")
    const other = ResearchRecord.create({ ...preimage, objectId: "protocol-sha256" })
    const mixed = [...sha3Entries, { seq: Graph.make(sha3.projectId, sha3Entries).lastSeq + 1, revision: other }]
    expect(refusal(() => Graph.make(sha3.projectId, mixed))).toBe("algorithm-mismatch")
  })

  test("checks a decision's object id in the algorithm it names", () => {
    const decision = sha3Named("decision adoption") as ResearchRecord.Revision<"decision">
    expect(decision.objectId).toBe(ResearchRecord.decisionObjectId(decision.body, "sha3-256"))
    const { revisionId: _id, ...preimage } = decision
    const relabeled = { ...preimage, objectId: ResearchRecord.decisionObjectId(decision.body, "sha256") }
    expect(refusal(() => ResearchRecord.create(relabeled, "sha3-256"))).toBe("algorithm-mismatch")
  })
})

describe("digests", () => {
  test("name their algorithm", () => {
    expect(Canonical.algorithmOf(Canonical.digest("x"))).toBe("sha256")
    expect(Canonical.algorithmOf(Canonical.digest("x", "sha3-256"))).toBe("sha3-256")
    expect(Canonical.hexOf(Canonical.digest("x", "sha3-256"))).toHaveLength(64)
    expect(Canonical.isDigest(`sha3-256:${"0".repeat(64)}`)).toBe(true)
    expect(Canonical.isDigest(`sha512:${"0".repeat(64)}`)).toBe(false)
    expect(Canonical.isDigest(`sha3-256:${"0".repeat(63)}`)).toBe(false)
  })

  test("never match a digest outside the registry", () => {
    const bytes = new TextEncoder().encode("x")
    const md5 = `md5:${createHash("md5").update(bytes).digest("hex")}` as Canonical.Digest
    expect(Canonical.blobMatches(bytes, md5)).toBe(false)
    expect(Canonical.blobMatches(bytes, "bogus" as Canonical.Digest)).toBe(false)
    expect(Canonical.digestMatches("x", "bogus" as Canonical.Digest)).toBe(false)
  })

  test("are never made with an algorithm outside the registry", () => {
    expect(refusal(() => Canonical.digest("x", "md5" as Canonical.Algorithm))).toBe("digest-mismatch")
    expect(refusal(() => Canonical.blobDigest(new Uint8Array(), "sha1" as Canonical.Algorithm))).toBe("digest-mismatch")
  })

  test("match the published SHA3-256 test vector", () => {
    // FIPS 202: SHA3-256 of the empty string.
    expect(Canonical.blobDigest(new Uint8Array(), "sha3-256")).toBe(
      "sha3-256:a7ffc6f8bf1ed76651c14756a061d662f580ff4de43b49fa82d80a4b80f8434a",
    )
  })
})

describe("the graph's algorithm (#110)", () => {
  const sha3Entries = () =>
    sha3.revisions.map((entry) => ({ seq: entry.seq, revision: ResearchRecord.parse(entry.revision) }))

  test("is the one it was made with, even before any revision", () => {
    expect(Graph.make(file.projectId, [], "sha3-256").algorithm).toBe("sha3-256")
    expect(Graph.make(file.projectId, []).algorithm).toBe("sha256")
    expect(Graph.make(sha3.projectId, sha3Entries()).algorithm).toBe("sha3-256")
    expect(graph.algorithm).toBe("sha256")
  })

  test("refuses a first revision of another algorithm than the one it was made with", () => {
    expect(refusal(() => Graph.make(sha3.projectId, sha3Entries(), "sha256"))).toBe("algorithm-mismatch")
    expect(refusal(() => Graph.make(file.projectId, entries, "sha3-256"))).toBe("algorithm-mismatch")
  })

  test("an extended graph keeps it", () => {
    const empty = Graph.make(sha3.projectId, [], "sha3-256")
    const [first] = sha3Entries()
    expect(Graph.extend(empty, [first]).algorithm).toBe("sha3-256")
    expect(refusal(() => Graph.extend(empty, [entries[0]]))).toBe("algorithm-mismatch")
  })
})
