import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { instructions } from "../src/agents.js"
import { Evidence } from "../src/evidence.js"
import { Repeats } from "../src/repeats.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Tools } from "../src/tools.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const LONG = [
  "Orchards were counted in four regions of the country over two seasons.",
  "Orchard yields fell by 32.5 percent in the north.",
  "The method is described in the appendix, with the forms the growers filled in.",
].join(" ")
const PAPER = ["# Yields", "", LONG, "", "Orchard soils vary."].join("\n")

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

/** The research tools over a library of one paper, with a way to set what the model was last sent. */
async function host() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-switches-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const actor = (): Evidence.Call => ({
    program: Tools.PROGRAM,
    key: `call-${(calls += 1)}`,
    context: {
      run: "none",
      session: "session-1",
      message: "message-1",
      call: `call-${calls}`,
      initiator: { voice: "agent", id: "reader" },
    },
  })
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...actor(), allow: () => false })
  const short = Find.outline(store, added.source).short
  const hooks = new Map<string, (event: any) => Effect.Effect<void>>()
  const tools = new Map<string, any>()
  const ctx = {
    location: { directory, project: { id: "project-1" } },
    permission: {},
    session: {
      get: () => Effect.succeed({ tokens: undefined }),
      hook: (name: string, callback: (event: any) => Effect.Effect<void>) =>
        Effect.sync(() => void hooks.set(name, callback)),
    },
    tool: {
      hook: () => Effect.void,
      transform: (build: (editor: unknown) => void) =>
        Effect.sync(() =>
          build({
            namespace: () => {},
            add: (tool: { name: string; options: { namespace: string } }) =>
              tools.set(`${tool.options.namespace}_${tool.name}`, tool),
          }),
        ),
    },
  }
  await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
  const send = (sessionID: string, results: readonly unknown[]) =>
    Effect.runPromise(
      hooks.get("context")?.({
        sessionID,
        messages: [
          { role: "user", content: [{ type: "text", text: "Survey the orchards." }] },
          ...results.map((result) => ({
            role: "tool",
            content: [{ type: "tool-result", id: "t", name: "s", result }],
          })),
        ],
      }) ?? Effect.void,
    )
  const search = async (query: string, sessionID = "session-1", codemode = false) =>
    (await Effect.runPromise(
      tools
        .get("library_search")
        .execute(
          { query },
          { sessionID, agent: "reader", id: `call-${(calls += 1)}`, messageID: "message-1", codemode },
        ),
    )) as { content: string; output: { hits: { text: string }[] } }
  return { store, short, tools, send, search, hooks }
}

describe("a repeated passage", () => {
  test("comes back as its address and closest sentence, and the record keeps it whole", async () => {
    const { short, send, search } = await host()
    const first = await search("orchard yields")
    expect(first.content).toContain("Orchards were counted")
    await send("session-1", [{ type: "text", value: first.content }])
    const again = await search("orchard yields north percent")
    expect(again.content).toContain(
      `<passage address="${short}:1/p1" repeated="in full in another result">\n[s2] Orchard yields fell by 32.5 percent in the north.\n</passage>`,
    )
    expect(again.content).not.toContain("The method is described")
    expect(again.output.hits.some((hit) => hit.text === LONG)).toBe(true)
    // One short sentence is no shorter as a pointer, so it is printed as it was.
    expect(again.content).toContain("Orchard soils vary.")
    expect(again.content.match(/repeated=/g)).toHaveLength(1)
  })

  test("is printed in full to another session, and once the first text has left the conversation", async () => {
    const { send, search } = await host()
    const first = await search("orchard yields")
    await send("session-1", [{ type: "content", value: [{ type: "text", text: first.content }] }])
    expect((await search("orchard yields", "session-2")).content).not.toContain("repeated=")
    expect((await search("orchard yields")).content).toContain("repeated=")
    // A summary replaced the result, or it was cut short on its way to the model.
    await send("session-1", [{ type: "text", value: first.content.slice(0, 120) }])
    expect((await search("orchard yields")).content).not.toContain("repeated=")
    await send("session-1", [])
    expect((await search("orchard yields")).content).not.toContain("repeated=")
  })

  test("two searches of one step share a paragraph, but a program's search shows the model nothing", async () => {
    const { send, search } = await host()
    await send("session-1", [])
    expect((await search("orchard yields", "session-1", true)).content).not.toContain("repeated=")
    expect((await search("orchard yields")).content).not.toContain("repeated=")
    expect((await search("orchard north")).content).toContain("repeated=")
    expect((await search("orchard north", "session-1", true)).content).not.toContain("repeated=")
  })

  test("a result core would cut short is not counted as shown", () => {
    const repeats = Repeats.make()
    const printed = '<passage address="ab12:1/p1">\nOne.\n</passage>'
    repeats.add("session-1", `${printed}\n${"x".repeat(50_000)}`)
    repeats.add("session-1", `${printed}${"\n".repeat(2_000)}`)
    expect(repeats.holds("session-1", printed)).toBe(false)
    repeats.add("session-1", printed)
    expect(repeats.holds("session-1", printed)).toBe(true)
  })

  test("a pointer to a passage does not count as the passage", async () => {
    const { send, search } = await host()
    const first = await search("orchard yields")
    await send("session-1", [{ type: "text", value: first.content }])
    const pointer = await search("orchard yields")
    await send("session-1", [{ type: "text", value: pointer.content }])
    expect((await search("orchard yields")).content).toContain("Orchards were counted")
  })
})

describe("the switches", () => {
  test("are read from one variable, and an unknown name is refused", () => {
    expect(Switches.off({})).toEqual([])
    expect(Switches.off({ [Switches.VARIABLE]: " repeated-passages, Sentence-Numbers ," })).toEqual([
      "sentence-numbers",
      "repeated-passages",
    ])
    expect(() => Switches.off({ [Switches.VARIABLE]: "repeats" })).toThrow("names repeats, which is not one of")
  })

  test("each turns off its own change and no other", async () => {
    for (const name of Switches.NAMES) {
      process.env[Switches.VARIABLE] = name
      const { short, store, tools, send, search } = await host()
      const first = (await search("orchard yields")).content
      await send("session-1", [{ type: "text", value: first }])
      const again = (await search("orchard yields")).content
      expect(first.includes("[s2] ")).toBe(name !== "sentence-numbers")
      expect(again.includes("repeated=")).toBe(name !== "repeated-passages")
      const fields = (tool: string) => Object.keys(tools.get(tool).input.fields)
      expect(fields("evidence_quote").includes("words")).toBe(name !== "sentence-numbers")
      expect(fields("research_answer").includes("leave_out")).toBe(name !== "unused-findings")
      expect(fields("evidence_gap").includes("wordings")).toBe(name !== "missing-claims")
      expect(instructions("reader", "full").includes("not recorded yet")).toBe(name !== "missing-claims")
      expect(instructions("writer", "full").includes("the id of a gap")).toBe(name !== "missing-claims")
      expect(fields("evidence_thin").includes("answers")).toBe(name !== "single-source")
      expect(instructions("critic", "full").includes("name in answers")).toBe(name !== "single-source")
      expect(instructions("reader", "full").includes("words copied from it")).toBe(name !== "sentence-numbers")
      expect(instructions("writer", "full").includes("leave_out")).toBe(name !== "unused-findings")
      const whole = () =>
        Evidence.quote(
          store,
          {
            program: Tools.PROGRAM,
            key: `call-${(calls += 1)}`,
            context: {
              run: "none",
              session: "s",
              message: "m",
              call: "c",
              initiator: { voice: "agent", id: "reader" },
            },
          },
          { address: `${short}:1/p1` },
        ).quote
      if (name === "sentence-numbers") expect(whole()).toStartWith("Orchards were counted")
      else expect(whole).toThrow("names a paragraph of 3 sentences")
    }
  })

  test("what was off is pinned on receipts, and nothing is pinned when all are on", () => {
    delete process.env[Switches.VARIABLE]
    const names = () => sources("reader", "full").map((source) => source.name)
    expect(names()).not.toContain(Switches.PIN)
    process.env[Switches.VARIABLE] = "repeated-passages,unused-findings"
    expect(names()).toContain(Switches.PIN)
    expect(sources("reader", "full").at(-1)!.files["OFF.txt"]).toBe("unused-findings\nrepeated-passages\n")
    expect(sources("build", "full")).toEqual([])
  })
})
