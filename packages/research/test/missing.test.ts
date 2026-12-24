import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find, Sweep } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Absent } from "../src/absent.js"
import { Answer } from "../src/answer.js"
import { Contrary } from "../src/contrary.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Missing } from "../src/missing.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Tools } from "../src/tools.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const SURVEY = [
  "# Orchard survey",
  "",
  "Late frost explains little of the fall in orchard yields.",
  "",
  "In 1983 the orchard yield was 20.1 tonnes per hectare in the north.",
  "",
  "The orchard yield fell again after 1991.",
].join("\n")
const SOILS = "# Soils of the valley\n\nThe valley's soils are thin. Clay lies under most of them.\n"
const HARVESTS = "# Harvest returns\n\nThe orchard yield stood at 16.8 tonnes per hectare in 2023.\n"

const RATE = {
  subquestion: "yield",
  missing: "The orchard yield in 2023.",
  close: "Add the 2023 returns.",
  searched: [] as readonly string[],
  wordings: ["orchard yield", "tonnes per hectare"],
  when_where: ["2023"],
}
const ABSENT = { ...RATE, missing: "Zebra keeping.", wordings: ["zebra husbandry", "keeping zebras"], when_where: [] }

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

/** A run over the survey and the soils, with one judged claim on `frost` and nothing yet on `yield`. */
async function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-missing-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const add = async (name: string, text: string) => {
    const file = path.join(directory, name)
    fs.writeFileSync(file, text)
    const added = await Add.add(store, { file }, { ...call("session-reader"), allow: () => false })
    return Find.outline(store, added.source).short
  }
  const survey = await add("survey.md", SURVEY)
  const soils = await add("soils.md", SOILS)
  const protocol = Evidence.protocol(store, call("session-lead"), {
    question: "Why did orchard yields fall?",
    scope: { in: ["orchards"], out: [] },
    subquestions: [
      { id: "frost", text: "Did late frost cut yields?" },
      { id: "yield", text: "What was the yield in 2023?" },
    ],
    criteria: [],
    plan: "Read the survey.",
    effort: "standard",
  })
  const { run } = protocol
  const quote = (address: string) => Evidence.quote(store, call("session-reader", run), { address }).fragment
  const claim = (text: string, address: string, subquestion = "frost") =>
    Evidence.claim(store, call("session-reader", run), {
      text,
      subquestion,
      evidence: [{ fragment: quote(address), role: "supports" }],
    }).claim
  const frost = claim("Late frost explains little of the fall in orchard yields.", `${survey}:1/p1/s1`)
  const judge = () => {
    for (const group of Integrity.thinGroups(store.graph(), run))
      Evidence.thin(store, call("session-critic", run, "critic"), {
        subquestion: group.subquestion as string,
        claims: group.claims.map((item) => item.objectId),
        verdict: "enough",
        reason: "The survey states it directly.",
      })
  }
  judge()
  const gap = (input: Partial<Evidence.GapInput> = {}, last = false, session = "session-reader") =>
    Evidence.gap(store, call(session, run), { ...RATE, ...input }, last)
  const compose = (sentences: readonly Evidence.Sentence[], usage?: Evidence.RunUsage) =>
    Evidence.answer(store, call("session-writer", run, "writer"), { sentences }, usage)
  const receiptOf = (tool: string) =>
    store
      .graph()
      .ofKind("receipt")
      .findLast(({ revision }) => {
        const step = revision.kind === "receipt" ? revision.body.step : undefined
        return step?.kind === "tool" && step.tool === tool
      })!.revision.objectId
  const checks = () => outputs(store, run, Missing.TOOL) as readonly Missing.Output[]
  return { store, run, survey, soils, frost, add, quote, claim, judge, gap, compose, receiptOf, checks }
}

const outputs = (store: Store.Store, run: string, tool: string) =>
  store
    .graph()
    .inRun(run)
    .flatMap(({ revision }) => {
      if (revision.kind !== "receipt") return []
      const { step } = revision.body
      return step.kind === "tool" && step.tool === tool && step.output !== "none"
        ? [JSON.parse(new TextDecoder().decode(store.readBlob(step.output.digest)))]
        : []
    })

const recorded = (result: ReturnType<typeof Evidence.gap>) => {
  if (!("gap" in result) || result.gap === undefined) throw new Error("the gap was not recorded")
  return { gap: result.gap, check: result.check! }
}
const asked = (result: ReturnType<typeof Evidence.gap>) => {
  if (!("asked" in result) || result.asked === undefined) throw new Error("the gap was recorded")
  return result.asked
}

const usage = (input: number): Evidence.RunUsage => ({
  input,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  sessions: 1,
  unread: 0,
})

const replays = async (store: Store.Store, run: string) =>
  expect(await Evidence.check(store, run)).toMatchObject({
    replay: { ok: true, mismatches: 0, unverifiable: 0 },
  })

/** The answer's sentence on frost, which every draft here has. */
const FROST = "Late frost explains little of the fall in orchard yields."

describe("a gap", () => {
  test("resting on an irrelevant search is not recorded while a source comes close", async () => {
    const { store, run, survey, gap, receiptOf } = await project()
    // A search that finds nothing because it asks for something else, and the protocol's own receipt.
    const zebra = Find.grep(store, { pattern: "zebra husbandry" })
    expect(zebra.hits).toEqual([])
    const open = asked(gap({ searched: [receiptOf("research.protocol")] }))
    expect(open.map((source) => source.short)).toEqual([survey])
    expect(open[0]!.passages.map((passage) => passage.address)).toContain(`${survey}:1/p2`)
    expect(open[0]!.passages[0]!.excerpt.sentences[0]!.text).toContain("orchard yield")
    expect(Evidence.status(store.graph(), run).account.missing).toEqual(["yield"])
    await replays(store, run)
  })

  test("is recorded at once when no source holds its words, in the program's sentence", async () => {
    const { store, run, gap } = await project()
    const { check } = recorded(gap(ABSENT))
    expect(check).toMatchObject({
      status: "checked",
      settled: [],
      left: [],
      sentence: "Not found: zebra husbandry. Searched 2 of 2 readable sources; 0 passages checked.",
    })
    expect(Evidence.status(store.graph(), run).account.missing).toEqual([])
    await replays(store, run)
  })

  test("is recorded once each source that came close is dismissed, and keeps the reasons", async () => {
    const { store, run, survey, gap } = await project()
    asked(gap())
    const { check } = recorded(gap({ dismissed: [{ source: survey, reason: "other period" }] }))
    expect(check.status).toBe("checked")
    expect(check.settled).toMatchObject([{ source: survey, by: "dismissed", why: "other period" }])
    expect(check.sentence).toMatch(
      /^Not found: orchard yield, 2023\. Searched 2 of 2 readable sources; \d passages checked\.$/,
    )
    await replays(store, run)
  })

  test("does not take a dismissal of passages it has not given yet, nor one of another source", async () => {
    const { survey, soils, gap } = await project()
    asked(gap({ dismissed: [{ source: survey, reason: "not about this" }] }))
    // The passages were given above, so the second time only the answer is owed.
    const again = asked(gap({ dismissed: [{ source: soils, reason: "not about this" }] }))
    expect(again).toMatchObject([{ short: survey, passages: [] }])
  })

  test("takes a quote of a given passage in a claim as an answer, but not an older one", async () => {
    const { survey, claim, gap } = await project()
    claim("The yield was 20.1 tonnes per hectare in 1983.", `${survey}:1/p2/s1`, "yield")
    asked(gap())
    const cited = claim("In the north the 1983 yield was 20.1 tonnes per hectare.", `${survey}:1/p2/s1`, "yield")
    const { check } = recorded(gap())
    expect(check.settled).toMatchObject([{ source: survey, by: "quoted", why: cited }])
    expect(check.sentence).toContain("The closest passages of 1 source are quoted in this run's claims.")
  })

  test("whose matches are ignored is sent back twice, then recorded as not checked", async () => {
    const { store, run, survey, gap } = await project()
    asked(gap())
    asked(gap())
    const { check } = recorded(gap())
    expect(check).toMatchObject({ status: "unchecked", left: [survey] })
    expect(check.sentence).toBe(
      "Not checked: orchard yield, 2023. Passages in 1 source may bear on it and were not checked before the run ended its search.",
    )
    await replays(store, run)
  })

  test("needs two wordings that can be searched for", async () => {
    const { gap } = await project()
    for (const wordings of [[], ["orchard yield"], ["orchard yield", "Orchard  yield"], ["orchard yield", "of the"]])
      expect(() => gap({ wordings })).toThrow("at least two different wordings")
  })

  test("past the wrap-up is recorded whatever it gives, and says it was not checked", async () => {
    const { survey, gap } = await project()
    expect(recorded(gap({}, true)).check).toMatchObject({ status: "unchecked", left: [survey] })
    expect(recorded(gap({ wordings: [], missing: "Zebras." }, true)).check.sentence).toStartWith("Not found: Zebras.")
  })

  test("counts what the run was sent back for in all, and stops at the cap", async () => {
    const { store, run, survey, gap, claim } = await project()
    // Each session's gap is its own, so this is four gaps sent back twice.
    for (let index = 0; index < Missing.CAP; index += 1) asked(gap({}, false, `session-${index % 4}`))
    expect(Missing.spent(store, store.graph(), run)).toBe(Missing.CAP)
    expect(recorded(gap({}, false, "session-9")).check.status).toBe("unchecked")
    // No claim is refused either.
    claim("No source gives the recent yield.", `${survey}:1/p1/s1`)
  })
})

describe("a claim", () => {
  test("that says the library lacks something is refused once, however real its quote", async () => {
    const { store, run, survey, claim, checks } = await project()
    const absent = () => claim("No source in the library gives the 2023 yield.", `${survey}:1/p1/s1`)
    expect(absent).toThrow(/^missing-unproven: this claim says the library lacks something/)
    absent()
    expect(checks().map((check) => [check.of, check.findings[0]!.status])).toEqual([
      ["claim", "refused"],
      ["claim", "unresolved"],
    ])
    await replays(store, run)
  })

  test("on a study's own finding is left alone, and writes no check", async () => {
    const { survey, claim, checks } = await project()
    claim("The survey found no effect of soil on yields.", `${survey}:1/p1/s1`)
    expect(checks()).toEqual([])
  })
})

describe("an answer", () => {
  test("that says something is missing without a gap is refused, and passes once it names one", async () => {
    const { store, run, survey, frost, gap, compose, checks } = await project()
    asked(gap())
    const { gap: id, check } = recorded(gap({ dismissed: [{ source: survey, reason: "other period" }] }))
    const refused = () => compose([{ text: FROST, claim: frost }, { text: "No source gives the recent yield." }])
    expect(refused).toThrow(/^missing-unproven: a sentence says the library lacks something/)
    expect(refused).not.toThrow(Contrary.REFUSED)
    const answered = compose([
      { text: FROST, claim: frost },
      { text: "anything", gap: id },
    ])
    expect(answered.markdown).toContain(`${check.sentence} [gap, every source searched]`)
    expect(answered.markdown).not.toContain("anything")
    expect(answered.markdown).toContain("2 sentences: 1 quoted and 1 on what was not found.")
    expect(checks()[0]!.findings).toMatchObject([{ sentence: 2, status: "refused" }])
    // The stored answer reads the same.
    expect(Answer.render(store, answered.answer, "markdown")).toContain("[gap, every source searched]")
    const html = Answer.render(store, answered.answer, "html")
    expect(html).toContain("gap, every source searched")
    expect(html).not.toContain('sentence-unsupported" id')
    await replays(store, run)
  })

  test("lists the run's gaps with their ids when it refuses", async () => {
    const { frost, gap, compose } = await project()
    const { gap: id } = recorded(gap(ABSENT))
    expect(() => compose([{ text: "The library holds nothing on zebras.", claim: frost }])).toThrow(
      `- gap ${id}: Not found: zebra husbandry.`,
    )
  })

  test("is refused for a hedge, and with other refusals at once", async () => {
    const { frost, gap, compose } = await project()
    recorded(gap(ABSENT))
    expect(() =>
      compose([{ text: `${FROST} The 2023 yield could not be established from the sources.`, claim: frost }]),
    ).toThrow(Missing.REFUSED)
    expect(() => compose([{ text: "Frost explains 99% of it, and no source gives the rest.", claim: frost }])).toThrow(
      /invented-number[\s\S]*missing-unproven/,
    )
  })

  test("is let through and marked when the words come back, so the run ends with an answer", async () => {
    const { store, run, frost, gap, compose } = await project()
    recorded(gap(ABSENT))
    const draft = [{ text: "No source gives the recent yield.", claim: frost }]
    expect(() => compose(draft)).toThrow(Missing.REFUSED)
    const answered = compose(draft)
    expect(answered.markdown).toContain("**says something is missing, which no search of every source shows**")
    expect(answered.markdown).toContain(
      "1 sentence says something is missing without a search of every source, and is marked.",
    )
    expect(Answer.render(store, answered.answer, "html")).toContain("which no search of every source shows")
    await replays(store, run)
  })

  test("is refused for new wordings twice at most", async () => {
    const { frost, gap, compose } = await project()
    recorded(gap(ABSENT))
    const draft = (text: string) => () => compose([{ text, claim: frost }])
    expect(draft("No source gives the recent yield.")).toThrow(Missing.REFUSED)
    expect(draft("The library holds no figure for the south.")).toThrow(Missing.REFUSED)
    expect(draft("There are no data on the south.")).not.toThrow()
  })

  test("past the wrap-up is refused once, and never when a rewrite may not fit", async () => {
    const draft = (frost: string) => [
      { text: "No source gives the recent yield.", claim: frost },
      { text: "The library holds no figure for the south.", claim: frost },
    ]
    const room = await project()
    recorded(room.gap(ABSENT))
    const limits = Evidence.budget(room.store.graph(), room.run, new Date(), usage(0)).inputTokens!
    expect(() => room.compose(draft(room.frost), usage(limits.wrapUp!))).toThrow(Missing.REFUSED)
    expect(() =>
      room.compose([{ text: "There are no data on the south.", claim: room.frost }], usage(limits.wrapUp!)),
    ).not.toThrow()
    const none = await project()
    recorded(none.gap(ABSENT))
    expect(none.compose(draft(none.frost), usage(limits.limit! - 1)).markdown).toContain("2 sentences say something is")
    expect(none.checks().flatMap((check) => check.findings.map((finding) => finding.status))).toEqual([
      "unresolved",
      "unresolved",
    ])
  })

  test("says so when a source added since the gap was checked comes close", async () => {
    const { store, run, survey, frost, add, gap, compose } = await project()
    asked(gap())
    const { gap: id } = recorded(gap({ dismissed: [{ source: survey, reason: "other period" }] }))
    await add("unrelated.md", "# Weather\n\nRain fell often.\n")
    expect(Missing.states(store, store.graph(), run)).toMatchObject([{ status: "checked" }])
    const harvests = await add("harvests.md", HARVESTS)
    expect(Missing.states(store, store.graph(), run)).toMatchObject([{ status: "stale" }])
    const answered = compose([
      { text: FROST, claim: frost },
      { text: "", gap: id },
    ])
    expect(answered.markdown).toContain("Since then 1 added source came close and was not checked.")
    expect(answered.markdown).toContain("[gap, sources added since]")
    await replays(store, run)
    // Checked again, only the new source is asked about, and here it states the fact.
    const open = asked(gap({ dismissed: [{ source: survey, reason: "other period" }] }))
    expect(open.map((source) => source.short)).toEqual([harvests])
    expect(open[0]!.passages[0]!.excerpt.sentences[0]!.text).toContain("16.8 tonnes per hectare in 2023")
  })

  test("takes a gap's id given as a claim, or its sentence copied without the id, as naming the gap", async () => {
    const { frost, gap, compose } = await project()
    const { gap: id, check } = recorded(gap(ABSENT))
    const answered = compose([
      { text: FROST, claim: frost },
      { text: "Nothing on zebras.", claim: id },
      { text: check.sentence },
    ])
    expect(answered.markdown.match(/\[gap, every source searched\]/g)).toHaveLength(2)
  })

  test("refuses a sentence with both a claim and a gap, and an id that is no gap of the run", async () => {
    const { frost, gap, compose } = await project()
    const { gap: id } = recorded(gap(ABSENT))
    expect(() => compose([{ text: FROST, claim: frost, gap: id }])).toThrow("not both")
    expect(() => compose([{ text: FROST, gap: "judgment-none" }])).toThrow(`Its gaps: ${id}`)
  })

  test("writes no check when it says nothing of the kind and the run has no gap", async () => {
    const { survey, frost, claim, judge, compose, checks } = await project()
    const cited = claim("In 1983 the yield was 20.1 tonnes per hectare.", `${survey}:1/p2/s1`, "yield")
    judge()
    compose([
      { text: FROST, claim: frost },
      { text: "In 1983 the yield was 20.1 tonnes per hectare.", claim: cited },
    ])
    expect(checks()).toEqual([])
  })
})

describe("with the switch off", () => {
  test("a gap is recorded on any receipt and a statement that something is missing is written, as before", async () => {
    process.env[Switches.VARIABLE] = "missing-claims"
    const { store, run, frost, gap, compose, receiptOf } = await project()
    expect(() => gap()).toThrow("names the searches it rests on")
    const result = gap({ searched: [receiptOf("research.protocol")] })
    expect(Object.keys(result)).toEqual(["gap", "receipt"])
    const text = "No source gives the recent yield."
    expect(compose([{ text, claim: frost }]).markdown).toContain(`${text} [1, quoted]`)
    expect([...outputs(store, run, Missing.TOOL), ...outputs(store, run, Missing.SWEEP.tool)]).toEqual([])
  })
})

describe("the tool", () => {
  test("gives the passages with sentence numbers to quote by, then the gap in the program's words", async () => {
    const { store, survey, run } = await project()
    const tools = new Map<string, any>()
    const ctx = {
      location: { directory: "/unused", project: { id: "project-1" } },
      permission: {},
      session: {
        get: () => Effect.succeed({ tokens: undefined, parentID: "session-lead" }),
        hook: () => Effect.void,
        interrupt: () => Effect.void,
      },
      tool: {
        hook: () => Effect.void,
        transform: (build: (editor: unknown) => void) =>
          Effect.sync(() =>
            build({
              namespace: () => {},
              add: (tool: { name: string; options: { namespace: string } }) =>
                tools.set(`${tool.options.namespace}_${tool.name}`, tool),
            }),
          ),
      },
    }
    await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
    const use = async (name: string, input: unknown, sessionID = "session-reader") =>
      (await Effect.runPromise(
        tools
          .get(name)
          .execute(input, { sessionID, agent: "reader", id: `call-${(calls += 1)}`, messageID: "message-1" }),
      )) as { content: string; output: Record<string, unknown> }
    const open = await use("evidence_gap", RATE)
    expect(open.content).toStartWith(
      `${Missing.OPEN}. The program searched all 2 readable sources for this, and 1 source comes close.`,
    )
    expect(open.content).toContain(`<match address="${survey}:1/p2">\n[s1] In 1983 the orchard yield was 20.1`)
    expect(open.output.gap).toBeUndefined()
    expect(open.output.open).toHaveLength(1)
    const done = await use("evidence_gap", { ...RATE, dismissed: [{ source: survey, reason: "other period" }] })
    expect(done.content).toMatch(/^gap judgment-\w+\nNot found: orchard yield, 2023\./)
    expect(done.output.sentence).toStartWith("Not found: orchard yield, 2023.")
    expect(Evidence.status(store.graph(), run).account.missing).toEqual([])
  })
})

describe("the wordings", () => {
  // Written with the patterns, so they show what is meant and not how often a new wording is missed.
  const missing = [
    "I could not find the 2023 yield.",
    "No source measures frost after 1991.",
    "There is no recent evidence on frost.",
    "No source in the library gives the orchard yield for any year.",
    "The yield could not be established from the sources.",
    "The sources do not state how much of the fall frost explains.",
    "The library holds no data after 2010.",
    "None of the sources report the share for young trees.",
    "No figure for 2023 is given in the sources held.",
    "The library lacks a figure for the south.",
    "Apart from the 1992 survey, no source measures frost.",
    "The library does not support late frost as a cause.",
  ]
  const fine = [
    "The held sources support falling yields only for 1977-1991.",
    "The only causal estimate is the one for young trees.",
    "It does not by itself establish a fall spanning 1983-2023.",
    "The evidence on frost in these claims is mixed.",
    "I ran out of time before opening source S.",
    "Lind (2011) found no evidence that frost cut the harvest.",
    "The trial found no effect of pruning on yields.",
    "Two of the sources do not report the share for women.",
    "There was no difference between the regions after 1990.",
    "Smith (2019) does not report the 2023 yield.",
    "Yields did not change between 2019 and 2020.",
    "The sources disagree about the size of the fall.",
  ]
  for (const text of missing) test(`counts: ${text}`, () => expect(Absent.find(text)).toBeDefined())
  for (const text of fine) test(`leaves alone: ${text}`, () => expect(Absent.find(text)).toBeUndefined())
})
