import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { instructions, rules } from "../src/agents.js"
import { Answer } from "../src/answer.js"
import { Api } from "../src/api.js"
import { Arm } from "../src/arm.js"
import { Critic } from "../src/critic.js"
import { Evidence } from "../src/evidence.js"
import { Harness } from "../src/harness.js"
import { Integrity } from "../src/integrity.js"
import { Method } from "../src/method.js"
import { loadable, MINIMAL_PIN, registry, sources } from "../src/skills.js"
import { Tools } from "../src/tools.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const PAPER =
  "# Orchards\n\nThe orchard yield was 16.8 tonnes per hectare in 2023.\n\nPears did worse in the same year.\n"
const RATE = "The orchard yield was 16.8 tonnes per hectare in 2023."

const kept = [Harness.VARIABLE, Arm.VARIABLE].map((name) => [name, process.env[name]] as const)
const made: string[] = []
const opened: Store.Store[] = []
beforeEach(() => kept.forEach(([name]) => delete process.env[name]))
afterEach(() => {
  for (const [name, value] of kept) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (run = "none", agent = "research"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: {
    run,
    session: "session",
    message: "message",
    call: `call-${calls}`,
    initiator: { voice: "agent", id: agent },
  },
  ...(agent === "critic" ? { skills: sources("critic") } : {}),
})

/** A run of one sub-question, started under `setting`, whose lead has written the one claim that answers it. */
async function started(setting: Harness.Name) {
  process.env[Harness.VARIABLE] = setting
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-harness-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call(), allow: () => false })
  const short = Find.outline(store, added.source).short
  const { run } = Evidence.protocol(store, call(), {
    question: "What was the orchard yield in 2023?",
    scope: { in: [], out: [] },
    subquestions: [{ id: "whole", text: "What was the orchard yield in 2023?" }],
    criteria: [],
    plan: "Read the paper.",
    effort: "deep",
  })
  const quote = Evidence.quote(store, call(run), { address: `${short}:1/p1/s1` })
  const { claim } = Evidence.claim(store, call(run), {
    text: RATE,
    subquestion: "whole",
    evidence: [{ fragment: quote.fragment, role: "supports" }],
  })
  const answer = () => Evidence.answer(store, call(run), { sentences: [{ text: RATE, claim }] })
  const judge = (verdict: "enough" | "thin", answers: string[] = []) =>
    Evidence.thin(store, call(run, "critic"), {
      subquestion: "whole",
      claims: [claim],
      answers,
      verdict,
      reason: "One paper reports it.",
    })
  return { store, run, claim, answer, judge, status: () => Evidence.status(store.graph(), run) }
}

describe("the harness setting", () => {
  test("is minimal unless set, and an unknown value is refused", () => {
    expect(Harness.current({})).toBe("minimal")
    expect(Harness.current({ [Harness.VARIABLE]: "" })).toBe("minimal")
    expect(Harness.current({ [Harness.VARIABLE]: " Current " })).toBe("current")
    expect(Harness.current({ [Harness.VARIABLE]: " Minimal " })).toBe("minimal")
    expect(() => Harness.current({ [Harness.VARIABLE]: "minimum" })).toThrow("is minimum, which is not one of")
    expect(Arm.current({ [Harness.VARIABLE]: "minimal" })).toBe("minimal")
    expect(() => Arm.current({ [Harness.VARIABLE]: "minimal", [Arm.VARIABLE]: "lean" })).toThrow("current harness")
    expect(() => Arm.current({ [Arm.VARIABLE]: "lean" })).toThrow(`set ${Harness.VARIABLE}=current`)
  })

  test("minimal replaces every agent's instructions and the first message, and pins what it gave instead", () => {
    process.env[Harness.VARIABLE] = "minimal"
    const words = (text: string) => text.split(/\s+/).length
    expect(words(instructions("research"))).toBeLessThan(170)
    for (const role of ["research", "reader", "critic", "writer", "reviewer"] as const) {
      expect(instructions(role)).toBe(Harness.PROMPTS[role])
      expect(sources(role).at(-1)).toEqual({ name: MINIMAL_PIN, files: { "PROMPT.md": Harness.PROMPTS[role] } })
      for (const skill of registry) expect(instructions(role)).not.toContain(skill.body)
    }
    expect(Api.prompt("Why?")).toBe(["Research this question:", "", "Why?", "", ...Harness.RUN].join("\n"))
    // What the critic wrote is still known by its pin.
    expect(sources("critic").some((source) => source.name === Critic.PIN.name)).toBe(true)
  })

  test("the minimal lead may load any method skill; current agents have none to load", () => {
    expect(loadable("research", "minimal").map((rule) => rule.resource)).toEqual(registry.map((skill) => skill.id))
    expect(loadable("critic", "minimal")).toEqual(loadable("critic", "lean"))
    expect(loadable("research", "full")).toEqual([])
    expect(Method.refusal("research", "write-from-claims", [], "minimal")).toBeUndefined()
    expect(Method.refusal("reader", "write-from-claims", [], "minimal")).toContain("did not choose")
    // It gets no tool the current lead lacks.
    expect(rules("/project").filter((rule) => rule.action === "shell")).toEqual([])
  })
})

describe("a run started under minimal", () => {
  test("says so in its protocol, keeps no critic's share, and has the same limits", async () => {
    const minimal = await started("minimal")
    const current = await started("current")
    const budgets = (run: typeof minimal) => Evidence.protocolOf(run.store.graph(), run.run)!.body.budgets
    expect(budgets(current)).toEqual(Evidence.budgets("deep"))
    expect(budgets(minimal)).toEqual({ ...Evidence.budgets("deep"), critic: 0, harness: "minimal" })
    const spent = Evidence.budget(minimal.store.graph(), minimal.run)
    expect(spent.critic).toBeUndefined()
    expect(spent).toMatchObject({ harness: "minimal", readersOver: false, minutes: { limit: 60, wrapUp: 54 } })
    expect("harness" in Evidence.budget(current.store.graph(), current.run)).toBe(false)
  })

  test("needs no critic: nothing is owed one, the answer is accepted, and it says none was required", async () => {
    const current = await started("current")
    expect(current.status().open).toHaveLength(2)
    expect(current.answer).toThrow("the critic has not judged")

    const { store, run, answer, status } = await started("minimal")
    expect(status().open).toEqual([])
    const written = answer()
    expect(written.markdown).toContain("This run did not require a critic")
    // No passed check may claim a judgment nobody made.
    expect(written.markdown).not.toContain("The critic judged the evidence")
    const verdict = Integrity.latest(store, store.graph(), run)!
    expect(verdict.checks.map((item) => item.check)).not.toContain("thin-evidence")
    expect(verdict.disclosed).toMatchObject([{ key: "subquestion:whole", by: "not-required" }])
  })

  test("is read and replayed by its own setting, whatever the environment says later", async () => {
    const { store, run, answer } = await started("minimal")
    const written = answer()
    process.env[Harness.VARIABLE] = "current"
    expect(Answer.render(store, written.answer, "markdown")).toBe(written.markdown)
    const checked = await Evidence.check(store, run)
    expect(checked.record.ok).toBe(true)
    expect(checked.replay.mismatches).toBe(0)
  })

  test("is held to a critic's verdict when its lead asked for one", async () => {
    const thin = await started("minimal")
    thin.judge("thin")
    expect(thin.status().open).toHaveLength(1)
    expect(thin.answer).toThrow("the critic judged the evidence on sub-question whole thin")
    const enough = await started("minimal")
    enough.judge("enough")
    enough.answer()
    const verdict = Integrity.latest(enough.store, enough.store.graph(), enough.run)!
    expect(verdict.checks.find((item) => item.check === "thin-evidence")?.status).toBe("pass")
    expect(verdict.disclosed).toEqual([])
  })

  test("still refuses a number no quote states, and an answer with a sub-question left out", async () => {
    const { store, run, claim } = await started("minimal")
    const text = "The orchard yield was 18.6 tonnes per hectare in 2023."
    expect(() => Evidence.answer(store, call(run), { sentences: [{ text, claim }] })).toThrow("invented-number")
    process.env[Harness.VARIABLE] = "minimal"
    const { run: empty } = Evidence.protocol(store, call(), {
      question: "What were pear yields?",
      scope: { in: [], out: [] },
      subquestions: [{ id: "pears", text: "What were pear yields?" }],
      criteria: [],
      plan: "Read.",
      effort: "deep",
    })
    expect(() => Evidence.answer(store, call(empty), { sentences: [{ text: "Unknown." }] })).toThrow(
      "neither answered nor disclosed",
    )
  })
})
