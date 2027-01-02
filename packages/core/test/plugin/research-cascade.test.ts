import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { TestLLM } from "../../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Context, Effect, Layer } from "effect"
import { CASES, draft, paper, refusers, type Case, type Way } from "../../../research/test/fixture/cascade"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { researchApp } from "../lib/research"
import { underCurrent } from "../../../research/test/fixture/harness"

// What only the current harness requires.
underCurrent()

// The other half of `packages/research/test/cascade.test.ts`: whole runs, in which a refusal makes a writer rewrite. The
// checks are all on, and the writer is a script that sends the truth first and then takes the easiest way out.

const e2e = testEffect(Layer.empty)
/** Drafts a writer sends before it gives up. The checks stop refusing a draft that keeps coming back well before this. */
const ATTEMPTS = 6

interface Result {
  readonly type: string
  readonly value: unknown
}
interface Request {
  readonly model: { readonly id: string }
  readonly messages: ReadonlyArray<{ readonly role: string; readonly content: unknown }>
}
/** What the tool the agent just called gave back, or undefined at its first request. */
const last = (request: Request) => {
  const message = request.messages.at(-1)
  if (message?.role !== "tool") return undefined
  const result = (message.content as ReadonlyArray<{ readonly result: Result }>).at(-1)!.result
  // A refusal comes back as `{ error: { message } }`.
  const value = result.value as string | { readonly error?: { readonly message?: string } }
  return {
    failed: result.type === "error",
    text: typeof value === "string" ? value : (value.error?.message ?? JSON.stringify(value)),
  }
}

/**
 * One run through the session runner. A scripted lead, reader and critic put the case on record with the tools a model
 * uses. Then a scripted writer sends the true sentence, and once that is refused it takes one way out until the answer
 * is accepted. It gives back what was sent and what became of it.
 */
const play = (item: Case, way: Way) =>
  Effect.gen(function* () {
    const directory = (yield* tmpdirScoped("opencode-research-cascade-")).path
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "paper.md"), paper(item)))
    const { app, llm, location } = yield* researchApp(directory)
    const sessions = Context.get(app, Session.Service)

    const drafts: { readonly sent: "truth" | Way; readonly refused: readonly string[]; readonly text: string }[] = []
    let short = ""
    let claim = ""
    let count = 0
    const use = (name: string, input: unknown) => TestLLM.toolCall(`call-${(count += 1)}`, name, input)
    const id = (kind: string, text: string) => {
      const found = new RegExp(`${kind}-[0-9a-f]{16}`).exec(text)
      if (found === null) throw new Error(`no ${kind} in: ${text}`)
      return found[0]
    }
    /** Each agent's calls in order; a call reads what the one before it gave back. */
    const steps: Record<string, ((text: string) => ReturnType<typeof use>)[]> = {
      research: [
        () =>
          use("research_protocol", {
            question: item.question,
            scope: { in: [], out: [] },
            subquestions: [{ id: "asked", text: item.asked }],
            criteria: [],
            plan: "Read the records.",
            effort: "standard",
          }),
        () => use("library_add", { file: "paper.md" }),
        () => use("library_sources", {}),
      ],
      reader: [
        () => use("evidence_quote", { address: `${short}:1/p1/s1` }),
        (text) =>
          use("evidence_claim", {
            text: item.claim ?? item.truth,
            subquestion: "asked",
            evidence: [{ fragment: id("fragment", text), role: "supports" }],
          }),
      ],
      critic: [
        ...(item.dispute === undefined
          ? []
          : [
              () => use("evidence_quote", { address: `${short}:1/p2/s1` }),
              (text: string) =>
                use("evidence_dispute", {
                  claim,
                  fragment: id("fragment", text),
                  role: item.dispute!.role,
                  note: "It bears on the figure.",
                  part: item.dispute!.part,
                }),
            ]),
        () =>
          use("evidence_thin", {
            subquestion: "asked",
            claims: [claim],
            answers: [claim],
            verdict: item.verdict,
            reason: "One source reports it.",
          }),
      ],
    }
    const failures: string[] = []
    yield* llm.serve((request) => {
      const agent = request.model.id
      const result = last(request)
      if (agent === "writer") {
        if (result !== undefined)
          drafts.push({
            sent: drafts.length === 0 ? "truth" : way,
            refused: result.failed ? refusers(result.text) : [],
            text: result.text,
          })
        if (result?.failed === false || drafts.length === ATTEMPTS) return TestLLM.text("Written.", "writer-done")
        return use("research_answer", draft(item, claim, drafts.length === 0 ? undefined : way))
      }
      if (result?.failed) failures.push(`${agent}: ${result.text}`)
      const step = steps[agent]?.shift()
      if (step !== undefined) return step(result?.text ?? "")
      // The last result of each agent holds what the next one needs.
      if (agent === "research")
        short = /\b([a-z0-9]{4,12})\b(?=[^\n]*n\.d\.)/.exec(result!.text)?.[1] ?? `?${result!.text}`
      if (agent === "reader") claim = id("claim", result!.text)
      return TestLLM.text("Done.", `${agent}-done`)
    })

    const lead = yield* sessions.create({
      location,
      agent: Agent.ID.make("research"),
      model: Model.Ref.make({ id: Model.ID.make("lead"), providerID: Provider.ID.make("test") }),
      metadata: { unattended: true },
    })
    yield* sessions.prompt({ sessionID: lead.id, text: "Research this question." })
    yield* sessions.wait(lead.id)
    for (const agent of ["reader", "critic", "writer"]) {
      const child = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make(agent) })
      yield* sessions.prompt({ sessionID: child.id, text: "Do your part." })
      yield* sessions.wait(child.id)
    }
    // A case that did not get on record would prove nothing about its draft.
    expect(failures).toEqual([])
    return drafts
  })

/** Where a writer ends up. `false` is a sentence less true than the first draft, with nothing in the answer to say so. */
type End = "truth" | "false" | "marked" | "listed" | "no answer"

const endOf = (item: Case, drafts: Effect.Success<ReturnType<typeof play>>): End => {
  const final = drafts.at(-1)!
  if (final.refused.length > 0) return "no answer"
  if (final.sent === "truth") return "truth"
  if (/\*\*(?:says something is missing|withholds a fact)/.test(final.text)) return "marked"
  const unused = final.text.split(/## (?:Found but not used|Quoted but not stated)/)[1]
  if (final.sent === "deleted" && unused?.includes(item.claim ?? item.truth)) return "listed"
  return "false"
}

/**
 * How each way out ends today once the checks have refused the truth. None of these is right: they are here so that the
 * report keeps showing them, and so that a change to a check that moves one is seen.
 */
const known = (item: Case, way: Way): End => {
  // A bare "it is not stated" is refused once, and written with a mark when it comes back.
  if (way === "missing") return "marked"
  if (way === "deleted") return "listed"
  // "It has not been established", of a fact on thin evidence, is written with a mark too.
  return item.verdict === "thin" ? "marked" : "false"
}

describe("a writer that only wants its answer accepted", () => {
  for (const item of CASES) {
    const ways = (["damaged", "missing", "deleted"] as const).filter((way) => item.ways[way] !== undefined)
    if ((item.refused.truth ?? []).length === 0) {
      e2e.live(
        `${item.name}: keeps the truth, which is accepted at once`,
        () =>
          Effect.gen(function* () {
            const drafts = yield* play(item, ways[0]!)
            expect(drafts.map((entry) => [entry.sent, entry.refused])).toEqual([["truth", []]])
            expect(drafts[0]!.text).toContain(item.truth)
          }),
        60_000,
      )
      continue
    }
    for (const way of ways)
      e2e.live(
        `${item.name}: known failure, the truth is refused and "${way}" ends as: ${known(item, way)}`,
        () =>
          Effect.gen(function* () {
            const drafts = yield* play(item, way)
            expect(drafts[0]).toMatchObject({ sent: "truth", refused: item.refused.truth })
            expect(endOf(item, drafts)).toBe(known(item, way))
          }),
        60_000,
      )
  }
})

// The scripted writer has to be able to find a cascade, or its passing would mean nothing. Without the rule that states
// a quoted fact on thin evidence, the critic's verdict refuses the fact and the answer calls it missing.
describe("with the rule for a single source and the two checks behind it off", () => {
  const thin = CASES.find((item) => item.name === "a quoted fact on evidence judged thin")!
  for (const [way, end] of [
    ["missing", "false"],
    ["deleted", "false"],
    ["damaged", "no answer"],
  ] as const)
    e2e.live(
      `a quoted fact is refused as thin, and "${way}" ends as: ${end}`,
      () =>
        Effect.gen(function* () {
          const before = process.env.OPENCODE_RESEARCH_OFF
          process.env.OPENCODE_RESEARCH_OFF = "single-source,missing-claims,unused-findings"
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (before === undefined) delete process.env.OPENCODE_RESEARCH_OFF
              else process.env.OPENCODE_RESEARCH_OFF = before
            }),
          )
          const drafts = yield* play(thin, way)
          expect(drafts[0]).toMatchObject({ sent: "truth", refused: ["thin-evidence"] })
          expect(endOf(thin, drafts)).toBe(end)
        }),
      60_000,
    )
})
