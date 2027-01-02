import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Answer } from "../src/answer.js"
import { Contrary } from "../src/contrary.js"
import { Denial } from "../src/denial.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Tools } from "../src/tools.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const PAPER = [
  "# Orchard yields",
  "",
  "Late frost explains little of the fall in orchard yields. Most of it follows the loss of pollinators.",
  "",
  "A second survey disagrees. Late frost accounts for nearly all of the fall in the northern orchards.",
].join("\n")

const DENIAL = "The library does not support late frost as a cause of the fall in yields."
const MIXED =
  "The evidence on late frost is mixed: one passage gives it little weight and another nearly all of the fall."

const made: string[] = []
const opened: Store.Store[] = []
// These look at this check alone: the one for sentences that name no gap reads many of the same sentences.
const before = process.env[Switches.VARIABLE]
beforeEach(() => {
  process.env[Switches.VARIABLE] = "missing-claims"
})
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

/** A run with one claim that has a supporting quote and, unless `contrary` is false, a challenging one. */
async function drafted(contrary = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-contrary-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call("session-reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const { run } = Evidence.protocol(store, call("session-lead"), {
    question: "Why did orchard yields fall?",
    scope: { in: ["orchards"], out: [] },
    subquestions: [{ id: "frost", text: "Did late frost cut yields?" }],
    criteria: [],
    plan: "Read the surveys.",
    effort: "fast",
  })
  const quote = (address: string) =>
    Evidence.quote(store, call("session-reader", run), { address: `${short}:1/${address}` }).fragment
  const { claim } = Evidence.claim(store, call("session-reader", run), {
    text: "Late frost explains little of the fall in orchard yields.",
    subquestion: "frost",
    evidence: [
      { fragment: quote("p1/s1"), role: "supports" },
      ...(contrary ? [{ fragment: quote("p2/s2"), role: "challenges" as const }] : []),
    ],
  })
  for (const group of Integrity.thinGroups(store.graph(), run))
    Evidence.thin(store, call("session-critic", run, "critic"), {
      subquestion: "frost",
      claims: group.claims.map((item) => item.objectId),
      verdict: "enough",
      reason: "Both surveys state it directly.",
    })
  const compose = (sentences: readonly Evidence.Sentence[], usage?: Evidence.RunUsage) =>
    Evidence.answer(store, call("session-writer", run, "writer"), { sentences }, usage)
  const checks = () =>
    store
      .graph()
      .inRun(run)
      .flatMap(({ revision }) =>
        revision.kind === "artifact" && revision.body.transformation === Contrary.TRANSFORMATION
          ? [
              JSON.parse(
                new TextDecoder().decode(store.readBlob(revision.body.output.digest as never)),
              ) as Contrary.Output,
            ]
          : [],
      )
  return { store, run, claim, compose, checks }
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
    record: { ok: true },
    replay: { ok: true, mismatches: 0, unverifiable: 0 },
  })

describe("a sentence that calls contrary evidence missing", () => {
  test("is refused with the challenging quote named, and passes once rewritten", async () => {
    const { store, run, claim, compose, checks } = await drafted()
    const refused = () => compose([{ text: DENIAL, claim }])
    expect(refused).toThrow(/^contrary-evidence: a sentence says the library or its sources do not support something/)
    const finding = checks()[0]!.findings[0]!
    expect(finding).toMatchObject({ sentence: 1, text: DENIAL, supporting: 1, status: "refused" })
    expect(finding.challenging.map((item) => item.quote)).toEqual([
      "Late frost accounts for nearly all of the fall in the northern orchards.",
    ])
    const answered = compose([{ text: MIXED, claim }])
    expect(answered.markdown).not.toContain("evidence on both sides")
    expect(checks()).toHaveLength(1)
    await replays(store, run)
  })

  test("is written and marked when it comes back, so the run still ends with an answer", async () => {
    const { store, run, claim, compose, checks } = await drafted()
    expect(() => compose([{ text: DENIAL, claim }])).toThrow(Contrary.REFUSED)
    const answered = compose([{ text: `${DENIAL} Pollinators matter more.`, claim }])
    expect(answered.markdown).toContain("; **the library holds evidence on both sides;")
    expect(answered.markdown).toContain("1 sentence calls evidence missing that the library holds, and is marked.")
    expect(checks().flatMap((check) => check.findings.map((finding) => finding.status))).toEqual([
      "refused",
      "unresolved",
    ])
    // The stored answer shows the same mark in every rendering.
    expect(Answer.render(store, answered.answer, "markdown")).toContain("the library holds evidence on both sides")
    expect(Answer.render(store, answered.answer, "html")).toContain("the library holds evidence on both sides")
    await replays(store, run)
  })

  test("is still marked when it comes back word for word without its claim", async () => {
    const { claim, compose, checks } = await drafted()
    expect(() => compose([{ text: DENIAL, claim }])).toThrow(Contrary.REFUSED)
    const answered = compose([{ text: MIXED, claim }, { text: DENIAL }])
    expect(answered.markdown).toContain("[**unsupported**; **the library holds evidence on both sides;")
    expect(checks()[1]!.findings).toMatchObject([{ sentence: 2, status: "unresolved" }])
  })

  test("is refused together with an integrity finding, so one rewrite can settle both", async () => {
    const { claim, compose } = await drafted()
    const both = () => compose([{ text: `${DENIAL} It explains 99% of it.`, claim }])
    expect(both).toThrow(/invented-number[\s\S]*contrary-evidence/)
  })

  test("past the wrap-up point is refused once, and never when a rewrite may not fit the budget", async () => {
    const room = await drafted()
    const limits = Evidence.budget(room.store.graph(), room.run, new Date(), usage(0)).inputTokens!
    expect(() => room.compose([{ text: DENIAL, claim: room.claim }], usage(limits.wrapUp!))).toThrow(Contrary.REFUSED)
    expect(room.compose([{ text: DENIAL, claim: room.claim }], usage(limits.wrapUp!)).markdown).toContain(
      "evidence on both sides",
    )
    const none = await drafted()
    const answered = none.compose([{ text: DENIAL, claim: none.claim }], usage(limits.limit! - 1))
    expect(answered.markdown).toContain("evidence on both sides")
    expect(none.checks().map((check) => check.findings[0]!.status)).toEqual(["unresolved"])
    await replays(none.store, none.run)
  })

  test("is left alone when its claim has no challenging quote, and writes no check", async () => {
    const { claim, compose, checks } = await drafted(false)
    expect(compose([{ text: DENIAL, claim }]).markdown).toContain(DENIAL)
    expect(checks()).toEqual([])
  })
})

describe("the wordings", () => {
  const denies = [
    DENIAL,
    "The library's sources don’t support a link between frost and yields.",
    "None of the sources support frost as a cause.",
    "No study in the library blames frost.",
    "No held source supports frost as a cause.",
    "The twelve sources do not back the frost account.",
    "The library holds no evidence that frost cut yields.",
    "The library, on balance, does not support frost as a cause.",
    "The library gives frost no support.",
    "There is no evidence in the library for the frost account.",
    "The library has nothing on frost.",
    "Nothing in the library links frost to yields.",
    "The frost account is not supported by the sources held here.",
    "Frost is not supported as a cause by the library.",
    "The sources are silent on frost.",
    "We found no evidence that frost mattered.",
    "Nor do the sources support frost as a cause.",
    "Evidence for frost is absent from the library.",
    "The library does not support frost between 1983 and 2003 as a cause.",
  ]
  const allows = [
    MIXED,
    "The sources disagree about frost.",
    "The library supports frost as one cause among several.",
    "The library does not give a figure for the loss caused by frost.",
    "The sources do not state how much of the loss came from frost.",
    "The sources do not by themselves quantify frost's share of the loss.",
    "The evidence does not establish the same effect for the full period.",
    "The evidence does not settle which cause was larger.",
    "The library's evidence does not fully support the frost account.",
    "The evidence does not support frost alone as the cause.",
    "The library does not support the view that frost was the only cause.",
    "Two of the sources do not support frost, while Lind (2011) does.",
    "Apart from Lind (2011), no source in the library supports frost as a cause.",
    "Adeyemi (2004) found no evidence that frost cut yields.",
    "Adeyemi (2004) argues that the evidence does not support frost as a cause.",
    "According to Adeyemi (2004), there is no evidence that frost cut yields.",
    "There is no evidence of earlier trends in the event study.",
    "The library holds no figures for 2003.",
    "Frost did not reduce yields in the southern orchards.",
  ]
  test.each(denies)("denies support: %s", (text) => expect(Denial.find(text)).toBeDefined())
  test.each(allows)("does not: %s", (text) => expect(Denial.find(text)).toBeUndefined())

  test("long input is read in linear time", () => {
    for (const text of [
      "the sources ".repeat(20_000),
      `the library${" ".repeat(200_000)}x`,
      "no evidence for ".repeat(20_000),
      "there is no evidence of a ".repeat(10_000),
      `x that ${"a ".repeat(100_000)}`,
    ]) {
      const started = performance.now()
      Denial.find(text)
      expect(performance.now() - started).toBeLessThan(1_000)
    }
  })
})
