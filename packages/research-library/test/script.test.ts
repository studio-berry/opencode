import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { CodeMode, Tool } from "@opencode/codemode"
import { Canonical } from "@opencode/research-record"
import { Replay, Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Script } from "../src/script.js"

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const open = () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-script-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return store
}

let keys = 0
const actor = () => ({
  program: "research@test",
  key: `script-${(keys += 1)}`,
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: `call-${keys}`,
    initiator: { voice: "agent" as const, id: "research" },
  },
})

let count = 0

/** Live tools a test program calls: a slow read, a fast one, one that fails, and a freeform one. */
const live = {
  library: {
    read: Tool.make({
      description: "read",
      input: { type: "object" },
      output: {},
      execute: (input: unknown) =>
        Effect.sleep((input as { address: string }).address === "a" ? 20 : 1).pipe(
          Effect.as({ text: `text of ${(input as { address: string }).address}` }),
        ),
    }),
    fail: Tool.make({
      description: "fail",
      input: { type: "object" },
      output: {},
      execute: () => Effect.fail(new Error("no such source")),
    }),
  },
  counter: Tool.make({
    description: "counts its calls",
    input: { type: "object" },
    output: {},
    execute: () => Effect.sync(() => (count += 1)),
  }),
  note: Tool.make({
    description: "note",
    input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    output: {},
    freeform: true,
    execute: (input: unknown) => Effect.succeed((input as { text: string }).text.length),
  }),
}

/** Runs `code` against the live tools and logs it as core's `execute` does for its after-hook. */
async function run(code: string): Promise<Script.CodeModeRun> {
  const calls: Array<Script.CodeModeRun["calls"][number]> = []
  const rows = new WeakMap<object, number>()
  let ended = 0
  const started = new Date().toISOString()
  const result = await Effect.runPromise(
    CodeMode.make({
      tools: live,
      hooks: {
        "tool.before": (call) =>
          Effect.sync(() => {
            rows.set(call, calls.length)
            calls.push({
              index: calls.length,
              kind: "tool",
              tool: call.name,
              input: call.input,
              result: { status: "interrupted" },
            })
          }),
        "tool.after": (call, settled) =>
          Effect.sync(() => {
            const index = rows.get(call)!
            const entry = calls[index] as Extract<Script.CodeModeRun["calls"][number], { kind: "tool" }>
            calls[index] = {
              ...entry,
              result:
                settled.status === "success"
                  ? { status: "success", output: settled.value, settled: ended++ }
                  : settled.status === "failure"
                    ? { status: "failure", error: (settled.error as Error).message, settled: ended++ }
                    : { status: "interrupted" },
            }
          }),
      },
    }).execute(code),
  )
  return {
    code,
    started,
    calls,
    result: result.ok ? { ok: true, value: result.value } : { ok: false, error: Script.errorOf(result.error) },
  }
}

const keep = (store: Store.Store, logged: Script.CodeModeRun) =>
  Script.record(
    store,
    actor(),
    Script.codemode(logged, new Date().toISOString(), () => "test@1"),
  )

const replay = (store: Store.Store) => Replay.runAsync(store, { script: Script.replay })

const PROGRAM = `
const [a, b] = await Promise.all([tools.library.read({ address: "a" }), tools.library.read({ address: "b" })])
let missing = "found"
try { await tools.library.fail({}) } catch (error) { missing = error.message }
const length = await tools.note("hello")
return { a: a.text, b: b.text, missing, length }
`

describe("script receipts", () => {
  test("a Code Mode script that called tools replays from its logged results, with no live call, to the recorded digest", async () => {
    const store = open()
    const logged = await run(PROGRAM)
    expect(logged.result).toEqual({
      ok: true,
      value: { a: "text of a", b: "text of b", missing: "no such source", length: 5 },
    })
    const written = keep(store, logged)
    const receipt = store.graph().get(written.receipt, "receipt")
    if (receipt.body.step.kind !== "script") throw new Error("not a script step")
    expect(receipt.body.step.engine).toEqual(Script.CODEMODE)
    expect(receipt.body.step.calls.map((call) => call.tool)).toEqual([
      "library.read",
      "library.read",
      "library.fail",
      "note",
    ])
    expect(receipt.body.step.calls[2].output).toEqual({ error: "no such source" })
    expect(store.verify().ok).toBe(true)

    const report = await replay(store)
    expect(report.entries.map((entry) => [entry.step, entry.status])).toEqual([["script opencode.codemode", "match"]])
    expect(report.ok).toBe(true)
  })

  test("concurrent calls are answered in the order they ended, so a program that acts on the first to end replays", async () => {
    for (const code of [
      // The slow read of "a" ends after "b": the program pushes "b" first.
      `const out = []
await Promise.all(["a", "b"].map(async (address) => { const read = await tools.library.read({ address }); out.push(read.text) }))
return out`,
      // Two chains call a tool that counts its calls; the chain after the fast read gets 1.
      `const chain = async (address) => { await tools.library.read({ address }); return await tools.counter({}) }
return await Promise.all([chain("a"), chain("b")])`,
    ]) {
      count = 0
      const store = open()
      const logged = await run(code)
      // Live, the second call ended first.
      expect(JSON.stringify(logged.result)).toMatch(/text of b","text of a|\[2,1\]/)
      keep(store, logged)
      expect((await replay(store)).entries[0]).toMatchObject({ status: "match" })
    }
  })

  test("a changed logged output, a changed script or a missing call file fails the replay", async () => {
    const store = open()
    const logged = await run(PROGRAM)
    const forged = {
      ...logged,
      calls: logged.calls.map((call) =>
        call.kind === "tool" && call.tool === "library.read" && call.result.status === "success"
          ? { ...call, result: { ...call.result, output: { text: "forged" } } }
          : call,
      ),
    }
    // The receipt says the program got "forged" but returned the real texts: replay gets "forged" back.
    keep(store, forged)
    expect((await replay(store)).entries[0].status).toBe("mismatch")

    const other = open()
    keep(other, { ...logged, code: logged.code.replace('address: "b"', 'address: "c"') })
    const answer = await replay(other)
    expect(answer.entries[0].status).toBe("mismatch")
  })

  test("a missing call output file is a mismatch that names it, even when the program would catch the failure", async () => {
    const store = open()
    const directory = made.at(-1)!
    // The program's result is the same whether the read succeeds or fails, so only the file check can catch it.
    const logged = await run(`let done = "no"
try { await tools.library.read({ address: "b" }); done = "yes" } catch { done = "yes" }
return done`)
    const written = keep(store, logged)
    const step = store.graph().get(written.receipt, "receipt").body.step
    if (step.kind !== "script" || !("digest" in step.calls[0].output)) throw new Error("no logged output")
    const output = step.calls[0].output.digest
    store.close()
    opened.splice(opened.indexOf(store), 1)
    const db = new Database(path.join(directory, ".research", "record.db"))
    db.query("DELETE FROM blobs WHERE digest = ?").run(output)
    db.close()

    const reader = Store.openReadOnly(directory)
    try {
      const entry = (await Replay.runAsync(reader, { script: Script.replay })).entries[0]
      expect(entry.status).toBe("mismatch")
      expect(entry.detail).toContain("cannot be read")
    } finally {
      reader.close()
    }
  })

  test("a call output file that is not a call file fails the replay before the program runs", async () => {
    const store = open()
    const logged = await run(`let done = "no"
try { await tools.library.read({ address: "b" }); done = "yes" } catch { done = "yes" }
return done`)
    const written = keep(store, logged)
    const step = store.graph().get(written.receipt, "receipt").body.step
    if (step.kind !== "script" || !("digest" in step.calls[0].output)) throw new Error("no logged output")
    const output = step.calls[0].output.digest
    const read = (digest: string) =>
      digest === output ? new TextEncoder().encode("not json") : store.readBlob(digest as Canonical.Digest)
    const error = await Script.replay(step, store.readBlob(step.script.digest as Canonical.Digest), read).then(
      () => undefined,
      (failure: unknown) => failure,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain("is not a call file")
  })

  test("a script that reads the clock, calls an extension or searches the catalog is unverifiable, never a pass", async () => {
    for (const logged of [
      await run(`return Date.now() > 0`),
      {
        ...(await run(`return 1`)),
        calls: [{ index: 0, kind: "extension" as const, extension: "fetch.fetch" }],
      },
      {
        ...(await run(`return 1`)),
        calls: [
          {
            index: 0,
            kind: "tool" as const,
            tool: "search",
            input: { query: "x" },
            result: { status: "success" as const, output: { items: [] }, settled: 0 },
          },
        ],
      },
    ]) {
      const store = open()
      keep(store, logged)
      const report = await replay(store)
      expect(report.entries[0].status).toBe("unverifiable")
      expect(report.ok).toBe(false)
    }
  })

  test("a failed program replays to its recorded error, and the synchronous replay leaves it unverifiable", async () => {
    const store = open()
    const logged = await run(`await tools.library.read({ address: "a" }); throw new Error("stopped")`)
    expect(logged.result.ok).toBe(false)
    const written = keep(store, logged)
    expect(store.graph().get(written.receipt, "receipt").body.outcome.status).toBe("failed")
    expect((await replay(store)).entries[0].status).toBe("match")
    expect(Replay.run(store, { script: () => undefined }).entries[0].status).toBe("unverifiable")
  })

  test("the engine version names the installed Code Mode and psychoscript", () => {
    const version = (file: string) => JSON.parse(fs.readFileSync(file, "utf8")).version as string
    const root = path.join(import.meta.dir, "../../codemode")
    const psychoscript = path.dirname(Bun.resolveSync("psychoscript/effect", root)).replace(/\/dist\/effect$/, "")
    expect(Script.CODEMODE.version as string).toBe(
      `${version(path.join(root, "package.json"))}+psychoscript-${version(path.join(psychoscript, "package.json"))}+log1`,
    )
  })

  test("the receipt writer knows no engine: a loop run is a script receipt with its own engine and calls", async () => {
    const store = open()
    const encode = (value: unknown) => new TextEncoder().encode(Canonical.json(value))
    const written = Script.record(store, actor(), {
      engine: { id: "opencode.loop", version: "1" },
      script: { bytes: encode({ command: "bun bench.ts" }), schema: "loop-node@1" },
      at: { started: "2026-12-05T10:00:00.000Z", ended: "2026-12-05T10:01:00.000Z" },
      clock: "2026-12-05T10:00:00.000Z",
      seed: "7",
      calls: [{ tool: "shell", version: "1", input: { replicate: 1 }, output: { value: { metric: 0.42 } } }],
      schema: { input: "loop-call-input@1", output: "loop-call-output@1" },
      result: { bytes: encode({ verdict: "keep" }), schema: "loop-result@1" },
      outcome: { status: "ok" },
    })
    const step = store.graph().get(written.receipt, "receipt").body.step
    expect(step.kind === "script" && step.engine.id).toBe("opencode.loop")
    expect(store.verify().ok).toBe(true)
    // Code Mode's engine leaves another engine's script to it.
    expect((await replay(store)).entries[0].detail).toContain("no engine for opencode.loop")
  })
})
