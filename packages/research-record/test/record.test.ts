import { describe, expect, test } from "bun:test"
import { Canonical, ContractError, Graph, Ref, ResearchRecord, Tier } from "../src/index"

const file: { projectId: string; revisions: { name: string; seq: number; revision: ResearchRecord.Revision }[] } =
  await Bun.file(new URL("./vectors/revisions.json", import.meta.url)).json()

const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof ContractError) return error.code
    throw error
  }
  return "ok"
}
/** The code and message of a refusal, so two ways of building a graph can be compared error for error. */
const outcome = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof ContractError) return `${error.code}: ${error.message}`
    throw error
  }
  return "ok"
}
const named = (name: string) => file.revisions.find((entry) => entry.name === name)!.revision
const preimage = (name: string) => {
  const { revisionId: _, ...rest } = named(name)
  return rest as Record<string, unknown> & { body: Record<string, unknown> }
}
const withBody = (name: string, body: Record<string, unknown>) => ({
  ...preimage(name),
  body: { ...preimage(name).body, ...body },
})

describe("three voices", () => {
  test("only judgment holds an agent's assessment, only decision a ruling, and program kinds only the program", () => {
    expect(ResearchRecord.Writers.judgment).toEqual(["agent"])
    expect(ResearchRecord.Writers.decision).toEqual(["researcher"])
    ResearchRecord.Kinds.filter((kind) =>
      (ResearchRecord.Writers[kind] as readonly string[]).includes("program"),
    ).forEach((kind) => expect(ResearchRecord.Writers[kind]).toEqual(["program"]))
  })

  test.each([
    ["an agent's decision", "decision adoption", { voice: "agent", id: "reader" }],
    ["the program's judgment", "judgment support", { voice: "program", id: "research" }],
    ["an agent's source", "source", { voice: "agent", id: "reader" }],
    ["an agent's fragment", "fragment", { voice: "agent", id: "reader" }],
    ["the program's claim", "claim", { voice: "program", id: "research" }],
  ])("refuses %s", (_, name, author) => {
    expect(refusal(() => ResearchRecord.create({ ...preimage(name), author }))).toBe("invalid-author")
  })

  test("no kind stores a tier", () => {
    const fields = (value: unknown): string[] =>
      Canonical.isPlainObject(value)
        ? Object.entries(value).flatMap(([key, item]) => [key, ...fields(item)])
        : Array.isArray(value)
          ? value.flatMap(fields)
          : []
    expect(file.revisions.flatMap((entry) => fields(entry.revision)).filter((field) => field === "tier")).toEqual([])
  })
})

describe("the parser refuses", () => {
  test.each([
    ["an unknown envelope field", { ...preimage("claim"), extra: 1 }, "invalid-record"],
    ["an unknown body field", withBody("claim", { tier: "adopted" }), "invalid-record"],
    ["a missing body field", { ...preimage("claim"), body: { text: "x", scope: "" } }, "invalid-record"],
    ["an unknown kind", { ...preimage("claim"), kind: "statement", schema: "statement@1" }, "invalid-record"],
    ["a later schema", { ...preimage("claim"), schema: "claim@2" }, "unsupported-schema"],
    [
      "a ref to latest",
      withBody("evidence", { claim: { ...Ref.parse(preimage("evidence").body.claim), revisionId: "latest" } }),
      "invalid-record",
    ],
    [
      "a ref into another project",
      withBody("evidence", { claim: { ...Ref.parse(preimage("evidence").body.claim), projectId: "project-2" } }),
      "cross-project-ref",
    ],
    ["a parent of another object", { ...preimage("fragment refound"), objectId: "fragment-2" }, "invalid-history"],
    ["a blank claim", withBody("claim", { text: " " }), "invalid-record"],
    [
      "a non-integer offset",
      withBody("fragment", { selector: { profile: "utf8-bytes@1", start: 0.5, end: 34, quote: "x" } }),
      "invalid-record",
    ],
    [
      "a quote whose byte length is not its span",
      withBody("fragment", { selector: { profile: "utf8-bytes@1", start: 0, end: 3, quote: "ab" } }),
      "invalid-record",
    ],
    [
      "an empty span",
      withBody("fragment", { selector: { profile: "utf8-bytes@1", start: 3, end: 3, quote: "" } }),
      "invalid-record",
    ],
    [
      "a local time",
      withBody("copy", { retrieved: { from: "file", at: "2026-11-15T10:02:00+01:00" } }),
      "invalid-record",
    ],
    [
      "a non-I-JSON value",
      withBody("source", {
        fields: { title: { value: Number.NaN, origin: { by: "file", copy: Canonical.digest(1) } } },
      }),
      "non-finite-number",
    ],
  ])("%s", (_, input, code) => {
    expect(refusal(() => ResearchRecord.create(input))).toBe(code)
  })

  test("a gap without its searches", () => {
    expect(refusal(() => ResearchRecord.create(withBody("judgment gap", { searched: [] })))).toBe("invalid-record")
  })

  test("unsorted or repeated pins and refs", () => {
    const receipt = preimage("receipt add").body as { written: Ref.Exact[] }
    expect(
      refusal(() => ResearchRecord.create(withBody("receipt add", { written: receipt.written.toReversed() }))),
    ).toBe("invalid-record")
    expect(
      refusal(() =>
        ResearchRecord.create(withBody("receipt add", { written: [receipt.written[0], receipt.written[0]] })),
      ),
    ).toBe("invalid-record")
    const pin = { id: "b", version: "1", digest: Canonical.digest("b") }
    expect(refusal(() => ResearchRecord.create(withBody("receipt add", { lenses: [pin, { ...pin, id: "a" }] })))).toBe(
      "invalid-record",
    )
  })

  test("read spans out of order, and an insertion outside them", () => {
    const cited = (preimage("evidence").body.basis as { cited: Record<string, unknown>[] }).cited[0]
    const evidence = (patch: Record<string, unknown>) =>
      withBody("evidence", { basis: { kind: "quote", cited: [{ ...cited, ...patch }] } })
    expect(
      refusal(() =>
        ResearchRecord.create(
          evidence({
            read: [
              { start: 19, end: 34 },
              { start: 0, end: 13 },
            ],
          }),
        ),
      ),
    ).toBe("invalid-record")
    expect(
      refusal(() =>
        ResearchRecord.create(
          evidence({
            read: [
              { start: 0, end: 13 },
              { start: 10, end: 34 },
            ],
          }),
        ),
      ),
    ).toBe("invalid-record")
    expect(refusal(() => ResearchRecord.create(evidence({ insertions: [{ at: 15, text: "x" }] })))).toBe(
      "invalid-record",
    )
  })

  test("a decision whose object id is not derived from its subject", () => {
    expect(refusal(() => ResearchRecord.create({ ...preimage("decision adoption"), objectId: "decision-1" }))).toBe(
      "invalid-record",
    )
  })

  test("repeated sub-question ids", () => {
    expect(
      refusal(() =>
        ResearchRecord.create(
          withBody("protocol", {
            subquestions: [
              { id: "a", text: "x" },
              { id: "a", text: "y" },
            ],
          }),
        ),
      ),
    ).toBe("invalid-record")
  })
})

describe("the graph refuses", () => {
  const entries = file.revisions.map((entry) => ({ seq: entry.seq, revision: ResearchRecord.parse(entry.revision) }))
  const without = (name: string) => entries.filter((entry) => entry.revision.revisionId !== named(name).revisionId)
  const replacing = (name: string, input: unknown, seq?: number) =>
    entries.map((entry) =>
      entry.revision.revisionId === named(name).revisionId
        ? { seq: seq ?? entry.seq, revision: ResearchRecord.create(input) }
        : entry,
    )
  // Every refusal here is also checked through `extend`: adding the later commits to a graph already built from the
  // earlier ones refuses with the same error as building the whole list, at every commit where the earlier part holds.
  const build = (list: typeof entries) => {
    const whole = outcome(() => Graph.make(file.projectId, list))
    const extended = [...new Set(list.map((entry) => entry.seq))].flatMap((seq) => {
      const before = list.filter((entry) => entry.seq < seq)
      if (outcome(() => Graph.make(file.projectId, before)) !== "ok") return []
      const graph = Graph.make(file.projectId, before)
      return [
        outcome(() =>
          Graph.extend(
            graph,
            list.filter((entry) => entry.seq >= seq),
          ),
        ),
      ]
    })
    expect(extended.length).toBeGreaterThan(0)
    expect(extended).toEqual(extended.map(() => whole))
    return refusal(() => Graph.make(file.projectId, list))
  }

  test("the vector project as it is", () => {
    expect(build(entries)).toBe("ok")
  })

  test("a ref to a revision it does not hold", () => {
    expect(build(without("claim"))).toBe("dangling-ref")
  })

  test("a ref of the wrong kind", () => {
    expect(build(replacing("evidence", withBody("evidence", { claim: ResearchRecord.refOf(named("protocol")) })))).toBe(
      "wrong-kind",
    )
  })

  test("a ref to a later commit", () => {
    expect(
      build(
        entries.map((entry) =>
          entry.revision.revisionId === named("protocol").revisionId ? { ...entry, seq: 5 } : entry,
        ),
      ),
    ).toBe("invalid-history")
  })

  test("a revision accepted twice", () => {
    expect(build([...entries, entries[0]])).toBe("invalid-history")
  })

  test("a second first revision of one object", () => {
    expect(build(replacing("fragment refound", { ...preimage("fragment refound"), parent: "none" }))).toBe(
      "invalid-history",
    )
  })

  test("a receipt naming a revision from another commit", () => {
    expect(
      build(
        entries.map((entry) =>
          entry.revision.revisionId === named("receipt add").revisionId ? { ...entry, seq: 3 } : entry,
        ),
      ),
    ).toBe("invalid-record")
  })

  test("a claim addressing a sub-question its protocol lacks", () => {
    const claim = preimage("claim").body.addresses as Record<string, unknown>
    expect(
      refusal(() => ResearchRecord.create(withBody("claim", { addresses: { ...claim, subquestion: "sq-9" } }))),
    ).toBe("ok")
    const list = replacing("claim", withBody("claim", { addresses: { ...claim, subquestion: "sq-9" } }))
    expect(build(list)).toBe("invalid-record")
  })

  test("a ruling on something that is not a challenge", () => {
    const body = {
      ...(preimage("decision challenge ruling").body as ResearchRecord.Body<"decision">),
      challenge: ResearchRecord.refOf(named("judgment support")),
    }
    const input = { ...preimage("decision challenge ruling"), objectId: ResearchRecord.decisionObjectId(body), body }
    expect(build([...entries, { seq: 11, revision: ResearchRecord.create(input) }])).toBe("invalid-record")
  })

  test("a snapshot whose basis is not what claim-basis computes", () => {
    const snapshot = preimage("snapshot").body as ResearchRecord.Body<"snapshot">
    expect(
      build(replacing("snapshot", withBody("snapshot", { members: { ...snapshot.members, closureCount: 1 } }))),
    ).toBe("invalid-record")
  })
})

describe("extending a graph", () => {
  const entries = file.revisions.map((entry) => ({ seq: entry.seq, revision: ResearchRecord.parse(entry.revision) }))
  const whole = Graph.make(file.projectId, entries)
  const lastSeq = whole.lastSeq

  test.each(Array.from({ length: lastSeq + 1 }, (_, seq) => seq))("after commit %i is the graph built whole", (seq) => {
    const before = Graph.make(
      file.projectId,
      entries.filter((entry) => entry.seq <= seq),
    )
    const extended = Graph.extend(
      before,
      entries.filter((entry) => entry.seq > seq),
    )
    expect(extended.entries).toEqual(whole.entries)
    expect(extended.lastSeq).toBe(lastSeq)
    expect(extended.heads(lastSeq)).toEqual(whole.heads(lastSeq))
    entries.forEach((entry) => expect(extended.entry(ResearchRecord.refOf(entry.revision))).toBe(entry))
  })

  test("leaves the graph it extends as it was", () => {
    const before = Graph.make(
      file.projectId,
      entries.filter((entry) => entry.seq < lastSeq),
    )
    const added = entries.filter((entry) => entry.seq === lastSeq)
    const length = before.entries.length
    Graph.extend(before, added)
    expect(before.entries.length).toBe(length)
    expect(before.lastSeq).toBe(lastSeq - 1)
    expect(refusal(() => before.entry(ResearchRecord.refOf(added[0].revision)))).toBe("dangling-ref")
    expect(refusal(() => Graph.extend(before, added))).toBe("ok")
  })

  test("adding to a commit it already holds checks the whole history again", () => {
    const before = Graph.make(
      file.projectId,
      entries.filter((entry) => entry.seq < lastSeq),
    )
    const late = entries.filter((entry) => entry.seq === lastSeq).map((entry) => ({ ...entry, seq: lastSeq - 1 }))
    expect(outcome(() => Graph.extend(before, late))).toBe(
      outcome(() => Graph.make(file.projectId, [...before.entries, ...late])),
    )
  })
})

describe("the graph's indexes", () => {
  const entries = file.revisions.map((entry) => ({ seq: entry.seq, revision: ResearchRecord.parse(entry.revision) }))
  const seqs = [...new Set(entries.map((entry) => entry.seq))].toSorted((a, b) => a - b)

  /** Each lookup, against the same question asked of the graph's entries one by one. */
  const agrees = (graph: Graph.Graph) => {
    const own = graph.entries
    const objects = [...new Set(entries.map((entry) => entry.revision.objectId))]
    objects.forEach((objectId) => {
      expect(graph.latest(objectId)).toBe(own.findLast((entry) => entry.revision.objectId === objectId))
      expect(graph.referrers(objectId)).toEqual(
        own.filter((entry) =>
          ResearchRecord.refs(entry.revision).some((dependency) => dependency.ref.objectId === objectId),
        ),
      )
    })
    ResearchRecord.Kinds.forEach((kind) =>
      expect(graph.ofKind(kind)).toEqual(own.filter((entry) => entry.revision.kind === kind)),
    )
    const contexts = entries.flatMap((entry) => (entry.revision.context === "none" ? [] : [entry.revision.context]))
    new Set(contexts.map((context) => context.session)).forEach((session) =>
      expect(graph.inSession(session)).toEqual(
        own.filter((entry) => entry.revision.context !== "none" && entry.revision.context.session === session),
      ),
    )
    new Set(contexts.map((context) => context.run)).forEach((run) =>
      expect(graph.inRun(run)).toEqual(
        own.filter((entry) => entry.revision.context !== "none" && entry.revision.context.run === run),
      ),
    )
    entries.forEach((entry) => {
      const ref = ResearchRecord.refOf(entry.revision)
      expect(graph.writers(ref)).toEqual(
        own.filter(
          (item) =>
            item.revision.kind === "receipt" && item.revision.body.written.some((written) => Ref.equals(written, ref)),
        ),
      )
      const held = own.includes(entry)
      expect(graph.isHead(entry)).toBe(held && graph.heads(graph.lastSeq).includes(entry))
      expect(refusal(() => graph.get(ref))).toBe(held ? "ok" : "dangling-ref")
    })
  }

  test("answer as a scan of the entries would, for the newest graph and for every earlier one in its line", () => {
    const line = seqs.reduce<Graph.Graph[]>((graphs, seq) => {
      const added = entries.filter((entry) => entry.seq === seq)
      const last = graphs.at(-1)
      return [...graphs, last === undefined ? Graph.make(file.projectId, added) : Graph.extend(last, added)]
    }, [])
    expect(line.length).toBeGreaterThan(3)
    line.forEach(agrees)
    expect(line.at(-1)!.entries).toEqual(Graph.make(file.projectId, entries).entries)
  })

  test("give the heads that refer to an object at every fence, as the heads at that fence would", () => {
    const graph = Graph.make(file.projectId, entries)
    const objects = [...new Set(entries.map((entry) => entry.revision.objectId))]
    ;[0, ...seqs].forEach((fence) => {
      const heads = graph.heads(fence)
      objects.forEach((objectId) => {
        expect(graph.latest(objectId, fence)).toBe(heads.find((entry) => entry.revision.objectId === objectId))
        expect(Tier.referring(graph, objectId, fence)).toEqual(
          heads
            .filter((entry) =>
              ResearchRecord.refs(entry.revision).some((dependency) => dependency.ref.objectId === objectId),
            )
            .map((entry) => entry.revision),
        )
      })
    })
  })

  test("are left as they were by a refused extension, and an earlier graph extended again starts its own line", () => {
    const half = seqs[Math.floor(seqs.length / 2)]
    const graph = Graph.make(
      file.projectId,
      entries.filter((entry) => entry.seq <= half),
    )
    const rest = entries.filter((entry) => entry.seq > half)
    // The later commits with one revision accepted twice: refused after the earlier ones were already checked.
    const doubled = [...rest, { seq: rest.at(-1)!.seq + 1, revision: rest[0].revision }]
    expect(refusal(() => Graph.extend(graph, doubled))).toBe("invalid-history")
    agrees(graph)
    const whole = Graph.extend(graph, rest)
    agrees(whole)
    agrees(graph)
    // `graph` is no longer the newest of its line, so extending it again builds a separate graph.
    const again = Graph.extend(graph, rest)
    agrees(again)
    agrees(whole)
    expect(again.entries).toEqual(whole.entries)
  })
})
