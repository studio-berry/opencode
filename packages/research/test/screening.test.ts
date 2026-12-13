import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Screening } from "../src/screening.js"
import { Tools } from "../src/tools.js"
import { sources } from "../src/skills.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(60_000)

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session: string, run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "reader" } },
})
const critic = (run: string): Evidence.Call => {
  const base = call("session-critic", run)
  return {
    ...base,
    skills: sources("critic"),
    context: { ...base.context, initiator: { voice: "agent", id: "critic" } },
  }
}

const plan = {
  question: "How much did union decline contribute to wage inequality?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: ["Empirical studies of the United States", "Published after 1990"],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

const paper = (n: number) =>
  [
    `# Union study ${n}`,
    "",
    `Union density fell from 35% to 11% between 1979 and 2019, study ${n} reports.`,
    "",
    `Study ${n} used survey data from the United States.`,
  ].join("\n")

async function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-screening-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  /** Adds paper `n` in `run`; returns its short address. */
  const add = async (n: number, run = "none") => {
    const file = path.join(directory, `paper-${n}.md`)
    fs.writeFileSync(file, paper(n))
    const added = await Add.add(store, { file }, { ...call("session-reader", run), allow: () => false })
    return Find.outline(store, added.source).short
  }
  return { directory, store, add }
}

/** A run with a protocol that states criteria, and `n` sources added in it. */
async function run(n: number, criteria = plan.criteria) {
  const lib = await project()
  const started = Evidence.protocol(lib.store, call("session-lead"), { ...plan, criteria })
  const shorts: string[] = []
  for (let i = 1; i <= n; i += 1) shorts.push(await lib.add(i, started.run))
  const reader = () => call("session-reader", started.run)
  const screen = (input: Screening.Input) => Screening.screen(lib.store, reader(), input)
  return { ...lib, run: started.run, shorts, reader, screen }
}

describe("screening sources against the protocol", () => {
  test("refuses before a protocol, and against a protocol that states no criteria", async () => {
    const lib = await project()
    const short = await lib.add(1)
    expect(() => Screening.screen(lib.store, call("session-reader"), { sources: [short], call: "include" })).toThrow(
      "write it with research_protocol first",
    )
    const bare = await run(1, [])
    expect(() => bare.screen({ sources: bare.shorts, call: "include" })).toThrow("states no eligibility criteria")
  })

  test("refuses a source from another run, one held before the run, an empty list and an oversized batch", async () => {
    const lib = await run(1)
    const held = await lib.add(2)
    const other = Evidence.protocol(lib.store, call("session-lead-2"), plan)
    const elsewhere = await lib.add(3, other.run)
    expect(() => lib.screen({ sources: [elsewhere], call: "include" })).toThrow("was not added in this run")
    expect(() => lib.screen({ sources: [held], call: "include" })).toThrow("was not added in this run")
    expect(() => lib.screen({ sources: ["zzzz"], call: "include" })).toThrow("no source zzzz is in the library")
    expect(() => lib.screen({ sources: [], call: "include" })).toThrow("at least one source")
    expect(() =>
      lib.screen({ sources: Array.from({ length: Screening.BATCH + 1 }, () => lib.shorts[0]), call: "include" }),
    ).toThrow(`at most ${Screening.BATCH} sources`)
    expect(() => lib.screen({ sources: lib.shorts, call: "exclude" })).toThrow("say why the sources are excluded")
    // Nothing a refusal touched reached the record.
    expect(Screening.counts(lib.store.graph(), lib.run)).toMatchObject({ added: 1, unscreened: 1 })
  })

  test("writes one judgment per source in one commit, and screening again revises it", async () => {
    const lib = await run(3)
    const before = lib.store.graph().lastSeq
    const first = lib.screen({ sources: [...lib.shorts, lib.shorts[0]], call: "include" })
    expect(first.screened).toHaveLength(3)
    expect(first.changed).toBe(3)
    const graph = lib.store.graph()
    expect(graph.lastSeq).toBe(before + 1)
    const protocol = Evidence.protocolOf(graph, lib.run)!
    const heads = Screening.judgments(graph, lib.run, protocol.objectId, graph.lastSeq)
    expect(heads.size).toBe(3)
    for (const judgment of heads.values())
      expect(judgment.body).toMatchObject({
        type: "screening",
        call: "include",
        reason: "meets the protocol's criteria",
        protocol: ResearchRecord.refOf(protocol),
      })

    // The same call again is left as it is: nothing new is written.
    expect(lib.screen({ sources: [lib.shorts[1]], call: "include" }).changed).toBe(0)

    // A changed call revises the source's judgment: the same object, its earlier call kept in its history.
    const again = lib.screen({ sources: [lib.shorts[0]], call: "exclude", reason: "A review, not an empirical study." })
    expect(again.screened[0].judgment).toBe(first.screened[0].judgment)
    const head = lib.store.graph().latest(again.screened[0].judgment)!.revision as Screening.ScreeningJudgment
    expect(head.parent).not.toBe("none")
    expect(head.body).toMatchObject({ call: "exclude", reason: "A review, not an empirical study." })
    expect(lib.store.verify().ok).toBe(true)
  })

  test("research_status counts match the judgments", async () => {
    const lib = await run(5)
    const counted = () => Evidence.status(lib.store.graph(), lib.run).screening
    expect(counted()).toEqual({ added: 5, included: 0, excluded: 0, unsure: 0, unscreened: 5 })
    lib.screen({ sources: lib.shorts.slice(0, 2), call: "include" })
    lib.screen({ sources: [lib.shorts[2]], call: "exclude", reason: "Outside the United States." })
    lib.screen({ sources: [lib.shorts[3]], call: "unsure" })
    expect(counted()).toEqual({ added: 5, included: 2, excluded: 1, unsure: 1, unscreened: 1 })
    // A revised call moves the source between counts; it is never counted twice.
    lib.screen({ sources: [lib.shorts[3]], call: "include", reason: "The full text shows US survey data." })
    expect(counted()).toEqual({ added: 5, included: 3, excluded: 1, unsure: 0, unscreened: 1 })
    expect(Screening.line(counted()!)).toBe("screening: 5 added, 3 included, 1 excluded, 0 unsure, 1 unscreened")
    // No protocol, no counts.
    expect(Evidence.status(lib.store.graph(), "none").screening).toBeUndefined()
  })
})

describe("a systematic review passes integrity only when every added source is screened", () => {
  /** A run of ten sources with one quoted claim the critic judged enough. */
  async function reviewed() {
    const lib = await run(10)
    const quoted = Evidence.quote(lib.store, lib.reader(), { address: `${lib.shorts[0]}:1/p1/s1` })
    const claimed = Evidence.claim(lib.store, lib.reader(), {
      text: "Union density fell by about two thirds.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "unions",
    })
    const group = Integrity.thinGroups(lib.store.graph(), lib.run).find((item) => item.key === "subquestion:unions")!
    Evidence.thin(lib.store, critic(lib.run), {
      subquestion: "unions",
      claims: group.claims.map((claim) => claim.objectId),
      verdict: "enough",
      reason: "The full text states the figures directly.",
    })
    const sentences = [
      { text: "We conducted a systematic review of union density." },
      { text: "Union density fell by about two thirds.", claim: claimed.claim },
    ]
    const check = (version?: Integrity.Version) => {
      const graph = lib.store.graph()
      return Integrity.check(
        lib.store,
        graph,
        {
          run: lib.run,
          asOfSeq: graph.lastSeq,
          sentences: sentences.map((item) => ({
            text: item.text,
            claim: item.claim === undefined ? "none" : ResearchRecord.refOf(graph.latest(item.claim)!.revision),
          })),
          budgetOver: false,
        },
        version,
      )
    }
    const method = (verdict: Integrity.Verdict) => verdict.checks.find((item) => item.check === "method")!
    return { ...lib, sentences, check, method }
  }

  test("fails while one source is unscreened, and passes naming every judgment once all ten are", async () => {
    const lib = await reviewed()
    lib.screen({ sources: lib.shorts.slice(0, 9), call: "include" })
    const open = lib.method(lib.check())
    expect(open.status).toBe("fail")
    expect(open.findings[0].detail).toBe(
      "the answer calls the run systematic, but 1 of the 10 sources it added were never screened against the protocol",
    )

    lib.screen({ sources: [lib.shorts[9]], call: "exclude", reason: "Not an empirical study." })
    const verdict = lib.check()
    expect(lib.method(verdict).status).toBe("pass")
    const graph = lib.store.graph()
    const judgments = [
      ...Screening.judgments(graph, lib.run, Evidence.protocolOf(graph, lib.run)!.objectId, graph.lastSeq).values(),
    ].map(ResearchRecord.refOf)
    expect(verdict.screened).toEqual([
      { sentence: 1, judgments: judgments.toSorted((a, b) => (a.objectId < b.objectId ? -1 : 1)) },
    ])
    expect(verdict.screened![0].judgments).toHaveLength(10)
    // The verdict artifact names the judgments among its inputs.
    const inputs = Integrity.inputs(verdict).map((ref) => ref.objectId)
    for (const ref of judgments) expect(inputs).toContain(ref.objectId)

    // Done when: the answer is written, with the verdict it passed among its inputs.
    const answered = Evidence.answer(lib.store, call("session-writer", lib.run), { sentences: lib.sentences })
    expect(answered.answer).toMatch(/^artifact-/)
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a source left unsure is undecided: version 8 refuses it, version 6 receipts replay as they ran", async () => {
    const lib = await reviewed()
    lib.screen({ sources: lib.shorts.slice(0, 9), call: "include" })
    lib.screen({ sources: [lib.shorts[9]], call: "unsure" })
    const open = lib.method(lib.check())
    expect(open.status).toBe("fail")
    expect(open.findings[0].detail).toContain(
      "1 of the 10 sources it added were never screened against the protocol (1 left unsure)",
    )
    const v6 = lib.check("6")
    expect(lib.method(v6).status).toBe("pass")
    expect(v6.screened).toBeUndefined()
    // Version 7 (the databases a method sentence names) does not read screening decisions either.
    const v7 = lib.check("7")
    expect(lib.method(v7).status).toBe("pass")
    expect(v7.screened).toBeUndefined()
  })

  test("version 8 refuses a systematic review that included none of its sources; version 6 passes it as it ran", async () => {
    const lib = await reviewed()
    lib.screen({ sources: lib.shorts, call: "exclude", reason: "Not an empirical study." })
    const findings = lib.method(lib.check()).findings
    expect(findings.map((item) => item.detail)).toContain(
      "the answer calls the run systematic, but screening included none of the 10 sources it added",
    )
    expect(lib.method(lib.check("6")).status).toBe("pass")
    expect(lib.method(lib.check("7")).status).toBe("pass")
  })

  test("version 8 finds a sentence resting on a source screening excluded or left unsure", async () => {
    const lib = await reviewed()
    lib.screen({ sources: lib.shorts.slice(1), call: "include" })
    lib.screen({ sources: [lib.shorts[0]], call: "exclude", reason: "Not an empirical study." })
    const excluded = lib.method(lib.check())
    expect(excluded.status).toBe("fail")
    expect(excluded.findings.filter((item) => item.sentence === 2).map((item) => item.detail)).toEqual([
      "the sentence rests on a source that screening excluded against the protocol (Not an empirical study.)",
    ])
    // The systematic sentence itself passes: every source has a decision and nine were included.
    expect(excluded.findings.some((item) => item.sentence === 1)).toBe(false)
    expect(lib.method(lib.check("6")).status).toBe("pass")

    lib.screen({ sources: [lib.shorts[0]], call: "unsure" })
    const unsure = lib.method(lib.check())
    expect(unsure.findings.find((item) => item.sentence === 2)?.detail).toBe(
      "the sentence rests on a source that screening left unsure against the protocol",
    )

    lib.screen({ sources: [lib.shorts[0]], call: "include" })
    expect(lib.method(lib.check()).status).toBe("pass")
  })
})
