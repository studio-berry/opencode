import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test"
import { Receipt, Script } from "@opencode/research-library"
import { Replay, Store } from "@opencode/research-store"
import { Effect, Exit, Option, Schema, Scope } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Capture } from "../src/capture.js"
import { Evidence } from "../src/evidence.js"
import { Tools } from "../src/tools.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

setDefaultTimeout(30_000)

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const directory = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "research-capture-"))
  made.push(dir)
  return dir
}

let calls = 0
const call = (session: string, run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "research" } },
})

const plan = (effort: "fast" | "standard" | "deep") => ({
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort,
})

const model = (bytes: string, response?: string) => ({
  provider: "fake",
  model: "fake-1",
  request: new TextEncoder().encode(bytes),
  ...(response === undefined ? {} : { response: new TextEncoder().encode(response) }),
})

const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const tokens = (input: number, read = 0, write = 0, output = 0) => ({
  input,
  output,
  reasoning: 0,
  cache: { read, write },
})

describe("budgets", () => {
  test("a deep run is the run the gates were sized for: 8 x 12 sources, 3 passes, 60 min, 500 calls, 60M tokens", () => {
    expect(Evidence.budgets("deep")).toEqual({
      subquestions: 8,
      sourcesPerSubquestion: 12,
      readFullText: true,
      gapRounds: 3,
      minutes: 60,
      modelCalls: 500,
      inputTokens: 60_000_000,
      reserve: 0.1,
      critic: 0.35,
      review: 0.1,
    })
  })

  test("status counts the run's captured model calls and minutes, and says when the budget is spent", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const at = Date.parse(store.graph().ofKind("receipt").at(-1)!.revision.body.at.started)
    expect(Evidence.status(store.graph(), started.run, new Date(at)).budget).toEqual({
      minutes: { used: 0, limit: 10, wrapUp: 9 },
      modelCalls: { used: 0, limit: 60, wrapUp: 54, readersStop: 35, missing: 0 },
      // One sub-question, not yet judged: a third of the budget before the wrap-up is the critic's.
      critic: { owed: ["unions"], calls: 19, tokens: 630_000 },
      readersOver: false,
      readersStopped: false,
      over: false,
      exhausted: false,
    })
    for (let n = 0; n < 54; n += 1)
      Receipt.model(store, call("session-reader", started.run), new Date(at).toISOString(), model(`r${n}`, `a${n}`))
    // A call in another run is not this run's.
    Receipt.model(store, call("session-other", "run-other"), new Date(at).toISOString(), model("x", "y"))
    // At the wrap-up point (the limit less its 10% reserve) the run stops researching; the limit itself stops it.
    expect(Evidence.status(store.graph(), started.run, new Date(at)).budget).toMatchObject({
      modelCalls: { used: 54, limit: 60, wrapUp: 54 },
      over: true,
      exhausted: false,
    })
    for (let n = 54; n < 60; n += 1)
      Receipt.model(store, call("session-reader", started.run), new Date(at).toISOString(), model(`r${n}`, `a${n}`))
    expect(Evidence.status(store.graph(), started.run, new Date(at)).budget).toMatchObject({
      modelCalls: { used: 60, limit: 60 },
      over: true,
      exhausted: true,
    })
    // Minutes start the wrap-up but never stop a model call: they keep counting after a run.
    const late = Evidence.status(store.graph(), started.run, new Date(at + 11 * 60_000)).budget
    expect(late.minutes).toEqual({ used: 11, limit: 10, wrapUp: 9 })
  })
})

describe("budget enforcement", () => {
  test("once a run's budget is spent, searching, reading, readers and critics are refused, and the writer is not", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    let before: ((event: any) => Effect.Effect<void, unknown>) | undefined
    const ctx = {
      location: { directory: "/unused", project: { id: "project-1" } },
      permission: {},
      session: { get: () => Effect.succeed({ parentID: undefined, tokens: none }), hook: () => Effect.void },
      tool: {
        hook: (name: string, callback: typeof before) =>
          Effect.sync(() => {
            if (name === "execute.before") before = callback
          }),
        transform: () => Effect.void,
      },
    }
    await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
    const allowed = (tool: string, input: unknown = {}, sessionID = "session-lead") =>
      Effect.runPromise(
        before!({ tool, input, sessionID }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      )
    expect(await allowed("library_find")).toBe(true)
    // 54 of 60 calls: the wrap-up point.
    for (let n = 0; n < 54; n += 1)
      Receipt.model(store, call("session-lead", started.run), new Date().toISOString(), model(`r${n}`, `a${n}`))
    expect(await allowed("library_find")).toBe(false)
    expect(await allowed("library_read")).toBe(false)
    expect(await allowed("subagent", { agent: "reader" })).toBe(false)
    expect(await allowed("subagent", { agent: "critic" })).toBe(false)
    expect(await allowed("subagent", { agent: "writer" })).toBe(true)
    expect(await allowed("research_status")).toBe(true)
    // A session in no run is not limited by another run's budget.
    expect(await allowed("library_find", {}, "session-other")).toBe(true)
  })
})

describe("budget stop", () => {
  /** The research plugin's hooks against a fake host whose sessions record what was interrupted. */
  async function host(
    store: Store.Store | undefined,
    sessions: Map<string, { parentID?: string; tokens: unknown }>,
    open: () => Store.Store = () => store!,
  ) {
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
        // As core does: the interrupt is accepted at once, and lands on the session's turn a moment later.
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
    await Effect.runPromise(Tools.install(ctx as never, open, () => store) as Effect.Effect<unknown>)
    /** True when the model call would be sent; false when the hook holds it until its turn is interrupted. */
    const request = async (sessionID: string, agent: string, kind = "primary", hook = "session.http.request") =>
      Option.isSome(
        await Effect.runPromise(
          Effect.timeoutOption(
            hooks[hook]!({
              sessionID,
              agent,
              kind,
              model: { id: "fake-1", providerID: "fake" },
              request: new Request("https://model.test/v1", { method: "POST", body: "{}" }),
              frame: "{}",
            }) as Effect.Effect<void>,
            "200 millis",
          ),
        ),
      )
    const allowed = (tool: string, input: unknown, sessionID: string) =>
      Effect.runPromise(
        hooks["tool.execute.before"]!({ tool, input, sessionID }).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      )
    return { request, allowed, interrupted }
  }

  const team = () =>
    new Map<string, { parentID?: string; tokens: unknown }>([
      ["session-lead", { tokens: none }],
      ["session-reader", { parentID: "session-lead", tokens: none }],
      ["session-writer", { parentID: "session-lead", tokens: none }],
    ])

  test("past the wrap-up point readers and critics are stopped; at the limit every session is, once; an answer frees the lead", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const sessions = team()
    for (const id of sessions.keys())
      Receipt.model(store, call(id, started.run), new Date().toISOString(), model(id, "ok"))
    const run = await host(store, sessions)
    expect(await run.request("session-reader", "reader")).toBe(true)
    // 1.8M of 2M input tokens: the wrap-up point.
    sessions.set("session-reader", { parentID: "session-lead", tokens: tokens(100_000, 1_700_000) })
    expect(await run.request("session-reader", "reader")).toBe(false)
    expect(await run.request("session-writer", "writer")).toBe(true)
    expect(await run.request("session-lead", "research")).toBe(true)
    // A title or compaction call runs outside the session's turn: it is counted, never interrupted.
    expect(await run.request("session-reader", "reader", "title")).toBe(true)
    expect(run.interrupted).toEqual(["session-reader"])
    // The limit: no model call of the run, the writer's and the lead's included, over HTTP or a WebSocket.
    sessions.set("session-reader", { parentID: "session-lead", tokens: tokens(100_000, 1_900_000) })
    expect(await run.request("session-writer", "writer", "primary", "session.experimental.ws.send")).toBe(false)
    expect(await run.request("session-lead", "research")).toBe(false)
    expect(run.interrupted).toEqual(["session-reader", "session-writer", "session-lead"])
    expect(await run.allowed("subagent", { agent: "writer" }, "session-lead")).toBe(false)
    // Each session is stopped once: a lead the researcher prompts again is theirs to continue.
    expect(await run.request("session-lead", "research")).toBe(true)
    expect(run.interrupted).toHaveLength(3)
    // Once the run has an answer, its budget no longer binds the lead's chat.
    Evidence.answer(
      store,
      call("session-writer", started.run),
      { sentences: [{ text: "Nothing yet." }] },
      { input: 100_000, cacheRead: 1_900_000, cacheWrite: 0, output: 0, sessions: 3, unread: 0 },
    )
    expect(await run.allowed("library_find", {}, "session-lead")).toBe(true)
  })

  test("minutes start the wrap-up but never interrupt", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    Evidence.protocol(store, call("session-lead"), plan("fast"))
    const run = await host(store, team())
    const minute = Date.parse(store.graph().ofKind("receipt").at(-1)!.revision.body.at.started)
    setSystemTime(new Date(minute + 9 * 60_000))
    try {
      expect(await run.allowed("library_find", {}, "session-reader")).toBe(false)
      expect(await run.request("session-reader", "reader")).toBe(true)
    } finally {
      setSystemTime()
    }
    expect(run.interrupted).toEqual([])
  })

  test("a project with no record gets none from the budget checks", async () => {
    const dir = directory()
    const sessions = team()
    const run = await host(undefined, sessions, () => {
      throw new Error("the record was created")
    })
    expect(await run.request("session-reader", "reader")).toBe(true)
    expect(await run.allowed("subagent", { agent: "writer" }, "session-lead")).toBe(true)
    expect(fs.existsSync(path.join(dir, ".research"))).toBe(false)
  })

  test("the lead cannot send the writer while a sub-question is neither answered nor disclosed", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    Evidence.protocol(store, call("session-lead"), plan("fast"))
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
    const run = await host(store, sessions)
    expect(await run.allowed("subagent", { agent: "writer" }, "session-lead")).toBe(false)
    expect(await run.allowed("subagent", { agent: "reader" }, "session-lead")).toBe(true)
    // Past the wrap-up point what is left is disclosed as unfinished, so the writer may go.
    sessions.set("session-lead", { tokens: tokens(1_900_000) })
    expect(await run.allowed("subagent", { agent: "writer" }, "session-lead")).toBe(true)
  })
})

describe("library_find's limit", () => {
  test("a number or numeric string, rounded and capped at 50; anything else is refused", () => {
    expect(Tools.findLimit(undefined)).toBe(20)
    expect(Tools.findLimit(5)).toBe(5)
    expect(Tools.findLimit("5")).toBe(5)
    expect(Tools.findLimit(" 7.6 ")).toBe(8)
    expect(Tools.findLimit(500)).toBe(50)
    expect(Tools.findLimit("five")).toBeUndefined()
    expect(Tools.findLimit(0)).toBeUndefined()
    expect(Tools.findLimit("")).toBeUndefined()
  })

  test("provider: auto, one provider, or several each once; a comma list from Code Mode reads the same", () => {
    expect(Tools.askedOf(undefined)).toBe("auto")
    expect(Tools.askedOf("auto")).toBe("auto")
    expect(Tools.askedOf(" EuropePMC ")).toBe("europepmc")
    expect(Tools.askedOf(["openalex", "europepmc", "openalex"])).toEqual(["openalex", "europepmc"])
    expect(Tools.askedOf("openalex, clinicaltrials")).toEqual(["openalex", "clinicaltrials"])
    expect(Tools.askedOf(["openalex"])).toBe("openalex")
    expect(Tools.askedOf("pubmed")).toBeUndefined()
    expect(Tools.askedOf(["openalex", 3])).toBeUndefined()
    expect(Tools.askedOf([])).toBeUndefined()
    expect(Tools.askedOf(5)).toBeUndefined()
  })

  test("a count's schema reads a numeric string as its number, so the call is not refused before it runs", () => {
    const input = Schema.Struct({ limit: Schema.optional(Tools.Count) })
    expect(Schema.decodeUnknownSync(input)({ limit: "10" })).toEqual({ limit: 10 })
    expect(Schema.decodeUnknownSync(input)({ limit: 10 })).toEqual({ limit: 10 })
    expect(Schema.decodeUnknownSync(input)({})).toEqual({})
    expect(() => Schema.decodeUnknownSync(input)({ limit: "ten" })).toThrow()
  })
})

describe("library_find and the databases the user allows", () => {
  test("refuses one that is turned off, naming what may be searched, before anything is asked", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const tools: { name: string; execute: (input: unknown, tool: unknown) => Effect.Effect<unknown, Error> }[] = []
    const ctx = {
      location: { directory: "/unused", project: { id: "project-1" } },
      permission: {},
      session: { get: () => Effect.succeed({ parentID: undefined, tokens: none }), hook: () => Effect.void },
      tool: {
        hook: () => Effect.void,
        transform: (edit: (editor: unknown) => void) =>
          Effect.sync(() =>
            edit({ namespace: () => {}, add: (tool: (typeof tools)[number]) => void tools.push(tool) }),
          ),
      },
    }
    await Effect.runPromise(
      Tools.install(
        ctx as never,
        () => store,
        undefined,
        Effect.succeed(["crossref" as const]),
      ) as Effect.Effect<unknown>,
    )
    const find = tools.find((tool) => tool.name === "find")!
    const error = await Effect.runPromise(
      find.execute({ query: "q", provider: "europepmc,crossref" }, {}).pipe(Effect.flip),
    )
    expect(error.message).toBe("the user turned off Europe PMC in settings; this project may search Crossref")
  })
})

describe("model-call capture", () => {
  test("a model receipt stores the exact bytes, verifies, and replays from its stored response", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const ok = Receipt.model(store, call("session-lead", "run-1"), new Date().toISOString(), model("{}", "data: hi"))
    const failed = Receipt.model(store, call("session-lead", "run-1"), new Date().toISOString(), {
      ...model("{}"),
      error: "http-503",
    })
    const graph = store.graph()
    const step = graph.get(ok.receipt, "receipt").body.step
    expect(step).toMatchObject({ kind: "model", provider: "fake", model: "fake-1" })
    if (step.kind !== "model" || step.response === "none") throw new Error("expected a stored response")
    expect(new TextDecoder().decode(store.readBlob(step.response.digest))).toBe("data: hi")
    expect(graph.get(failed.receipt, "receipt").body).toMatchObject({
      step: { response: "none" },
      outcome: { status: "failed", error: "http-503" },
    })
    expect(store.verify().ok).toBe(true)
    const replayed = Replay.run(store, { run: "run-1" })
    expect(replayed.entries.find((entry) => entry.receipt.objectId === ok.receipt.objectId)).toMatchObject({
      status: "match",
      detail: "answered from the stored response, with no model call",
    })
  })

  /** Runs the capture plugin against a fake host and returns its two hooks. */
  async function plugin(dir: string, parents: Record<string, string> = {}) {
    const hooks: Record<string, (event: any) => Effect.Effect<void>> = {}
    const ctx = {
      location: { directory: dir, project: { id: "project-1" } },
      session: {
        hook: (name: string, callback: (event: any) => Effect.Effect<void>) =>
          Effect.sync(() => {
            hooks[name] = callback
            return {}
          }),
        get: ({ sessionID }: { sessionID: string }) => Effect.succeed({ parentID: parents[sessionID] }),
      },
    }
    const scope = Effect.runSync(Scope.make())
    await Effect.runPromise(Capture.effect(ctx as never).pipe(Scope.provide(scope)) as Effect.Effect<unknown>)
    const send = async (sessionID: string, body: string, response: Response, agent = "reader", kind = "primary") => {
      const event = {
        sessionID,
        agent,
        model: { id: "fake-1", providerID: "fake" },
        kind,
        request: new Request("https://model.test/v1/chat", { method: "POST", body }),
      }
      await Effect.runPromise(hooks["http.request"]!(event))
      const after = { ...event, response }
      await Effect.runPromise(hooks["http.response"]!(after))
      // The model call reads the response the hook handed on.
      return await after.response.text()
    }
    const socket = async (
      sessionID: string,
      sent: readonly string[],
      received: readonly string[],
      agent = "reader",
    ) => {
      const base = { sessionID, agent, model: { id: "fake-1", providerID: "fake" }, kind: "primary" }
      for (const frame of sent) await Effect.runPromise(hooks["experimental.ws.send"]!({ ...base, frame }))
      for (const frame of received) await Effect.runPromise(hooks["experimental.ws.receive"]!({ ...base, frame }))
    }
    return { send, socket, close: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

  test("keeps every call of a session in a research run, child sessions included, and passes the stream on whole", async () => {
    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("deep"))
    const host = await plugin(dir, { "session-reader": "session-lead" })

    expect(await host.send("session-lead", '{"n":1}', new Response("data: one\n\n"))).toBe("data: one\n\n")
    expect(await host.send("session-reader", '{"n":2}', new Response("data: two\n\n"))).toBe("data: two\n\n")
    expect(await host.send("session-reader", '{"n":3}', new Response("busy", { status: 503 }))).toBe("busy")
    await settle()

    const receipts = store
      .graph()
      .inRun(started.run)
      .flatMap((entry) =>
        entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model" ? [entry.revision] : [],
      )
    expect(receipts.map((item) => item.context !== "none" && item.context.session)).toEqual([
      "session-lead",
      "session-reader",
      "session-reader",
    ])
    const bodies = receipts.map((item) => {
      const step = item.body.step
      if (step.kind !== "model") throw new Error("not a model step")
      return new TextDecoder().decode(store.readBlob(step.request.digest))
    })
    expect(bodies).toEqual(['{"n":1}', '{"n":2}', '{"n":3}'])
    expect(receipts.at(-1)!.body.outcome).toEqual({ status: "failed", error: "http-503" })
    expect(Evidence.status(store.graph(), started.run).budget.modelCalls).toEqual({
      used: 3,
      limit: 500,
      wrapUp: 450,
      readersStop: 292,
      missing: 0,
    })
    expect(store.verify().ok).toBe(true)
    await host.close()
  })

  test("keeps the lead's calls before its protocol for the run it then starts, and numbers every call", async () => {
    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    const host = await plugin(dir)
    // Scoping the question: no run yet. A coding session's call outside a run is not held.
    await host.send("session-lead", '{"scope":1}', new Response("data: scope\n\n"), "research")
    // The session's title is asked under the title agent while the lead scopes: it is the run's call too.
    await host.send("session-lead", '{"title":1}', new Response("{}"), "title", "title")
    await host.send("session-code", '{"code":1}', new Response("ok"), "build")
    await settle()
    expect(
      store
        .graph()
        .ofKind("receipt")
        .filter((entry) => entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model"),
    ).toHaveLength(0)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    await host.send("session-lead", '{"plan":1}', new Response("data: plan\n\n"), "research")
    await settle()
    const receipts = store
      .graph()
      .inRun(started.run)
      .flatMap((entry) =>
        entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model" ? [entry.revision] : [],
      )
    const calls = receipts.map((item) => (item.context === "none" ? "" : item.context.call))
    expect(calls).toHaveLength(3)
    expect(calls.map((id) => id.replace(/^model:[0-9a-f]+#/, ""))).toEqual(["1", "2", "3"])
    expect(Evidence.status(store.graph(), started.run).budget.modelCalls).toEqual({
      used: 3,
      limit: 60,
      wrapUp: 54,
      readersStop: 35,
      missing: 0,
    })
    await host.close()
  })

  test("keeps a call made over a provider's WebSocket: the frames sent, and those received until it ends", async () => {
    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("deep"))
    const host = await plugin(dir, { "session-reader": "session-lead" })
    await host.socket(
      "session-reader",
      ['{"type":"response.create","n":1}'],
      ['{"type":"response.output_text.delta","delta":"hi"}', '{"type":"response.completed"}'],
    )
    await host.socket("session-reader", ['{"type":"response.create","n":2}'], ['{"type":"response.failed"}'])
    const receipts = store
      .graph()
      .inRun(started.run)
      .flatMap((entry) =>
        entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model" ? [entry.revision] : [],
      )
    const read = (digest: string) => new TextDecoder().decode(store.readBlob(digest as never))
    expect(
      receipts.map((item) => {
        const step = item.body.step
        if (step.kind !== "model" || step.response === "none") throw new Error("expected a stored response")
        return { request: read(step.request.digest), response: read(step.response.digest), outcome: item.body.outcome }
      }),
    ).toEqual([
      {
        request: '{"type":"response.create","n":1}',
        response: '{"type":"response.output_text.delta","delta":"hi"}\n{"type":"response.completed"}',
        outcome: { status: "ok" },
      },
      {
        request: '{"type":"response.create","n":2}',
        response: '{"type":"response.failed"}',
        outcome: { status: "failed", error: "ws-response.failed" },
      },
    ])
    await host.close()
  })

  test("a call numbered but never kept shows as missing", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const numbered = (n: number) => {
      const base = call("session-lead", started.run)
      return { ...base, context: { ...base.context, call: `model:abcd#${n}` } }
    }
    for (const n of [1, 2, 5]) Receipt.model(store, numbered(n), new Date().toISOString(), model(`r${n}`, `a${n}`))
    expect(Evidence.status(store.graph(), started.run).budget.modelCalls).toEqual({
      used: 3,
      limit: 60,
      wrapUp: 54,
      readersStop: 35,
      missing: 2,
    })
  })

  test("keeps nothing for a session outside any run, and never creates a record", async () => {
    const empty = directory()
    const host = await plugin(empty)
    expect(await host.send("session-x", "{}", new Response("ok"))).toBe("ok")
    await settle()
    expect(fs.existsSync(path.join(empty, ".research"))).toBe(false)
    await host.close()

    const dir = directory()
    const store = Store.open(dir, { projectId: "project-1" })
    opened.push(store)
    Evidence.protocol(store, call("session-lead"), plan("fast"))
    const other = await plugin(dir)
    await other.send("session-unrelated", "{}", new Response("ok"))
    await settle()
    expect(
      store
        .graph()
        .ofKind("receipt")
        .filter((entry) => entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model"),
    ).toHaveLength(0)
    await other.close()
  })
})

const stopsModel = (budget: { exhausted?: boolean }) => budget.exhausted === true

describe("input-token budget", () => {
  const usage = (input: number, cacheRead = 0, cacheWrite = 0): Evidence.RunUsage => ({
    input,
    cacheRead,
    cacheWrite,
    output: 7,
    sessions: 1,
    unread: 0,
  })

  test("status reports fresh input, cache reads and cache writes apart, and every input token counts to the limit", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const at = new Date(Date.parse(store.graph().ofKind("receipt").at(-1)!.revision.body.at.started))
    // Without usage the token line is absent and the token limit is not checked.
    expect(Evidence.status(store.graph(), started.run, at).budget.inputTokens).toBeUndefined()
    const under = Evidence.status(store.graph(), started.run, at, usage(100_000, 1_599_999, 100_000))
    expect(under.budget.inputTokens).toEqual({
      used: 1_799_999,
      limit: 2_000_000,
      wrapUp: 1_800_000,
      readersStop: 1_170_000,
      fresh: 100_000,
      cacheRead: 1_599_999,
      cacheWrite: 100_000,
      output: 7,
      sessions: 1,
      unread: 0,
    })
    expect(under.budget.over).toBe(false)
    expect(under.unfinished).toEqual([])
    // One more cache read reaches the wrap-up point: a cached token is still an input token.
    const over = Evidence.status(store.graph(), started.run, at, usage(100_000, 1_600_000, 100_000))
    expect(over.budget).toMatchObject({ inputTokens: { used: 1_800_000 }, over: true, exhausted: false })
    expect(over.unfinished.map((item) => item.subquestion)).toEqual(["unions"])
    const spent = Evidence.status(store.graph(), started.run, at, usage(100_000, 1_800_000, 100_000))
    expect(spent.budget).toMatchObject({ inputTokens: { used: 2_000_000 }, over: true, exhausted: true })
  })

  test("an answer after a token stop discloses what is unfinished, and keeps what the run spent", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"))
    const answered = Evidence.answer(
      store,
      call("session-lead", started.run),
      { sentences: [{ text: "The run stopped before it could answer." }] },
      usage(2_000_000),
    )
    expect(answered.markdown).toContain("## Stopped at the budget")
    expect(answered.markdown).toContain("How much did union decline contribute?")
    const receipt = store.graph().latest(answered.receipt)!.revision
    if (receipt.kind !== "receipt") throw new Error("expected a receipt")
    const step = receipt.body.step
    if (step.kind !== "tool" || step.output === "none") throw new Error("expected a stored output")
    const output = JSON.parse(new TextDecoder().decode(store.readBlob(step.output.digest as never)))
    expect(output.budget).toMatchObject({
      inputTokens: { used: 2_000_000, limit: 2_000_000 },
      over: true,
      exhausted: true,
    })
  })

  /** A fake plugin context: sessions with usage, the tool hook and the tools it installs. */
  const harness = async (store: Store.Store, sessions: Map<string, { parentID?: string; tokens: unknown }>) => {
    let before: ((event: any) => Effect.Effect<void, unknown>) | undefined
    let after: ((event: any) => Effect.Effect<void, unknown>) | undefined
    let prompt: ((event: any) => Effect.Effect<void, unknown>) | undefined
    const tools = new Map<string, any>()
    const ctx = {
      location: { directory: "/unused", project: { id: "project-1" } },
      permission: {},
      session: {
        get: ({ sessionID }: { sessionID: string }) => {
          const session = sessions.get(sessionID)
          return session === undefined ? Effect.fail(new Error(`no session ${sessionID}`)) : Effect.succeed(session)
        },
        hook: (_name: string, callback: typeof prompt) =>
          Effect.sync(() => {
            prompt = callback
          }),
      },
      tool: {
        hook: (name: string, callback: typeof before) =>
          Effect.sync(() => {
            if (name === "execute.before") before = callback
            if (name === "execute.after") after = callback
          }),
        transform: (edit: (editor: any) => void) =>
          Effect.sync(() => edit({ namespace: () => {}, add: (tool: { name: string }) => tools.set(tool.name, tool) })),
      },
    }
    await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
    const context = (sessionID: string) => ({
      sessionID,
      agent: "research",
      id: `tool-${(calls += 1)}`,
      messageID: "m",
    })
    return {
      allowed: (tool: string, input: unknown = {}, sessionID = "session-lead") =>
        Effect.runPromise(
          before!({ tool, input, sessionID }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          ),
        ),
      prompt: (sessionID: string) => Effect.runPromise(prompt!({ sessionID })),
      after: (event: unknown) => Effect.runPromise(after!(event)),
      execute: (name: string, input: unknown, sessionID = "session-lead") =>
        Effect.runPromise(tools.get(name).execute(input, context(sessionID)) as Effect.Effect<any, unknown>),
    }
  }

  test("the run's tokens are its sessions' own usage: the lead's since its prompt, and its readers'", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([
      // The lead had spent 1,000 fresh tokens chatting before the prompt that started the run.
      ["session-lead", { tokens: tokens(1_000) }],
    ])
    const run = await harness(store, sessions)
    await run.prompt("session-lead")
    const started = (await run.execute("protocol", plan("fast"))).output as { run: string }
    sessions.set("session-lead", { tokens: tokens(501_000, 400_000, 100_000, 50) })
    sessions.set("session-reader", { parentID: "session-lead", tokens: tokens(100_000, 800_000, 0, 20) })
    sessions.set("session-other", { tokens: tokens(5_000_000) })
    Receipt.model(store, call("session-reader", started.run), new Date().toISOString(), model("r", "a"))
    // A session in another run is not this run's; a session that cannot be read is skipped and reported.
    Receipt.model(store, call("session-other", "run-other"), new Date().toISOString(), model("x", "y"))
    Receipt.model(store, call("session-gone", started.run), new Date().toISOString(), model("g", "h"))
    const status = (await run.execute("status", {})) as { output: any; content: string }
    expect(status.output.budget.inputTokens).toEqual({
      used: 1_900_000,
      limit: 2_000_000,
      wrapUp: 1_800_000,
      readersStop: 1_170_000,
      fresh: 600_000,
      cacheRead: 1_200_000,
      cacheWrite: 100_000,
      output: 70,
      sessions: 2,
      unread: 1,
    })
    expect(status.content).toContain(
      "1900000 of 2000000 input tokens (fresh 600000, cache read 1200000, cache write 100000; output 70; 1 sessions could not be read)",
    )
    // 1.9M is past the wrap-up point (1.8M): the run stops researching, though it has not reached its limit.
    expect(stopsModel(status.output.budget)).toBe(false)
    expect(await run.allowed("library_find")).toBe(false)
    expect(await run.allowed("evidence_gap")).toBe(true)
    expect(await run.allowed("library_standing")).toBe(true)
    // The reader's next call reads 100,000 more tokens from the cache: the run reaches its limit and stops.
    sessions.set("session-reader", { parentID: "session-lead", tokens: tokens(100_000, 900_000, 0, 20) })
    expect(await run.allowed("library_find")).toBe(false)
    expect(await run.allowed("library_read", {}, "session-reader")).toBe(false)
    expect(await run.allowed("subagent", { agent: "reader" })).toBe(false)
    expect(await run.allowed("subagent", { agent: "critic" })).toBe(false)
    // The reserve is spent too: no writer can be sent, since none of its model calls could be made.
    expect(await run.allowed("subagent", { agent: "writer" })).toBe(false)
    expect(await run.allowed("research_status")).toBe(true)
    const stopped = (await run.execute("status", {})) as { output: any }
    expect(stopped.output.budget.over).toBe(true)
    expect(stopsModel(stopped.output.budget)).toBe(true)
    expect(stopped.output.unfinished.map((item: { subquestion?: string }) => item.subquestion)).toEqual(["unions"])
  })

  test("a second run in the same lead session counts only its own tokens, not the first run's or its readers'", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
    const run = await harness(store, sessions)
    await run.prompt("session-lead")
    const first = (await run.execute("protocol", plan("fast"))).output as { run: string }
    sessions.set("session-child-1", { parentID: "session-lead", tokens: tokens(1_500_000) })
    Receipt.model(store, call("session-child-1", first.run), new Date().toISOString(), model("r", "a"))
    sessions.set("session-lead", { tokens: tokens(1_000_000) })
    // The first run is over its limit; the second starts from the lead's usage when its prompt arrived.
    expect(await run.allowed("library_find")).toBe(false)
    await run.prompt("session-lead")
    const second = (await run.execute("protocol", plan("fast"))).output as { run: string }
    expect(second.run).not.toBe(first.run)
    sessions.set("session-lead", { tokens: tokens(1_100_000) })
    const status = (await run.execute("status", {})) as { output: any }
    expect(status.output.budget.inputTokens).toMatchObject({ used: 100_000, sessions: 1, unread: 0 })
    expect(await run.allowed("library_find")).toBe(true)
    // Without the prompt's figure, the lead's usage is taken when the protocol is written.
    const fresh = await harness(store, sessions)
    const third = (await fresh.execute("protocol", plan("fast"))).output as { run: string }
    sessions.set("session-lead", { tokens: tokens(1_150_000) })
    expect(((await fresh.execute("status", {})) as { output: any }).output.budget.inputTokens).toMatchObject({
      used: 50_000,
    })
    expect(third.run).not.toBe(second.run)
  })

  test("a second protocol from the same prompt starts from its own moment, not the prompt's", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
    const run = await harness(store, sessions)
    await run.prompt("session-lead")
    await run.execute("protocol", plan("fast"))
    sessions.set("session-lead", { tokens: tokens(1_900_000) })
    // The lead re-scopes and writes a second protocol with no new prompt.
    await run.execute("protocol", plan("fast"))
    sessions.set("session-lead", { tokens: tokens(1_950_000) })
    const status = (await run.execute("status", {})) as { output: any }
    expect(status.output.budget.inputTokens).toMatchObject({ used: 50_000 })
    expect(status.output.budget.over).toBe(false)
  })

  test("a malformed baseline on the record is ignored, not read as a number", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const started = Evidence.protocol(store, call("session-lead"), plan("fast"), {
      input: "many" as never,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
    })
    expect(Evidence.usageBefore(store, started.run)).toBeUndefined()
    const fine = Evidence.protocol(store, call("session-lead"), plan("fast"), {
      input: 5,
      cacheRead: 6,
      cacheWrite: 7,
      output: 8,
    })
    expect(Evidence.usageBefore(store, fine.run)).toEqual({ input: 5, cacheRead: 6, cacheWrite: 7, output: 8 })
  })

  test("a Code Mode program run in a research run is kept as a script receipt that replays with no live call", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
    const run = await harness(store, sessions)
    const started = (await run.execute("protocol", plan("fast"))).output as { run: string }
    sessions.set("session-reader", { parentID: "session-lead", tokens: none })
    sessions.set("session-solo", { tokens: none })
    const script = {
      code: `const read = await tools.library.read({ address: "ab12:1" }); return read.sentences.length + 1`,
      started: new Date().toISOString(),
      calls: [
        {
          index: 0,
          kind: "tool",
          tool: "library.read",
          input: { address: "ab12:1" },
          result: { status: "success", output: { sentences: [{ text: "One." }, { text: "Two." }] }, settled: 0 },
        },
      ],
      result: { ok: true, value: 3 },
    }
    const event = (sessionID: string, id: string) => ({
      tool: "execute",
      codemode: false,
      sessionID,
      agent: "reader",
      messageID: "m",
      id,
      input: { code: script.code },
      status: "completed",
      result: { content: [] },
      script,
    })
    await run.after(event("session-reader", "call-script"))
    // Outside a research run nothing is kept, and a call with no program is not a script.
    await run.after(event("session-solo", "call-solo"))
    await run.after({ ...event("session-reader", "call-plain"), tool: "library_read", script: undefined })
    const scripts = store
      .graph()
      .ofKind("receipt")
      .map((entry) => entry.revision)
      .filter((revision) => revision.kind === "receipt" && revision.body.step.kind === "script")
    expect(scripts).toHaveLength(1)
    expect(scripts[0].context).toMatchObject({ run: started.run, session: "session-reader", call: "call-script" })
    const step = scripts[0].kind === "receipt" ? scripts[0].body.step : undefined
    expect(step).toMatchObject({
      kind: "script",
      engine: Script.CODEMODE,
      calls: [{ tool: "library.read", version: Tools.PROGRAM }],
    })
    const checked = await Evidence.check(store, started.run)
    expect(checked.replay.entries.filter((entry) => entry.step === "script opencode.codemode")).toEqual([
      expect.objectContaining({ status: "match" }),
    ])
  })

  test("a subagent working in its lead's run cannot start another run", async () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    opened.push(store)
    const sessions = new Map<string, { parentID?: string; tokens: unknown }>([["session-lead", { tokens: none }]])
    const run = await harness(store, sessions)
    await run.execute("protocol", plan("fast"))
    sessions.set("session-critic", { parentID: "session-lead", tokens: none })
    const head = store.head()
    await expect(run.execute("protocol", plan("fast"), "session-critic")).rejects.toThrow("cannot start another")
    expect(store.head()).toEqual(head)
    // The lead may still start a second run of its own.
    await run.execute("protocol", plan("fast"))
    expect(store.head()).not.toEqual(head)
  })
})
