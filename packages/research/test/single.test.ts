import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { instructions } from "../src/agents.js"
import { Answer } from "../src/answer.js"
import { Critic } from "../src/critic.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Missing } from "../src/missing.js"
import { Single } from "../src/single.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Team } from "../src/team.js"
import { Tools } from "../src/tools.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const HARVESTS = [
  "# Harvest returns",
  "",
  "The orchard yield stood at 16.8 tonnes per hectare in 2023.",
  "",
  "The orchard yield stood at 20.1 tonnes per hectare in 1983.",
  "",
  "Pear yields stood at 9.4 tonnes per hectare in 2023.",
  "",
  "Growers welcomed the new forms.",
  "",
  "The 2023 orchard returns left out the smallest farms.",
].join("\n")
const SURVEY = "# Orchard survey\n\nIn 2023 the orchard yield was 16.8 tonnes per hectare.\n"

const RATE = "The orchard yield was 16.8 tonnes per hectare in 2023."
const LIMIT = "This rests on one source."

const before = process.env[Switches.VARIABLE]
const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  if (before === undefined) delete process.env[Switches.VARIABLE]
  else process.env[Switches.VARIABLE] = before
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session: string, run = "none", agent = "reader"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: agent } },
  ...(agent === "critic" ? { skills: sources("critic") } : {}),
})

/** A run that asks for one year's yield, over a source that states it and other things near it. */
async function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-single-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const add = async (name: string, text: string) => {
    const file = path.join(directory, name)
    fs.writeFileSync(file, text)
    const added = await Add.add(store, { file }, { ...call("session-reader"), allow: () => false })
    return Find.outline(store, added.source).short
  }
  const harvests = await add("harvests.md", HARVESTS)
  const survey = await add("survey.md", SURVEY)
  const { run } = Evidence.protocol(store, call("session-lead"), {
    question: "How large is the orchard yield?",
    scope: { in: ["orchards"], out: [] },
    subquestions: [{ id: "yield", text: "What was the orchard yield in 2023?" }],
    criteria: [],
    plan: "Read the returns.",
    effort: "standard",
  })
  const quote = (address: string, agent = "reader") =>
    Evidence.quote(store, call(`session-${agent}`, run, agent), { address }).fragment
  const claim = (text: string, ...addresses: string[]) =>
    Evidence.claim(store, call("session-reader", run), {
      text,
      subquestion: "yield",
      evidence: addresses.map((address) => ({ fragment: quote(address), role: "supports" as const })),
    }).claim
  /** The critic's verdict on every claim there is, with those it finds to answer the sub-question. */
  const judge = (answers: readonly string[] | undefined, verdict: "enough" | "thin" = "thin") =>
    Evidence.thin(store, call("session-critic", run, "critic"), {
      subquestion: "yield",
      claims: Integrity.thinGroups(store.graph(), run)[0]!.claims.map((item) => item.objectId),
      verdict,
      reason: "Only one source reports it",
      ...(answers === undefined ? {} : { answers }),
    })
  const dispute = (id: string, role: "challenges" | "qualifies") =>
    Evidence.dispute(store, call("session-critic", run, "critic"), {
      claim: id,
      fragment: quote(`${harvests}:1/p5/s1`, "critic"),
      role,
      note: "The returns leave out the smallest farms.",
      part: "16.8 tonnes per hectare",
    })
  const compose = (
    sentences: readonly Evidence.Sentence[],
    leave_out?: readonly { claim: string; reason: string }[],
    usage?: Evidence.RunUsage,
  ) =>
    Evidence.answer(
      store,
      call("session-writer", run, "writer"),
      { sentences, ...(leave_out === undefined ? {} : { leave_out }) },
      usage,
    )
  const facts = () => Single.usable(store, store.graph(), run)
  const checks = () =>
    store
      .graph()
      .inRun(run)
      .flatMap(({ revision }) =>
        revision.kind === "artifact" && revision.body.transformation === Single.TRANSFORMATION
          ? [
              JSON.parse(
                new TextDecoder().decode(store.readBlob(revision.body.output.digest as never)),
              ) as Single.Output,
            ]
          : [],
      )
  return { store, run, harvests, survey, claim, judge, dispute, compose, facts, checks }
}

const replays = async (store: Store.Store, run: string) =>
  expect(await Evidence.check(store, run)).toMatchObject({ replay: { ok: true, mismatches: 0, unverifiable: 0 } })

const refused = (compose: () => unknown) => {
  try {
    compose()
  } catch (error) {
    return (error as Error).message
  }
  throw new Error("the draft was not refused")
}

describe("one good source", () => {
  test("is stated with its limit although the critic judged the evidence thin", async () => {
    const { store, run, harvests, claim, judge, compose, checks } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    // No gap is owed for it, and nothing about it is open.
    expect(Evidence.status(store.graph(), run).open.filter((item) => item.detail.includes("thin"))).toEqual([])
    const answered = compose([{ text: RATE, claim: rate }])
    expect(answered.markdown).toContain(`${RATE} ${LIMIT} [1, quoted]`)
    // The verdict stays in view as a disclosure, not as a failed check.
    expect(answered.markdown).toContain("The critic judged the evidence on sub-question yield thin")
    expect(answered.markdown).toContain("✓ Evidence")
    expect(checks()).toMatchObject([
      { facts: [{ sources: 1, limit: LIMIT }], findings: [], excused: ["subquestion:yield"] },
    ])
    expect(Answer.render(store, answered.answer, "markdown")).toContain(`${RATE} ${LIMIT} [1, quoted]`)
    expect(Answer.render(store, answered.answer, "html")).toContain(`${RATE} ${LIMIT}</span>`)
    expect(Answer.sentencesOf(store, Answer.latest(store.graph(), run)!)).toMatchObject([{ text: RATE, limit: LIMIT }])
    await replays(store, run)
  })

  test("left out is sent back twice, then the answer is let through and lists it", async () => {
    const { store, run, harvests, claim, judge, compose, checks } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const draft = () => compose([{ text: "Yields differ between farms." }], [{ claim: rate, reason: "one source" }])
    const message = refused(draft)
    expect(message).toStartWith(Single.REFUSED)
    expect(message).toContain(`${rate}: ${RATE} Here no sentence rests on it.`)
    expect(refused(draft)).toStartWith(Single.REFUSED)
    const answered = draft()
    expect(answered.markdown).toContain(`## Quoted but not stated\n\n- ${RATE} ${LIMIT}`)
    expect(answered.markdown).not.toContain("Found but not used")
    expect(answered.markdown).toContain("1 place in this answer withholds a fact the library states")
    expect(Answer.render(store, answered.answer, "html")).toContain("Quoted but not stated")
    expect(checks().map((check) => check.findings[0]!.status)).toEqual(["refused", "refused", "unresolved"])
    await replays(store, run)
  })

  test("called not established on its own sentence is sent back, and marked if it comes back", async () => {
    const { store, run, harvests, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const draft = () =>
      compose([{ text: "The 2023 orchard yield of 16.8 tonnes has not been established.", claim: rate }])
    expect(refused(draft)).toContain('sentence 1 says it is not ("has not been established …")')
    refused(draft)
    expect(draft().markdown).toContain("**withholds a fact that a quote in the library states**")
    await replays(store, run)
  })

  test("cited without its figure is sent back", async () => {
    const { harvests, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    expect(refused(() => compose([{ text: "The returns cover the orchard yield in 2023.", claim: rate }]))).toContain(
      "sentence 1 rests on it and gives none of its figures",
    )
  })

  test("a figure written another way or rounded is given, and version 1 still replays as it ran", async () => {
    const { store, run, harvests, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const text = "The orchard yield was about 17 tonnes per hectare in 2023."
    expect(compose([{ text, claim: rate }]).markdown).toContain(LIMIT)
    await replays(store, run)
    const graph = store.graph()
    const step = graph
      .inRun(run)
      .flatMap(({ revision }) => (revision.kind === "receipt" ? [revision.body.step] : []))
      .findLast((item) => item.kind === "tool" && item.tool === Single.TOOL)
    if (step?.kind !== "tool") throw new Error("no receipt")
    expect(step.version).toBe("2")
    const input = store.readBlob(step.input.digest as Parameters<typeof store.readBlob>[0])
    const found = (version: string) =>
      (
        JSON.parse(new TextDecoder().decode(Single.rerun(store)(Single.TOOL, version, input)!)) as Single.Output
      ).findings.map((item) => item.how)
    expect([found("1"), found("2")]).toEqual([["no figure"], []])
    expect(Single.rerun(store)(Single.TOOL, "3", input)).toBeUndefined()
  })

  test("called missing elsewhere is sent back, but another fact that is missing is not", async () => {
    process.env[Switches.VARIABLE] = "missing-claims"
    const { harvests, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const stated = { text: RATE, claim: rate }
    expect(refused(() => compose([stated, { text: "No source gives the orchard yield in 2023." }]))).toContain(
      "sentence 2 calls it missing",
    )
    for (const text of ["No source gives the orchard yield in 2021.", "No source gives the plum yield in 2023."])
      expect(compose([stated, { text }]).markdown).toContain(LIMIT)
  })

  test("called missing by a recorded gap is sent back, and the gap says where the fact is", async () => {
    const { store, run, harvests, survey, claim, judge, compose } = await project()
    const input = {
      subquestion: "yield",
      missing: "The orchard yield in 2023.",
      close: "Add the returns.",
      searched: [],
      wordings: ["orchard yield", "tonnes per hectare"],
      when_where: ["2023"],
      dismissed: [harvests, survey].map((source) => ({ source, reason: "other period" as const })),
    }
    const gap = Evidence.gap(store, call("session-reader", run), input, true)
    if (!("gap" in gap) || gap.gap === undefined) throw new Error("the gap was not recorded")
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const stated = { text: RATE, claim: rate }
    expect(refused(() => compose([stated, { text: "x", gap: gap.gap! }]))).toContain("sentence 2 calls it missing")
    expect(compose([stated]).markdown).toMatch(/Not checked: orchard yield, 2023\. .*Claim 1 in the answer states it\./)
    await replays(store, run)
  })

  test("may be left out for another claim that says the same, when the reason names it", async () => {
    const { harvests, survey, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    const same = claim("In 2023 the orchard yield was 16.8 tonnes per hectare.", `${survey}:1/p1/s1`)
    judge([rate, same])
    const draft = [{ text: RATE, claim: rate }]
    expect(refused(() => compose(draft, [{ claim: same, reason: "it says the same" }]))).toContain(same)
    expect(compose(draft, [{ claim: same, reason: `${rate} says the same` }]).markdown).toContain(LIMIT)
  })

  test("is stated when a quote only qualifies it, and the answer says that and shows the quote", async () => {
    for (const late of [false, true]) {
      const { store, run, harvests, claim, judge, dispute, compose, facts } = await project()
      const rate = claim(RATE, `${harvests}:1/p1/s1`)
      if (!late) dispute(rate, "qualifies")
      judge([rate])
      if (late) dispute(rate, "qualifies")
      const limit = `${LIMIT} Another quote narrows it; see its note.`
      expect(facts()).toMatchObject([{ narrowed: true, limit }])
      expect(Team.brief(store.graph(), run, rate, [], facts())).toContain("Say in the sentence how the quote")
      // Withholding it is refused like any other such fact.
      expect(refused(() => compose([{ text: "Yields differ between farms." }]))).toStartWith(Single.REFUSED)
      const { markdown } = compose([{ text: RATE, claim: rate }])
      expect(markdown).toContain(`${RATE} ${limit} [1, quoted`)
      expect(markdown).toContain("> The 2023 orchard returns left out the smallest farms.")
      expect(markdown).toContain("Narrows the claim (the part “16.8 tonnes per hectare”)")
      await replays(store, run)
    }
  })

  test("is not called one source when its claim quotes two", async () => {
    const { harvests, survey, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`, `${survey}:1/p1/s1`)
    judge([rate])
    const { markdown } = compose([{ text: RATE, claim: rate }])
    expect(markdown).toContain(`${RATE} The critic judged the evidence for this thin. [1, quoted]`)
  })

  test("carries no limit when the critic judged the evidence enough", async () => {
    const { harvests, claim, judge, compose, checks } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate], "enough")
    expect(compose([{ text: RATE, claim: rate }]).markdown).not.toContain(LIMIT)
    expect(checks()).toEqual([])
  })

  test("reaches the writer's brief with its limit", async () => {
    const { store, run, harvests, claim, judge, facts } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    expect(Team.brief(store.graph(), run, rate, [], facts())).toContain(`- ${rate} (yield): "${LIMIT}"`)
  })

  test("is refused once at most past the wrap-up, and never when no room is left to rewrite", async () => {
    const { harvests, claim, judge, store, run } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    const check = (over: boolean, last: boolean) =>
      Single.record(store, call("session-writer", run, "writer"), {
        run,
        asOfSeq: store.graph().lastSeq,
        sentences: [{ text: "Yields differ.", claim: "none", gap: "none" }],
        leftOut: [],
        over,
        last,
        critic: Critic.pin(store.algorithm).digest,
      })!.output.findings[0]!.status
    expect(check(false, true)).toBe("unresolved")
    expect(check(true, false)).toBe("refused")
    expect(check(true, false)).toBe("unresolved")
    expect(check(false, false)).toBe("refused")
    expect(check(false, false)).toBe("unresolved")
  })
})

describe("today's treatment stays", () => {
  test("for a quote off the topic, which the critic does not name", async () => {
    const { store, run, harvests, claim, judge, compose, facts, checks } = await project()
    const aside = claim("Growers welcomed the new forms.", `${harvests}:1/p4/s1`)
    judge([])
    expect(facts()).toEqual([])
    const message = refused(() => compose([{ text: "Growers welcomed the new forms.", claim: aside }]))
    expect(message).toContain("the critic judged the evidence on sub-question yield thin")
    expect(message).not.toContain(Single.REFUSED)
    expect(checks()).toEqual([])
    expect(Evidence.status(store.graph(), run).open.some((item) => item.detail.includes("thin"))).toBe(true)
  })

  test("for a quote about another year, even when the critic names it", async () => {
    const { harvests, claim, judge, compose, facts } = await project()
    const text = "The orchard yield was 20.1 tonnes per hectare in 1983."
    const old = claim(text, `${harvests}:1/p2/s1`)
    judge([old])
    expect(facts()).toEqual([])
    expect(refused(() => compose([{ text, claim: old }]))).toContain("judged the evidence on sub-question yield thin")
  })

  test("for a quote about another group, which the critic does not name", async () => {
    const { harvests, claim, judge, compose, facts } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    const text = "Pear yields were 9.4 tonnes per hectare in 2023."
    const pears = claim(text, `${harvests}:1/p3/s1`)
    judge([rate])
    expect(facts().map((fact) => fact.claim.objectId)).toEqual([rate])
    const message = refused(() =>
      compose([
        { text: RATE, claim: rate },
        { text, claim: pears },
      ]),
    )
    expect(message).toContain("judged the evidence on sub-question yield thin")
    expect(message).toContain(`the draft may state ${rate} on thin evidence, but not ${pears}`)
    expect(compose([{ text: RATE, claim: rate }], [{ claim: pears, reason: "other crop" }]).markdown).toContain(LIMIT)
  })

  test("for a claim a quote challenges, also when another only qualifies it", async () => {
    for (const roles of [["challenges"], ["qualifies", "challenges"], ["challenges", "qualifies"]] as const) {
      const { store, run, harvests, claim, judge, dispute, compose, facts } = await project()
      const rate = claim(RATE, `${harvests}:1/p1/s1`)
      judge([rate])
      expect(facts()).toHaveLength(1)
      for (const role of roles) dispute(rate, role)
      expect(facts()).toEqual([])
      expect(refused(() => compose([{ text: RATE, claim: rate }]))).toContain(
        "judged the evidence on sub-question yield thin",
      )
      await replays(store, run)
    }
  })

  test("for a claim a quote qualifies that the critic did not name", async () => {
    const { harvests, claim, judge, dispute, compose, facts } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    dispute(rate, "qualifies")
    judge([])
    expect(facts()).toEqual([])
    const message = refused(() => compose([{ text: RATE, claim: rate }]))
    expect(message).toContain("judged the evidence on sub-question yield thin")
    expect(message).not.toContain(Single.REFUSED)
  })

  test("for a sub-question with no claim: its gap is reported as missing", async () => {
    const { store, run, compose, facts, checks } = await project()
    const gap = Evidence.gap(
      store,
      call("session-reader", run),
      {
        subquestion: "yield",
        missing: "Zebra keeping.",
        close: "Add a source.",
        searched: [],
        wordings: ["zebra husbandry", "keeping zebras"],
      },
      true,
    )
    if (!("gap" in gap) || gap.gap === undefined) throw new Error("the gap was not recorded")
    expect(facts()).toEqual([])
    expect(compose([{ text: "x", gap: gap.gap }]).markdown).toContain("Not found: zebra husbandry.")
    expect(checks()).toEqual([])
  })

  test("when the critic was not asked which claims answer, or its word is older than the claim's evidence", async () => {
    const { harvests, claim, judge, compose, facts } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge(undefined)
    expect(facts()).toEqual([])
    expect(refused(() => compose([{ text: RATE, claim: rate }]))).toContain("thin")
    judge([rate])
    expect(facts()).toHaveLength(1)
    // A claim added since leaves the sub-question unjudged, as before.
    claim("Pear yields were 9.4 tonnes per hectare in 2023.", `${harvests}:1/p3/s1`)
    expect(facts()).toEqual([])
    expect(refused(() => compose([{ text: RATE, claim: rate }]))).toContain("has not judged")
  })

  test("the critic may only name claims it judges", async () => {
    const { harvests, claim, judge } = await project()
    claim(RATE, `${harvests}:1/p1/s1`)
    expect(() => judge(["claim-0"])).toThrow("answers names claim-0")
  })
})

describe("the switch", () => {
  test("off, a thin verdict blocks as it did, whatever the critic named; and each check works without the other", async () => {
    for (const off of ["single-source", "single-source,missing-claims"]) {
      process.env[Switches.VARIABLE] = off
      const { harvests, claim, judge, compose, checks } = await project()
      const rate = claim(RATE, `${harvests}:1/p1/s1`)
      judge([rate])
      const message = refused(() => compose([{ text: RATE, claim: rate }]))
      expect(message).toContain("judged the evidence on sub-question yield thin")
      expect(message).not.toContain(Single.REFUSED)
      expect(checks()).toEqual([])
    }
    process.env[Switches.VARIABLE] = "missing-claims"
    const { store, run, harvests, claim, judge, compose } = await project()
    const rate = claim(RATE, `${harvests}:1/p1/s1`)
    judge([rate])
    expect(refused(() => compose([{ text: "The orchard yield could not be determined." }]))).toStartWith(Single.REFUSED)
    expect(compose([{ text: RATE, claim: rate }]).markdown).toContain(LIMIT)
    await replays(store, run)
  })

  test("each prompt that changes says so only when it is on", () => {
    const texts = () =>
      (["research", "critic", "writer"] as const).map((agent) => instructions(agent, "full").toLowerCase())
    for (const text of texts()) expect(text).toContain("one source")
    process.env[Switches.VARIABLE] = "single-source"
    for (const text of texts()) expect(text).not.toContain("one source")
  })
})

test("words that deny a fact are told from words that limit it", () => {
  for (const text of [
    "The 2023 yield is not established.",
    "The evidence does not establish the 2023 yield.",
    "The yield cannot be stated.",
    "The evidence is too thin to give a yield.",
    "The 2023 yield remains unknown.",
    "There is no reliable estimate of the yield.",
    "No source gives the 2023 yield.",
  ])
    expect([text, Single.withheld(text) !== undefined]).toEqual([text, true])
  for (const text of [
    RATE,
    "Only one source reports the yield, 16.8 tonnes.",
    "The yield was 16.8 tonnes, which has not been confirmed by a second source.",
    "One survey put it at 16.8 tonnes; that survey does not by itself establish a trend.",
    "Frost did not reduce the yield.",
    "The evidence for a yield of 16.8 tonnes is thin.",
  ])
    expect([text, Single.withheld(text)]).toEqual([text, undefined])
  expect(Missing.REFUSED).not.toBe(Single.REFUSED)
})
