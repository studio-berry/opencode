import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Layout, Store } from "@opencode/research-store"
import { Research } from "@opencode/schema/research"
import { DateTime, Effect, Exit, Schema } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Api } from "../src/api.js"
import { Evidence } from "../src/evidence.js"
import { Harness } from "../src/harness.js"
import { Integrity } from "../src/integrity.js"
import { sources } from "../src/skills.js"
import { Tools } from "../src/tools.js"

// The research API's RPC (#177): a client starts a run, reads its status and its answer without a terminal.

setDefaultTimeout(30_000)

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
  "",
  "Union density fell from 35% to 11% between 1979 and 2019.",
].join("\n")

const plan = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session: string, run = "none", agent = "reader"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: agent } },
})

type Handlers = Record<string, (input: unknown, context: unknown) => Effect.Effect<any, any>>

/**
 * The research plugin's API and tools against a fake host: sessions it creates are kept in memory, prompts are
 * recorded and never reach a model. The record is opened only once something creates it, as the plugin does.
 */
async function host() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-api-"))
  made.push(directory)
  let store: Store.Store | undefined
  const open = () => {
    if (store === undefined) {
      store = Store.open(directory, { projectId: "project-1" })
      opened.push(store)
    }
    return store
  }
  const existing = () => store ?? (fs.existsSync(Layout.of(directory).database) ? open() : undefined)
  const sessions = new Map<string, any>()
  const prompts: { sessionID: string; text: string }[] = []
  const tools = new Map<string, any>()
  let handlers: Handlers | undefined
  const ctx = {
    location: { directory, project: { id: "project-1" } },
    permission: { assert: () => Effect.void },
    rpc: {
      register: (definition: { id: string }, registered: Handlers) =>
        Effect.sync(() => {
          expect(definition.id).toBe("opencode.research")
          handlers = registered
          return { events: { emit: () => Effect.void } }
        }),
    },
    session: {
      create: (input: Record<string, unknown>) =>
        Effect.sync(() => {
          const id = `ses-${sessions.size + 1}`
          sessions.set(id, { id, ...input, cost: 0.25, tokens: none, time: {} })
          return sessions.get(id)
        }),
      prompt: (input: { sessionID: string; text: string }) =>
        Effect.sync(() => {
          prompts.push(input)
          const session = sessions.get(input.sessionID)
          session.time = { busy: DateTime.makeUnsafe(Date.now()) }
          return {}
        }),
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        return session === undefined ? Effect.fail(new Error(`no session ${sessionID}`)) : Effect.succeed(session)
      },
      hook: () => Effect.void,
    },
    tool: {
      hook: () => Effect.void,
      transform: (edit: (editor: any) => void) =>
        Effect.sync(() => edit({ namespace: () => {}, add: (tool: { name: string }) => tools.set(tool.name, tool) })),
    },
  }
  const installed = await Effect.runPromise(Tools.install(ctx as never, open, existing) as Effect.Effect<any>)
  await Effect.runPromise(Api.install(ctx as never, existing, installed.status) as Effect.Effect<unknown>)
  const rpc = (method: string, input: unknown) =>
    Effect.runPromiseExit(
      handlers![method](input, { error: (type: string, message: string) => ({ type, message }) }),
    ).then((exit) => {
      if (Exit.isSuccess(exit)) return { ok: true as const, value: exit.value }
      const failure = exit.cause.reasons.find((reason) => reason._tag === "Fail")
      if (failure === undefined || failure._tag !== "Fail") throw new Error(String(exit.cause))
      return { ok: false as const, error: failure.error as { type: string; message: string } }
    })
  const execute = (name: string, input: unknown, sessionID: string, agent: string) =>
    Effect.runPromise(
      tools.get(name).execute(input, { sessionID, agent, id: `tool-${(calls += 1)}`, messageID: "m" }) as Effect.Effect<
        any,
        unknown
      >,
    )
  return { directory, sessions, prompts, rpc, execute, open }
}

/** A finished run in the record, led by `lead`: one quoted claim the critic judged enough, and an answer citing it. */
async function answered(store: Store.Store, directory: string, lead: string) {
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call("ses-reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call(lead, "none", "research"), plan)
  const quoted = Evidence.quote(store, call("ses-reader", started.run), { address: `${short}:1/p2/s1` })
  const claimed = Evidence.claim(store, call("ses-reader", started.run), {
    text: "Union density fell by about two thirds.",
    evidence: [{ fragment: quoted.fragment, role: "supports" }],
    subquestion: "unions",
  })
  const group = Integrity.thinGroups(store.graph(), started.run).find((item) => item.key === "subquestion:unions")
  const critic = call("ses-critic", started.run, "critic")
  Evidence.thin(
    store,
    { ...critic, skills: sources("critic") },
    {
      subquestion: "unions",
      claims: group?.claims.map((claim) => claim.objectId) ?? [],
      verdict: "enough",
      reason: "The full text states the figures directly.",
    },
  )
  const written = Evidence.answer(store, call("ses-writer", started.run, "writer"), {
    sentences: [{ text: "Union density fell from 35% to 11% between 1979 and 2019.", claim: claimed.claim }],
  })
  return { run: started.run, answer: written.answer }
}

describe("research API", () => {
  test("start opens an unattended research session held to its effort, and sends the run's prompt", async () => {
    const api = await host()
    const started = await api.rpc("start", { question: "Why did wage inequality rise?", effort: "deep" })
    expect(started).toEqual({
      ok: true,
      value: { id: "ses-1", sessionID: "ses-1", directory: api.directory },
    })
    const session = api.sessions.get("ses-1")
    expect(session.agent).toBe("research")
    expect(session.location).toEqual({ directory: api.directory })
    expect(session.metadata).toEqual({ unattended: true, [Research.EFFORT]: "deep" })
    expect(api.prompts).toEqual([{ sessionID: "ses-1", text: Api.prompt("Why did wage inequality rise?") }])
    expect(api.prompts[0].text).toContain("Why did wage inequality rise?")
  })

  test("a run still scoping reports its session without creating a record", async () => {
    const api = await host()
    await api.rpc("start", { question: "Why did wage inequality rise?" })
    expect(api.sessions.get("ses-1").metadata).toEqual({ unattended: true })
    const status = await api.rpc("status", { id: "ses-1" })
    expect(status).toEqual({
      ok: true,
      value: {
        id: "ses-1",
        sessionID: "ses-1",
        running: true,
        stage: "scoping",
        open: [],
        unfinished: [],
        denied: [],
        cost: { usd: 0.25, sessions: 1, unread: 0 },
      },
    })
    // The record is created only on the first research call, never by reading a status.
    expect(fs.existsSync(path.join(api.directory, ".research"))).toBe(false)
    expect((await api.rpc("answer", { id: "ses-1" })).ok).toBe(false)
    expect(fs.existsSync(path.join(api.directory, ".research"))).toBe(false)
  })

  test("an id nobody knows is not found", async () => {
    const api = await host()
    expect(await api.rpc("status", { id: "ses-missing" })).toEqual({
      ok: false,
      error: { type: "not_found", message: "no research run has the id ses-missing" },
    })
    expect(await api.rpc("answer", { id: "ses-missing" })).toEqual({
      ok: false,
      error: { type: "not_found", message: "no answer yet for the research run ses-missing" },
    })
  })

  test("an ordinary session and ids that only tag revisions outside a run are not research runs", async () => {
    const api = await host()
    api.sessions.set("ses-chat", {
      id: "ses-chat",
      agent: "build",
      location: { directory: api.directory },
      cost: 9,
      tokens: none,
      time: {},
    })
    expect(await api.rpc("status", { id: "ses-chat" })).toMatchObject({ ok: false, error: { type: "not_found" } })
    await api.rpc("start", { question: "Why did wage inequality rise?" })
    await answered(api.open(), api.directory, "ses-1")
    expect(await api.rpc("status", { id: "none" })).toMatchObject({ ok: false, error: { type: "not_found" } })
  })

  test("an answered run read hours later is held to the budget its answer recorded, not the clock", async () => {
    const api = await host()
    await api.rpc("start", { question: "Why did wage inequality rise?" })
    await answered(api.open(), api.directory, "ses-1")
    setSystemTime(new Date(Date.now() + 3 * 60 * 60 * 1000))
    try {
      const later = await api.rpc("status", { id: "ses-1" })
      if (!later.ok) throw new Error(later.error.message)
      const budget = (later.value as Research.Status).budget as { minutes: { used: number }; over: boolean }
      expect(budget.minutes.used).toBeLessThan(60)
      expect(budget.over).toBe(false)
    } finally {
      setSystemTime()
    }
  })

  test("an answered run reports its account and cost, by session or by run id, and serves its answer", async () => {
    const api = await host()
    await api.rpc("start", { question: "Why did wage inequality rise?" })
    for (const id of ["ses-reader", "ses-critic", "ses-writer"])
      api.sessions.set(id, { id, parentID: "ses-1", cost: 0.5, tokens: none, time: {} })
    const done = await answered(api.open(), api.directory, "ses-1")
    const bySession = await api.rpc("status", { id: "ses-1" })
    if (!bySession.ok) throw new Error(bySession.error.message)
    const status = bySession.value as Research.Status
    expect(status.stage).toBe("answered")
    expect(status.run).toBe(done.run)
    expect(status.answer).toBe(done.answer)
    expect(status.effort).toBe("fast")
    expect(status.question).toBe(plan.question)
    expect(status.account).toEqual({ asked: ["unions"], answered: ["unions"], disclosed: [], missing: [] })
    expect(status.denied).toEqual([])
    // The lead and the three sessions that worked in the run.
    expect(status.cost).toEqual({ usd: 1.75, sessions: 4, unread: 0 })
    expect((status.budget as { modelCalls: { used: number } }).modelCalls.used).toBe(0)
    // Every field is one the HTTP route's schema accepts.
    expect(() => Schema.decodeUnknownSync(Research.Status)(JSON.parse(JSON.stringify(status)))).not.toThrow()

    const byRun = await api.rpc("status", { id: done.run })
    expect(byRun.ok && (byRun.value as Research.Status)).toMatchObject({
      id: done.run,
      sessionID: "ses-1",
      run: done.run,
    })

    const view = await api.rpc("answer", { id: "ses-1" })
    expect(view.ok && view.value.answer).toBe(done.answer)
    expect(view.ok && view.value.view.sentences[0].text).toBe(
      "Union density fell from 35% to 11% between 1979 and 2019.",
    )
    const html = await api.rpc("answer", { id: done.run, format: "html" })
    expect(html.ok && html.value.text).toStartWith("<!DOCTYPE html>")
    const markdown = await api.rpc("answer", { id: done.run, format: "markdown" })
    expect(markdown.ok && markdown.value.text).toContain("Union density fell from 35% to 11%")
  })

  test("a run started with an effort writes its protocol at that effort, whatever the lead asks", async () => {
    const api = await host()
    await api.rpc("start", { question: "Why did wage inequality rise?", effort: "deep" })
    const written = await api.execute("protocol", plan, "ses-1", "research")
    expect(written.content).toContain("at effort deep")
    const protocol = Evidence.protocolOf(api.open().graph(), written.output.run)
    expect(protocol?.body.effort).toBe("deep")
    expect(protocol?.body.budgets).toEqual({ ...Evidence.budgets("deep"), ...Harness.budgets() })
  })
})
