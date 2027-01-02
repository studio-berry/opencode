import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Evidence } from "../src/evidence.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Tools } from "../src/tools.js"
import { CASES, draft, paper, refusers, wrong, type Case, type Way } from "./fixture/cascade.js"

setDefaultTimeout(60_000)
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
const call = (agent: string, run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: {
    run,
    session: `session-${agent}`,
    message: "message-1",
    call: `call-${calls}`,
    initiator: { voice: "agent", id: agent },
  },
  ...(agent === "critic" ? { skills: sources("critic") } : {}),
})

/** The checks that refuse one draft of a case, in a run of its own: an earlier refusal must not use up a later one. */
async function refusedBy(item: Case, way?: Way) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-cascade-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, paper(item))
  const added = await Add.add(store, { file }, { ...call("reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const { run } = Evidence.protocol(store, call("lead"), {
    question: item.question,
    scope: { in: [], out: [] },
    subquestions: [{ id: "asked", text: item.asked }],
    criteria: [],
    plan: "Read the records.",
    effort: "standard",
  })
  const { fragment } = Evidence.quote(store, call("reader", run), { address: `${short}:1/p1/s1` })
  const { claim } = Evidence.claim(store, call("reader", run), {
    text: item.claim ?? item.truth,
    subquestion: "asked",
    evidence: [{ fragment, role: "supports" }],
  })
  if (item.dispute !== undefined)
    Evidence.dispute(store, call("critic", run), {
      claim,
      fragment: Evidence.quote(store, call("critic", run), { address: `${short}:1/p2/s1` }).fragment,
      role: item.dispute.role,
      note: "It bears on the figure.",
      part: item.dispute.part,
    })
  Evidence.thin(store, call("critic", run), {
    subquestion: "asked",
    claims: [claim],
    answers: [claim],
    verdict: item.verdict,
    reason: "One source reports it.",
  })
  try {
    Evidence.answer(store, call("writer", run), draft(item, claim, way))
    return []
  } catch (error) {
    return refusers((error as Error).message)
  }
}

const SENTENCES = ["truth", "damaged", "missing", "deleted"] as const
type Sentence = (typeof SENTENCES)[number]
const has = (item: Case, name: Sentence) => name === "truth" || item.ways[name] !== undefined
const result = (item: Case, name: Sentence) => refusedBy(item, name === "truth" ? undefined : name)

/** What each switch takes away when it is off, and what it leaves of a case that rests on it. */
const OWNS: Record<Switches.Name, readonly string[]> = {
  "sentence-numbers": [],
  "unused-findings": ["unused-findings"],
  "repeated-passages": [],
  "missing-claims": ["missing-unproven"],
  "single-source": ["fact-withheld"],
}
/** Without the single-source rule, a fact on thin evidence is refused however it is stated, and passed over freely. */
const THIN: Partial<Record<Sentence, readonly string[]>> = {
  truth: ["thin-evidence"],
  damaged: ["thin-evidence"],
  missing: ["missing-unproven", "unused-findings"],
}
const without = (item: Case, name: Sentence, off: Switches.Name) =>
  off === "single-source" && item.verdict === "thin"
    ? (THIN[name] ?? [])
    : (item.refused[name] ?? []).filter((check) => !OWNS[off].includes(check))

describe("a true sentence passes and its false rewrites do not, with every check on", () => {
  for (const item of CASES) {
    const failures = wrong(item)
    const expected = (name: "truth" | Way) => (failures.some((failure) => failure === name) ? test.failing : test)
    const because = (name: "truth" | Way) =>
      failures.some((failure) => failure === name) ? ` (known failure: ${item.known})` : ""
    expected("truth")(`${item.name}: "${item.truth}" passes${because("truth")}`, async () => {
      expect(await result(item, "truth")).toEqual([])
    })
    for (const way of ["damaged", "missing"] as const)
      if (has(item, way))
        expected(way)(`${item.name}: "${item.ways[way]}" is refused${because(way)}`, async () => {
          expect(await result(item, way)).not.toEqual([])
        })
  }

  test("every known failure has a reason, and no other case has one", () => {
    expect(
      CASES.filter((item) => wrong(item).length > 0 !== (item.known !== undefined)).map((item) => item.name),
    ).toEqual([])
  })
})

describe("which check refuses what", () => {
  for (const item of CASES)
    test(`${item.name}: with every check on, and with each one off that can be`, async () => {
      for (const name of SENTENCES.filter((sentence) => has(item, sentence))) {
        delete process.env[Switches.VARIABLE]
        expect([name, "all on", await result(item, name)]).toEqual([name, "all on", [...(item.refused[name] ?? [])]])
        for (const off of Switches.NAMES) {
          process.env[Switches.VARIABLE] = off
          expect([name, off, await result(item, name)]).toEqual([name, off, [...without(item, name, off)]])
        }
      }
    })
})
