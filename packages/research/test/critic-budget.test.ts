import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find, Receipt } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect, Option } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Evidence } from "../src/evidence.js"
import { sources } from "../src/skills.js"
import { Tools } from "../src/tools.js"

// An evaluation (16 standard runs): readers spent the budget, 15 of 16 runs reached the wrap-up, and only 11 of 54 sub-questions
// got the critic's judgment. The budget now keeps a critic's share for each sub-question not judged yet.

setDefaultTimeout(30_000)

const PAPER = [
  "# Wage inequality",
  "",
  "Union decline explains about a fifth of the rise in wage inequality.",
  "",
  "Trade with low-wage countries explains a small part of the rise.",
  "",
  "Technical change raised the returns to education.",
  "",
  "The minimum wage fell in real terms over the period.",
].join("\n")

const SUBQUESTIONS = [
  { id: "unions", text: "How much did union decline contribute?" },
  { id: "trade", text: "How much did trade contribute?" },
  { id: "technology", text: "How much did technical change contribute?" },
  { id: "minimum", text: "How much did the minimum wage contribute?" },
]

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session: string, run = "none", agent = "research"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  ...(agent === "critic" ? { skills: sources("critic") } : {}),
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: agent } },
})

const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const model = (n: number) => ({
  provider: "fake",
  model: "fake-1",
  request: new TextEncoder().encode(`request ${n}`),
  response: new TextEncoder().encode(`response ${n}`),
})

/** A standard run of four sub-questions over one stored paper, with the research plugin's hooks on a fake host. */
async function standard() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-critic-budget-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call("session-lead"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call("session-lead"), {
    question: "Why did wage inequality rise?",
    scope: { in: ["United States"], out: [] },
    subquestions: SUBQUESTIONS,
    criteria: [],
    plan: "Read the labour economics literature.",
    effort: "standard",
  })
  const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
  const hooks: Record<string, (event: any) => Effect.Effect<void, unknown>> = {}
  const interrupted: string[] = []
  const ctx = {
    location: { directory: "/unused", project: { id: "project-1" } },
    permission: {},
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        return session === undefined ? Effect.fail(new Error("no session")) : Effect.succeed(session)
      },
      hook: (name: string, callback: (event: any) => Effect.Effect<void, unknown>) =>
        Effect.sync(() => {
          hooks[`session.${name}`] = callback
        }),
      interrupt: ({ sessionID }: { sessionID: string }) =>
        Effect.sync(() => {
          interrupted.push(sessionID)
          return { interrupted: true }
        }),
    },
    tool: {
      hook: (name: string, callback: (event: any) => Effect.Effect<void, unknown>) =>
        Effect.sync(() => {
          hooks[`tool.${name}`] = callback
        }),
      transform: () => Effect.void,
    },
  }
  await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
  let n = 0
  const join = (session: string) => sessions.set(session, { parentID: "session-lead", tokens: none })
  return {
    store,
    started,
    interrupted,
    join,
    /** A model call the session makes, kept on the record as capture keeps it. */
    spend: (session: string) => Receipt.model(store, call(session, started.run), new Date().toISOString(), model((n += 1))),
    /** True when the tool call would run; false when the budget refuses it. */
    allowed: (tool: string, input: unknown, sessionID: string, agent: string) =>
      Effect.runPromise(
        hooks["tool.execute.before"]!({ tool, input, sessionID, agent }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      ),
    /** The refusal's words, or undefined when the call would run. */
    refusal: (tool: string, input: unknown, sessionID: string, agent: string) =>
      Effect.runPromise(
        hooks["tool.execute.before"]!({ tool, input, sessionID, agent }).pipe(
          Effect.as(undefined),
          Effect.catch((error: unknown) => Effect.succeed((error as Error).message)),
        ),
      ),
    /** True when the model call would be sent; false when the hook holds it until its session is interrupted. */
    request: async (sessionID: string, agent: string) =>
      Option.isSome(
        await Effect.runPromise(
          Effect.timeoutOption(
            hooks["session.http.request"]!({
              sessionID,
              agent,
              kind: "primary",
              model: { id: "fake-1", providerID: "fake" },
              request: new Request("https://model.test/v1", { method: "POST", body: "{}" }),
            }) as Effect.Effect<void>,
            "200 millis",
          ),
        ),
      ),
    /** The reader's claim on a sub-question, quoting the paper's paragraph for it. */
    claim: (index: number, session: string) => {
      const reader = () => call(session, started.run, "reader")
      const quoted = Evidence.quote(store, reader(), { address: `${short}:1/p${index + 1}/s1` })
      return Evidence.claim(store, reader(), {
        text: `Claim on ${SUBQUESTIONS[index]!.id}.`,
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
        subquestion: SUBQUESTIONS[index]!.id,
      }).claim
    },
    /** The critic's judgment that a sub-question's evidence is enough. */
    judge: (index: number, session: string, claims: string[]) =>
      Evidence.thin(store, call(session, started.run, "critic"), {
        subquestion: SUBQUESTIONS[index]!.id,
        claims,
        verdict: "enough",
        reason: "The full text states it directly.",
      }),
    /** A reader's gap on a sub-question, resting on the run's latest receipt as its search. */
    gap: (index: number, session: string) => {
      const graph = store.graph()
      const search = graph.heads(graph.lastSeq).findLast((entry) => entry.revision.kind === "receipt")!.revision
      return Evidence.gap(store, call(session, started.run, "reader"), {
        subquestion: SUBQUESTIONS[index]!.id,
        missing: "The full text of the primary study.",
        searched: [search.objectId],
        close: "Add the primary study by file.",
      })
    },
    budget: () => Evidence.budget(store.graph(), started.run),
  }
}

describe("the critic's share of the budget", () => {
  test("a standard run keeps 21 calls per sub-question not judged yet; a judgment or a gap frees its share", async () => {
    const run = await standard()
    // 260 calls, wrap-up at 234; four sub-questions owed a judgment: readers stop at 234 - 4 x 21.
    expect(run.budget()).toMatchObject({
      modelCalls: { limit: 260, wrapUp: 234, readersStop: 150 },
      critic: { owed: ["unions", "trade", "technology", "minimum"], calls: 21 },
      readersOver: false,
    })
    run.join("session-reader")
    const claim = run.claim(0, "session-reader")
    for (let n = 0; n < 150; n += 1) run.spend("session-reader")
    expect(run.budget()).toMatchObject({ readersOver: true, over: false })
    // No reader may be sent, and neither the lead nor a reader may search; the critic may be sent and search.
    expect(await run.allowed("subagent", { agent: "reader" }, "session-lead", "research")).toBe(false)
    expect(await run.allowed("library_find", {}, "session-lead", "research")).toBe(false)
    expect(await run.allowed("library_read", {}, "session-reader", "reader")).toBe(false)
    expect(await run.allowed("subagent", { agent: "critic" }, "session-lead", "research")).toBe(true)
    run.join("session-critic")
    expect(await run.allowed("library_find", {}, "session-critic", "critic")).toBe(true)
    // The refusal names the sub-questions by their words, never their ids.
    const refusal = (await run.refusal("subagent", { agent: "reader" }, "session-lead", "research"))!
    expect(refusal).toContain('"How much did union decline contribute?"')
    expect(refusal).toContain("Send the critic now")
    expect(refusal).not.toContain('"unions"')
    // The critic judges one sub-question: its share goes back to the readers.
    run.judge(0, "session-critic", [claim])
    expect(run.budget()).toMatchObject({
      modelCalls: { readersStop: 171 },
      critic: { owed: ["trade", "technology", "minimum"] },
      readersOver: false,
    })
    expect(await run.allowed("subagent", { agent: "reader" }, "session-lead", "research")).toBe(true)
  })

  test("a gap frees a sub-question's share only when it came before any claim on it", async () => {
    // #141 live runs: readers recorded gaps for paywalled full texts after their claims, which settled every answered
    // sub-question by about call 130, so the critic's share was never kept.
    const run = await standard()
    run.join("session-reader")
    run.spend("session-reader")
    run.claim(0, "session-reader")
    run.gap(0, "session-reader")
    // A gap beside a claim: the sub-question still awaits the critic.
    expect(run.budget()).toMatchObject({
      critic: { owed: ["unions", "trade", "technology", "minimum"] },
      modelCalls: { readersStop: 150 },
    })
    // A gap on a sub-question nothing answers stands in for the critic's pass, and a later claim does not undo it.
    run.gap(1, "session-reader")
    expect(run.budget()).toMatchObject({ critic: { owed: ["unions", "technology", "minimum"] } })
    run.claim(1, "session-reader")
    expect(run.budget()).toMatchObject({
      critic: { owed: ["unions", "technology", "minimum"] },
      modelCalls: { readersStop: 171 },
    })
  })

  test("a critic that has spent three quarters of its share may record and judge but no longer search; its share stops it", async () => {
    const run = await standard()
    run.join("session-critic")
    for (let n = 0; n < 15; n += 1) run.spend("session-critic")
    expect(await run.allowed("library_find", {}, "session-critic", "critic")).toBe(true)
    run.spend("session-critic")
    const refusal = await run.refusal("library_find", {}, "session-critic", "critic")
    expect(refusal).toContain("judge the sub-question's evidence with evidence_thin now")
    expect(await run.allowed("evidence_thin", {}, "session-critic", "critic")).toBe(true)
    expect(await run.request("session-critic", "critic")).toBe(true)
    for (let n = 16; n < 21; n += 1) run.spend("session-critic")
    expect(await run.request("session-critic", "critic")).toBe(false)
    expect(run.interrupted).toEqual(["session-critic"])
  })

  test("a reader is stopped an eighth of a share past the readers' stop point; a critic there is not", async () => {
    const run = await standard()
    run.join("session-reader")
    run.join("session-critic")
    for (let n = 0; n < 150; n += 1) run.spend("session-reader")
    // Past the stop point the reader may still write the claims for what it quoted.
    expect(await run.request("session-reader", "reader")).toBe(true)
    for (let n = 0; n < 3; n += 1) run.spend("session-reader")
    expect(await run.request("session-critic", "critic")).toBe(true)
    expect(await run.request("session-reader", "reader")).toBe(false)
    expect(run.interrupted).toEqual(["session-reader"])
  })

  test("readers that take all the room they are given still leave every answered sub-question its critic's judgment", async () => {
    const run = await standard()
    const answered: string[] = []
    const judged: string[] = []
    // The lead sends a reader per sub-question and the critic as each reader returns, as its instructions say. Each
    // reader keeps searching until it is refused or has made 45 calls, as the evaluation's readers did; each critic until its
    // share is spent. Every dispatch and every look at the status is a lead's call.
    for (const [index, subquestion] of SUBQUESTIONS.entries()) {
      run.spend("session-lead")
      if (!(await run.allowed("subagent", { agent: "reader" }, "session-lead", "research"))) {
        run.spend("session-lead")
        continue
      }
      const reader = `session-reader-${subquestion.id}`
      run.join(reader)
      let made = 0
      while (made < 45 && (await run.allowed("library_read", {}, reader, "reader"))) {
        run.spend(reader)
        made += 1
      }
      const claim = run.claim(index, reader)
      answered.push(subquestion.id)
      run.spend("session-lead")
      expect(await run.allowed("subagent", { agent: "critic" }, "session-lead", "research")).toBe(true)
      const critic = `session-critic-${subquestion.id}`
      run.join(critic)
      while (await run.allowed("library_find", {}, critic, "critic")) run.spend(critic)
      run.spend(critic)
      run.judge(index, critic, [claim])
      judged.push(subquestion.id)
      run.spend("session-lead")
    }
    // At 260 calls four readers of 45 calls and their critics fit before the wrap-up (at 200, the evaluation's limit, the fourth
    // reader was refused). Without the share, readers took the budget and critics were refused (evaluation: 11 of 54 judged).
    expect(answered).toEqual(SUBQUESTIONS.map((item) => item.id))
    expect(judged).toEqual(answered)
    const budget = run.budget()
    expect(budget.over).toBe(false)
    expect(budget.modelCalls.used).toBeLessThan(234)
    // The wrap-up reserve is left for the writer.
    expect(await run.allowed("subagent", { agent: "writer" }, "session-lead", "research")).toBe(true)
  })
})
