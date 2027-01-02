import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { Add, Find, Receipt } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect, Option } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Evidence } from "../src/evidence.js"
import { sources } from "../src/skills.js"
import { Tools } from "../src/tools.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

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
async function standard(subquestions: readonly { id: string; text: string }[] = SUBQUESTIONS, paper = PAPER) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-critic-budget-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, paper)
  const added = await Add.add(store, { file }, { ...call("session-lead"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call("session-lead"), {
    question: "Why did wage inequality rise?",
    scope: { in: ["United States"], out: [] },
    subquestions,
    criteria: [],
    plan: "Read the labour economics literature.",
    effort: "standard",
  })
  const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
  const hooks: Record<string, (event: any) => Effect.Effect<void, unknown>> = {}
  const interrupted: string[] = []
  const tools = new Map<string, { execute: (input: any, context: any) => Effect.Effect<any, unknown> }>()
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
          // As core does: every hook of a name runs, in registration order.
          const earlier = hooks[`tool.${name}`]
          hooks[`tool.${name}`] =
            earlier === undefined ? callback : (event) => Effect.andThen(earlier(event), callback(event))
        }),
      transform: (build: (editor: unknown) => void) =>
        Effect.sync(() =>
          build({
            namespace: () => {},
            add: (tool: { name: string; options: { namespace: string } }) =>
              tools.set(`${tool.options.namespace}_${tool.name}`, tool as never),
          }),
        ),
    },
  }
  await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
  let n = 0
  const join = (session: string) => sessions.set(session, { parentID: "session-lead", tokens: none })
  const spend = (session: string) =>
    Receipt.model(store, call(session, started.run), new Date().toISOString(), model((n += 1)))
  /** A tool call as core makes it: the before hooks, the tool, then the after hooks. The text the model is sent. */
  const use = (tool: string, input: unknown, sessionID: string, agent: string) => {
    const id = `call-${(calls += 1)}`
    const event = { tool, input, sessionID, agent, id, messageID: "message-1", codemode: false }
    const text = (content: unknown) =>
      typeof content === "string" ? content : (content as { text: string }[]).map((item) => item.text).join("\n")
    return Effect.runPromise(
      hooks["tool.execute.before"]!(event).pipe(
        Effect.andThen(
          tools
            .get(tool)!
            .execute(input, event)
            .pipe(
              Effect.map((result): any => ({ ...event, status: "completed", result })),
              Effect.catch((error) => Effect.succeed({ ...event, status: "error", error } as any)),
              Effect.tap((settled) => hooks["tool.execute.after"]!(settled)),
              Effect.map((settled) =>
                settled.status === "completed" ? text(settled.result.content) : `refused: ${settled.error.message}`,
              ),
            ),
        ),
        Effect.catch((error: unknown) => Effect.succeed(`refused: ${(error as Error).message}`)),
      ),
    )
  }
  return {
    store,
    started,
    short,
    interrupted,
    join,
    /** A model call the session makes, kept on the record as capture keeps it. */
    spend,
    use,
    /** A prompt to the session: a new task, or a follow-up. */
    prompted: (sessionID: string) => Effect.runPromise(hooks["session.prompt"]!({ sessionID })),
    /** Sets the session's input tokens so far, as OpenCode counts them. */
    tokens: (session: string, input: number) =>
      sessions.set(session, { parentID: "session-lead", tokens: { ...none, input } }),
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
        wordings: ["variance decomposition appendix", "reweighting counterfactual"],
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
    // A lead that sends a reader per sub-question and the critic as each reader returns. Each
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

  /**
   * A critic on a stub model, one tool call per model call, driven through the hooks as core drives them. Each call's
   * receipt lands only after its tools have run, as it can on a live stream. Returns what each call was told.
   */
  async function critic(
    run: Awaited<ReturnType<typeof standard>>,
    session: string,
    act: (told: string, n: number) => readonly [string, unknown][],
  ) {
    run.join(session)
    const told: string[] = []
    while (told.length < 40 && (await run.request(session, "critic"))) {
      const replies: string[] = []
      for (const [tool, input] of act(told.at(-1) ?? "", told.length + 1))
        replies.push(await run.use(tool, input, session, "critic"))
      run.spend(session)
      told.push(replies.join("\n"))
      if (replies.length === 0) break
    }
    return told
  }

  const SEVEN = [
    ...SUBQUESTIONS,
    { id: "states", text: "Did state laws matter?" },
    { id: "firms", text: "Did firms matter?" },
    { id: "age", text: "Did ageing matter?" },
  ]
  const judging = (index: number, claims: string[]): [string, unknown] => [
    "evidence_thin",
    { subquestion: SEVEN[index]!.id, claims, verdict: "enough", reason: "The full text states it directly." },
  ]
  const owed = (run: Awaited<ReturnType<typeof standard>>) => run.budget().critic!.owed

  test("a critic that never stops searching by itself still judges before its share stops it", async () => {
    // Seven sub-questions leave each critic 12 calls. Before, one that kept searching was stopped at the twelfth with
    // no judgment, and the lead owed the sub-question another critic.
    const run = await standard(SEVEN)
    run.join("session-reader")
    const claim = run.claim(0, "session-reader")
    const told = await critic(run, "session-critic", (last) =>
      last.includes("accept only evidence_thin. Judge now")
        ? [judging(0, [claim])]
        : [["library_search", { query: "union decline" }]],
    )
    expect(told[0]).toContain("You have 11 model calls left. The last 2 accept only evidence_thin.")
    expect(told[7]).toContain("You have 4 model calls left")
    expect(told[8]).toStartWith("refused: You have spent your share")
    expect(told[9]).toStartWith("refused: You have spent your share")
    expect(told[9]).toContain("You have 2 model calls left, and they accept only evidence_thin")
    expect(told[10]).toContain("evidence judged enough")
    expect(owed(run)).not.toContain("unions")
  })

  test("a critic that ignores the count is refused everything but the judgment, and may repeat a refused one", async () => {
    const run = await standard(SEVEN)
    run.join("session-reader")
    const claim = run.claim(0, "session-reader")
    const told = await critic(run, "session-critic", (_, n) => [
      n < 11 ? ["research_claims", {}] : n === 11 ? judging(0, []) : judging(0, [claim]),
    ])
    expect(told).toHaveLength(12)
    // The refusal names the claims, so the last call can judge them.
    expect(told[10]).toStartWith("refused: ")
    expect(told[10]).toContain(claim)
    expect(told[10]).toContain("You have 1 model call left")
    expect(told[11]).toContain("evidence judged enough")
    expect(told[11]).toContain("this was your last model call")
    expect(owed(run)).not.toContain("unions")

    const other = await critic(run, "session-critic-2", () => [["research_claims", {}]])
    expect(other).toHaveLength(12)
    expect(other[9]).not.toContain("refused")
    expect(other[10]).toStartWith("refused: Your last model calls accept only evidence_thin")
    expect(other[11]).toStartWith("refused: Your last model calls accept only evidence_thin")
    expect(run.interrupted).toEqual(["session-critic", "session-critic-2"])
  })

  test("one critic sent for several sub-questions has one share, and may judge them all in one last reply", async () => {
    const run = await standard(SEVEN)
    run.join("session-reader")
    const claims = [0, 1, 2].map((index) => run.claim(index, "session-reader"))
    const told = await critic(run, "session-critic", (last) =>
      last.includes("Judge now every sub-question")
        ? claims.map((claim, index) => judging(index, [claim]))
        : last.includes("evidence judged")
          ? []
          : [["library_grep", { pattern: "union" }]],
    )
    expect(told[10]!.match(/evidence judged enough/g)).toHaveLength(3)
    expect(owed(run)).toEqual(["minimum", "states", "firms", "age"])
    // One judgment per call covers only as many as there are calls left: the rest stays owed, and says so.
    const second = await standard(SEVEN)
    second.join("session-reader")
    const again = [0, 1, 2].map((index) => second.claim(index, "session-reader"))
    let judged = 0
    await critic(second, "session-critic", (_, n) => [
      n < 11 ? ["library_grep", { pattern: "union" }] : judging(judged, [again[judged++]!]),
    ])
    expect(owed(second)).toEqual(["technology", "minimum", "states", "firms", "age"])
  })

  test("a claim stands on a library_search receipt alone", async () => {
    const run = await standard(SEVEN)
    run.join("session-reader")
    const claim = run.claim(0, "session-reader")
    const told = await critic(run, "session-critic", (last, n) =>
      n === 1
        ? [["library_search", { query: "union decline small effect" }]]
        : n === 2
          ? [
              [
                "evidence_stands",
                { claim, searched: [/receipt-[0-9a-f]+/.exec(last)![0]], reason: "Nothing disputes it." },
              ],
              judging(0, [claim]),
            ]
          : [],
    )
    expect(told[1]).toContain(`claim ${claim} stands`)
    expect(told[1]).toContain("evidence judged enough")
    expect(
      Evidence.status(run.store.graph(), run.started.run)
        .open.map((item) => item.detail)
        .join(),
    ).not.toContain(claim)
  })

  test("a critic about to run out of input tokens is told so, and keeps its last calls for the judgment", async () => {
    const run = await standard()
    run.join("session-reader")
    const claim = run.claim(0, "session-reader")
    const share = run.budget().critic!.tokens!
    const session = "session-critic"
    run.join(session)
    // 21 calls allowed, but each sends just over a fifth of the token share.
    const size = Math.ceil(share / 5) + 1
    const at = async (n: number) => {
      run.tokens(session, n * size)
      const sent = await run.request(session, "critic")
      return sent
    }
    for (const n of [0, 1]) {
      expect(await at(n)).toBe(true)
      run.spend(session)
    }
    expect(await at(2)).toBe(true)
    // The third call's input is not counted yet: two fifths are known, and this call takes a third.
    expect(await run.use("research_claims", {}, session, "critic")).toContain("You have 1 model call left")
    run.spend(session)
    expect(await at(3)).toBe(true)
    expect(await run.use("research_claims", {}, session, "critic")).toStartWith("refused: Your last model calls")
    expect(await run.use(...judging(0, [claim]), session, "critic")).toContain("evidence judged enough")
  })

  test("only a critic with a share hears a count", async () => {
    const run = await standard()
    run.join("session-reader")
    expect(await run.use("library_grep", { pattern: "union" }, "session-reader", "reader")).not.toContain("model call")
    expect(await run.use("library_grep", { pattern: "union" }, "session-lead", "research")).not.toContain("model call")
  })
})

describe("a reader's share of the time", () => {
  const MINUTE = 60_000
  /** A standard run: its wrap-up starts 27 minutes after `start`. `at` sets the clock to a number of minutes into it. */
  async function timed() {
    const run = await standard()
    const start = Date.parse(run.store.graph().ofKind("receipt").at(-1)!.revision.body.at.started)
    run.join("session-reader")
    return { ...run, at: (minutes: number) => setSystemTime(new Date(start + minutes * MINUTE)) }
  }
  afterEach(() => void setSystemTime())

  test("a reader may use half the time left, searches for three quarters of it, and then only writes", async () => {
    const run = await timed()
    // 20 minutes are left at minute 7: 10 for this reader, 7.5 of them for searching and reading.
    run.at(7)
    expect(await run.request("session-reader", "reader")).toBe(true)
    const early = await run.use("library_search", { query: "union" }, "session-reader", "reader")
    expect(early).toContain("You may search and read for about 7 more minutes.")
    run.at(14)
    expect(await run.use("library_search", { query: "union" }, "session-reader", "reader")).toContain(
      "less than a minute",
    )
    run.at(14.6)
    const late = await run.use("library_search", { query: "union" }, "session-reader", "reader")
    expect(late).toStartWith("refused: Your time for searching and reading is over.")
    // What it has read it may still quote and claim, and it may still list the sources.
    for (const tool of ["evidence_quote", "evidence_claim", "evidence_gap", "library_sources"])
      expect(await run.allowed(tool, {}, "session-reader", "reader")).toBe(true)
    // The lead and the critic have no such share.
    run.join("session-critic")
    expect(await run.allowed("library_search", {}, "session-critic", "critic")).toBe(true)
    expect(await run.allowed("library_search", {}, "session-lead", "research")).toBe(true)
    expect(await run.request("session-reader", "reader")).toBe(true)
    expect(run.interrupted).toEqual([])
  })

  test("a reader past its time is stopped, but never before three calls to write what it has", async () => {
    const run = await timed()
    run.at(7)
    expect(await run.request("session-reader", "reader")).toBe(true)
    // One slow call, such as a summary of its context, took all of its time.
    run.at(18)
    for (const _ of [1, 2, 3]) expect(await run.request("session-reader", "reader")).toBe(true)
    expect(await run.request("session-reader", "reader")).toBe(false)
    expect(run.interrupted).toEqual(["session-reader"])
    // The next reader takes half of what is left now, 9 minutes.
    run.join("session-reader-2")
    expect(await run.request("session-reader-2", "reader")).toBe(true)
    expect(await run.use("library_grep", { pattern: "union" }, "session-reader-2", "reader")).toContain(
      "about 3 more minutes",
    )
  })

  test("a reader sent again starts on a new share, and a run past its wrap-up gives none", async () => {
    const run = await timed()
    run.at(7)
    expect(await run.request("session-reader", "reader")).toBe(true)
    run.at(15)
    expect(await run.allowed("library_search", {}, "session-reader", "reader")).toBe(false)
    await run.prompted("session-reader")
    expect(await run.request("session-reader", "reader")).toBe(true)
    expect(await run.allowed("library_search", {}, "session-reader", "reader")).toBe(true)
    run.at(28)
    run.join("session-reader-2")
    expect(await run.request("session-reader-2", "reader")).toBe(true)
    expect(await run.refusal("library_search", {}, "session-reader-2", "reader")).toContain("has reached its budget")
  })
})

describe("the sources held", () => {
  test("a tool and the protocol's result list them, spend nothing and write nothing", async () => {
    const run = await standard()
    const seq = run.store.graph().lastSeq
    const listed = await run.use("library_sources", {}, "session-lead", "research")
    expect(listed).toMatch(
      /^The library holds 1 source:\n- [0-9a-z]{4,}: Untitled local file \(n\.d\.\)\. Begins "Wage inequality"$/,
    )
    expect(run.store.graph().lastSeq).toBe(seq)
    // Still listed once searching has stopped for a reader.
    run.join("session-reader")
    for (let n = 0; n < 150; n += 1) run.spend("session-reader")
    expect(await run.allowed("library_search", {}, "session-reader", "reader")).toBe(false)
    expect(await run.allowed("library_sources", {}, "session-reader", "reader")).toBe(true)
    const protocol = await run.use(
      "research_protocol",
      {
        question: "Why?",
        scope: { in: [], out: [] },
        subquestions: [SUBQUESTIONS[0]],
        criteria: [],
        plan: "Read.",
        effort: "fast",
      },
      "session-lead",
      "research",
    )
    expect(protocol).toContain(listed)
    // A long library is read on from where the list ended.
    expect(await run.use("library_sources", { from: 2 }, "session-lead", "research")).toBe(
      "The library holds 1 source:",
    )
  })
})

describe("the quote tool", () => {
  const table = (title: string) =>
    ["# Gardens", "", `${title}Region  2031  2032`, "North  1,204  1,311", "South  2,518  2,497"].join("\n")

  /** What the reader is told of the first row, and what the critic then reads of the claim on it. */
  async function quoted(paper: string) {
    const run = await standard(SUBQUESTIONS, paper)
    run.join("session-reader")
    run.join("session-critic")
    const told = await run.use("evidence_quote", { address: `${run.short}:1/p1/s1` }, "session-reader", "reader")
    const claimed = await run.use(
      "evidence_claim",
      {
        text: "1,311 thousand households in the north had a garden in 2032.",
        evidence: [{ fragment: /fragment (\S+)/.exec(told)![1]!, role: "supports" }],
        subquestion: "unions",
      },
      "session-reader",
      "reader",
    )
    expect(claimed).not.toContain("refused")
    return { told, read: await run.use("research_claims", {}, "session-critic", "critic") }
  }

  test("a table row comes with its title and headings, for the reader and for whoever reads the claim", async () => {
    const { told, read } = await quoted(table("Table 3: Households with a garden, in thousands\n"))
    for (const text of [told, read]) {
      expect(text).toContain("Table title: Table 3: Households with a garden, in thousands")
      expect(text).toMatch(/Column headings: Region\s+2031\s+2032/)
    }
    expect(told).not.toContain("is not known from the source here")
  })

  test("a row whose table has no title says so, and what to do about it", async () => {
    const { told, read } = await quoted(table(""))
    for (const text of [told, read]) expect(text).toContain("Table title: not found in the source")
    expect(told).toContain("is not known from the source here")
  })

  test("a quoted sentence of prose comes as it did", async () => {
    expect((await quoted(PAPER)).told).not.toContain("Table title")
  })
})
