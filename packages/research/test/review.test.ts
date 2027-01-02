import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find, Receipt } from "@opencode/research-library"
import { ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Agents } from "../src/agents.js"
import { Answer } from "../src/answer.js"
import { AnswerRender } from "../src/answer-render.js"
import { Arm } from "../src/arm.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Review } from "../src/review.js"
import { sources } from "../src/skills.js"
import { REVIEWER_TOOLS, reviewBrief } from "../src/team.js"
import { Tools } from "../src/tools.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

setDefaultTimeout(30_000)

// The independent review, on fixtures only: no model is called. Model calls are kept on the record as the
// capture plugin keeps them, with a fake request and response, so the models a review names come from the record.

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
  "",
  "Union density fell from 35% to 11% between 1979 and 2019.",
].join("\n")

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session: string, run: string, agent: string): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  skills: sources(agent),
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: agent } },
})

const plan = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

/** A model call kept on the record, as the capture plugin keeps one: what the review's `models` are read from. */
function modelCall(store: Store.Store, run: string, session: string, agent: string, model: string) {
  const [provider, id] = model.split("/") as [string, string]
  Receipt.model(
    store,
    {
      program: Tools.PROGRAM,
      key: `model-${(calls += 1)}`,
      context: { run, session, message: "none", call: `model:test#${calls}`, initiator: { voice: "agent", id: agent } },
    },
    new Date().toISOString(),
    { provider, model: id, request: new TextEncoder().encode("{}"), response: new TextEncoder().encode("{}") },
  )
}

/**
 * A run with one quoted claim the critic judged enough, and an answer of two sentences composed by a writer on Haiku:
 * the first rests on the claim, the second is structural.
 */
async function answered() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-review-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call("session-reader", "none", "reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call("session-lead", "none", "research"), plan)
  const reader = () => call("session-reader", started.run, "reader")
  const quoted = Evidence.quote(store, reader(), { address: `${short}:1/p2/s1` })
  const claimed = Evidence.claim(store, reader(), {
    text: "Union density fell from 35% to 11% between 1979 and 2019.",
    evidence: [{ fragment: quoted.fragment, role: "supports" }],
    subquestion: "unions",
  })
  const group = Integrity.thinGroups(store.graph(), started.run).find((item) => item.key === "subquestion:unions")!
  Evidence.thin(store, call("session-critic", started.run, "critic"), {
    subquestion: "unions",
    claims: group.claims.map((claim) => claim.objectId),
    verdict: "enough",
    reason: "The full text states the figures directly.",
  })
  modelCall(store, started.run, "session-writer", "writer", "anthropic/claude-haiku-5-5")
  Evidence.answer(store, call("session-writer", started.run, "writer"), {
    sentences: [
      { text: "Union density fell from 35% to 11% between 1979 and 2019.", claim: claimed.claim },
      { text: "The rest of the rise has other causes." },
    ],
  })
  const stored = () => Answer.forReview(store, Answer.latest(store.graph(), started.run)!)
  const reviewer = (session = "session-reviewer") => call(session, started.run, "reviewer")
  return { store, started, quoted, claimed, stored, reviewer }
}

const THREE = (claim: string, fragment: string): Review.Finding[] => [
  {
    sentence: 1,
    issue: "The sentence gives the fall without saying it is in density, not membership.",
    basis: claim,
    change: "Say union density, as the source does.",
  },
  {
    sentence: 1,
    issue: "The quote covers forty years, which the sentence does not stress.",
    basis: fragment,
    change: "Give the period first.",
  },
  {
    sentence: 2,
    issue: "The sentence rests on no claim.",
    basis: claim,
    change: "Drop it or rest it on the education finding.",
  },
]

/** The researcher accepts a finding at a terminal, as `opencode research accept-review` writes it. */
function accept(
  store: Store.Store,
  listed: Review.Listed,
  number: number,
  answer: Review.Answer,
  attestation: "tty" | "unattested" = "tty",
) {
  const finding = listed.findings.find((item) => item.number === number)!
  const body = {
    type: "review-acceptance" as const,
    reason: "The density wording matters.",
    attestation: { level: attestation, surface: "opencode research accept-review" },
    review: ResearchRecord.refOf(listed.review),
    finding: number,
    answer: ResearchRecord.refOf(answer.artifact),
    rests: finding.rests,
  }
  const objectId = ResearchRecord.decisionObjectId(body)
  const previous = store.latest(objectId)
  const decision = ResearchRecord.create({
    projectId: store.projectId,
    kind: "decision",
    schema: "decision@1",
    objectId,
    parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
    author: { voice: "researcher", id: "owner" },
    context: "none",
    body,
  })
  store.commit({ revisions: [decision] })
  return decision
}

describe("an independent review of the answer", () => {
  test("records three findings on another model family, which the researcher can accept, and the record shows it all", async () => {
    const run = await answered()
    modelCall(run.store, run.started.run, "session-reviewer", "reviewer", "opencode-go/mimo-v2.6-flash")
    const recorded = Review.record(run.store, run.reviewer(), run.stored(), {
      focus: "statistics",
      held: "The density figures match their quote.",
      findings: THREE(run.claimed.claim, run.quoted.fragment),
    })
    expect(recorded.findings).toBe(3)
    expect(recorded.models).toEqual({ reviewer: "opencode-go/mimo-v2.6-flash", writer: "anthropic/claude-haiku-5-5" })
    expect(recorded.sameFamily).toBe(false)

    const graph = run.store.graph()
    const [listed] = Review.of(graph, run.stored())
    expect(listed!.findings.map((item) => item.sentence)).toEqual([1, 1, 2])
    expect(Review.open(graph, run.stored())).toHaveLength(3)

    // An unattested acceptance, such as one an agent typed in a shell, counts for nothing.
    accept(run.store, listed!, 1, run.stored(), "unattested")
    expect(Review.open(run.store.graph(), run.stored())).toHaveLength(3)
    const decision = accept(run.store, listed!, 1, run.stored())
    expect(Review.open(run.store.graph(), run.stored()).map((item) => item.number)).toEqual([2, 3])

    // The judgment, the decision and the sentence each rests on, in the record.
    const judgment = run.store.graph().latest(recorded.review)!.revision as ResearchRecord.Revision<"judgment">
    expect(judgment.body.type).toBe("review")
    expect(decision.body).toMatchObject({ type: "review-acceptance", finding: 1 })
    const view = Answer.read(run.store, Answer.latest(run.store.graph(), run.started.run)!)
    expect(view.reviews?.[0]?.findings.map((item) => [item.sentence, item.accepted])).toEqual([
      [1, "The density wording matters."],
      [1, undefined],
      [2, undefined],
    ])
    const markdown = AnswerRender.markdown(view)
    expect(markdown).toContain("## Review")
    expect(markdown).toContain("another model family than the writer's")
    expect(markdown).toContain("**Accepted: The density wording matters.**")
    expect(markdown).toContain("**Open.**")
    expect(AnswerRender.fragment(view)).toContain(`<section class="review">`)

    // The acceptance, like the review, verifies and replays from the record alone.
    const checked = await Evidence.check(run.store, run.started.run)
    expect(checked.record.ok).toBe(true)
    expect(checked.replay.mismatches).toBe(0)
  })

  test("refuses a finding on a sentence the answer lacks", async () => {
    const run = await answered()
    expect(() =>
      Review.record(run.store, run.reviewer(), run.stored(), {
        focus: "general",
        held: "The figures match.",
        findings: [{ sentence: 3, issue: "Too strong.", basis: run.claimed.claim, change: "Hedge it." }],
      }),
    ).toThrow("the answer has no sentence 3; its sentences are numbered 1 to 2")
  })

  test("refuses a finding whose basis the record does not hold, or that is not a claim, evidence or quote", async () => {
    const run = await answered()
    const review = (basis: string) => () =>
      Review.record(run.store, run.reviewer(), run.stored(), {
        focus: "general",
        held: "The figures match.",
        findings: [{ sentence: 1, issue: "Too strong.", basis, change: "Hedge it." }],
      })
    expect(review("claim-0000000000000000")).toThrow("is not a claim, evidence or quote the record holds")
    expect(review(run.started.protocol)).toThrow("is not a claim, evidence or quote the record holds")
    expect(review(run.quoted.fragment)).not.toThrow()
  })

  test("only the reviewer records a review, with what held up and at least one finding", async () => {
    const run = await answered()
    const input = { focus: "general" as const, held: "Fine.", findings: THREE(run.claimed.claim, run.quoted.fragment) }
    expect(() =>
      Review.record(run.store, call("session-critic", run.started.run, "critic"), run.stored(), input),
    ).toThrow("only the reviewer records a review")
    expect(() => Review.record(run.store, run.reviewer(), run.stored(), { ...input, held: " " })).toThrow(
      "say what held up",
    )
    expect(() => Review.record(run.store, run.reviewer(), run.stored(), { ...input, findings: [] })).toThrow(
      "at least one finding",
    )
  })

  test("says when reviewer and writer share a family, and when the record cannot tell", async () => {
    const run = await answered()
    // No model call of the reviewer's session was kept: the record cannot say which model reviewed.
    const unknown = Review.record(run.store, run.reviewer("session-a"), run.stored(), {
      focus: "general",
      held: "Fine.",
      findings: THREE(run.claimed.claim, run.quoted.fragment),
    })
    expect(unknown.models.reviewer).toBe("unknown")
    expect(unknown.sameFamily).toBeUndefined()
    // With the small tier's provider not connected, the reviewer runs on the lead's Claude model.
    modelCall(run.store, run.started.run, "session-b", "reviewer", "anthropic/claude-sonnet-5-5")
    const same = Review.record(run.store, run.reviewer("session-b"), run.stored(), {
      focus: "general",
      held: "Fine.",
      findings: THREE(run.claimed.claim, run.quoted.fragment),
    })
    expect(same.sameFamily).toBe(true)
    const markdown = AnswerRender.markdown(Answer.read(run.store, Answer.latest(run.store.graph(), run.started.run)!))
    expect(markdown).toContain("weigh it as a second reading, not an independent one")
    expect(markdown).toContain("does not show both models")
  })
})

describe("model families", () => {
  test("are the model id's leading word, whoever serves it", () => {
    expect(Review.family("anthropic/claude-haiku-5-5")).toBe("claude")
    expect(Review.family("opencode-go/mimo-v2.6-flash")).toBe("mimo")
    expect(Review.family("opencode-go/hy4-flash")).toBe("hy")
    expect(Review.family("opencode-go/deepseek-v4.1-flash")).toBe("deepseek")
    expect(Review.family("unknown")).toBe("unknown")
    // Provider, gateway and region prefixes are not families.
    expect(Review.family("amazon-bedrock/anthropic.claude-sonnet-5-5")).toBe("claude")
    expect(Review.family("amazon-bedrock/us.anthropic.claude-haiku-5-5")).toBe("claude")
    expect(Review.family("openrouter/anthropic/claude-sonnet-5-5")).toBe("claude")
    expect(Review.family("openai/o4-mini")).toBe(Review.family("openai/gpt-5"))
    // A model the table does not know is unknown, never a guess.
    expect(Review.family("someprovider/zeta-1")).toBe("unknown")
    expect(
      Review.sameFamily({
        reviewer: "amazon-bedrock/us.anthropic.claude-haiku-5-5",
        writer: "anthropic/claude-haiku-5-5",
      }),
    ).toBe(true)
  })
})

describe("the review's share of the budget", () => {
  test("is a tenth of each limit, its own, so research keeps every share it had", async () => {
    const run = await answered()
    const budgets = Evidence.budgets("fast")
    expect(budgets.review).toBe(Review.SHARE)
    expect(Review.share(budgets)).toEqual({ fraction: 0.1, calls: 6, tokens: 200_000 })
    // The wrap-up point is the limit less the wrap-up reserve only: 60 calls * (1 - 0.1).
    expect(Evidence.budget(run.store.graph(), run.started.run).modelCalls.wrapUp).toBe(54)
  })

  test("is the default share for a protocol written before reviews, so a reviewer on an older run is still capped", () => {
    const { review: _, ...before } = Evidence.budgets("fast")
    expect(Review.share(before)).toEqual({ fraction: Review.SHARE, calls: 6, tokens: 200_000 })
    expect(Review.share({ ...before, review: 0 })).toBeUndefined()
  })

  test("counts the run's reviewer calls the record kept", async () => {
    const run = await answered()
    for (let n = 0; n < 6; n++)
      modelCall(run.store, run.started.run, "session-reviewer", "reviewer", "opencode-go/mimo-v2.6-flash")
    expect(Review.calls(run.store.graph(), run.started.run)).toBe(6)
    const share = Review.share(Evidence.protocolOf(run.store.graph(), run.started.run)!.body.budgets)!
    expect(Review.calls(run.store.graph(), run.started.run) >= share.calls!).toBe(true)
  })
})

describe("the reviewer's context", () => {
  test("gets a brief the program writes: the answer and a focus, never the lead's notes", async () => {
    const run = await answered()
    const brief = reviewBrief(
      run.store.graph(),
      run.started.run,
      "The reader thought claim 2 was weak and the writer was unsure. Focus on method please.",
    )
    expect(brief).toContain(`Answer: ${Answer.latest(run.store.graph(), run.started.run)!.artifact.objectId}`)
    expect(brief).toContain("Focus: method")
    expect(brief).not.toContain("writer was unsure")
    expect(reviewBrief(run.store.graph(), run.started.run, "go")).toContain("Focus: general")
  })

  test("refuses a brief before the answer exists", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-review-"))
    made.push(directory)
    const store = Store.open(directory, { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead", "none", "research"), plan)
    expect(() => reviewBrief(store.graph(), started.run, "focus: method")).toThrow("send it once research_answer")
  })

  test("holds the reviewer to the answer and its claims, on the small tier, with its own skill", () => {
    expect([...REVIEWER_TOOLS].toSorted()).toEqual(["research_claims", "research_review", "research_view"])
    expect(sources("reviewer").map((item) => item.name)).toEqual(["review-answer"])
    expect(Agents.instructions("reviewer", "full")).toContain("research_review")
    expect(Arm.LEAN.reviewer).toContain("research_review")
  })
})
