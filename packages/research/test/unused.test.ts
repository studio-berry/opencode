import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Answer } from "../src/answer.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { sources } from "../src/skills.js"
import { Switches } from "../src/switches.js"
import { Team } from "../src/team.js"
import { Tools } from "../src/tools.js"
import { Unused } from "../src/unused.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const LONG = [
  "Orchards were counted in four regions.",
  "The count covers 211 farms.",
  "Yields fell by 32.5 percent in the north.",
  "Yields fell by 6.0 percent in the south.",
  "The method is described in the appendix.",
  "Late frost explains 20 percent of the fall.",
].join(" ")
const PAPER = [
  "# Orchard yields",
  "",
  LONG,
  "",
  "Pollinator loss explains most of the fall. Di erential growth b etween the northern and southern orchards explains the rest.",
  "",
  "The method is described in the appendix. Growers disagree about frost.",
].join("\n")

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
  ...(agent === "critic" ? { skills: sources("critic") } : {}),
})

async function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-unused-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call("session-reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const { run } = Evidence.protocol(store, call("session-lead"), {
    question: "Why did orchard yields fall?",
    scope: { in: ["orchards"], out: [] },
    subquestions: [{ id: "cause", text: "What cut yields?" }],
    criteria: [],
    plan: "Read the survey.",
    effort: "fast",
  })
  const quote = (input: { address: string; words?: string; sentences?: number }, session = "session-reader") =>
    Evidence.quote(store, call(session, run), { ...input, address: `${short}${input.address}` })
  const claim = (text: string, fragment: string, session = "session-reader") =>
    Evidence.claim(store, call(session, run), {
      text,
      subquestion: "cause",
      evidence: [{ fragment, role: "supports" }],
    }).claim
  const judge = () => {
    for (const group of Integrity.thinGroups(store.graph(), run))
      Evidence.thin(store, call("session-critic", run, "critic"), {
        subquestion: "cause",
        claims: group.claims.map((item) => item.objectId),
        verdict: "enough",
        reason: "The survey states it directly.",
      })
  }
  const compose = (
    sentences: readonly Evidence.Sentence[],
    leave_out?: readonly Unused.LeftOut[],
    usage?: Evidence.RunUsage,
  ) =>
    Evidence.answer(
      store,
      call("session-writer", run, "writer"),
      { sentences, ...(leave_out === undefined ? {} : { leave_out }) },
      usage,
    )
  return { store, run, short, quote, claim, judge, compose }
}

/** The tools as an agent calls them: the text each sends back. */
async function toolsOf(store: Store.Store) {
  const tools = new Map<string, { execute: (input: any, context: any) => Effect.Effect<any, unknown> }>()
  const ctx = {
    location: { directory: "/unused", project: { id: "project-1" } },
    permission: {},
    session: { get: () => Effect.succeed({ tokens: {} }), hook: () => Effect.void, interrupt: () => Effect.void },
    tool: {
      hook: () => Effect.void,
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
  return async (name: string, input: unknown): Promise<string> => {
    const event = { sessionID: "session-reader", agent: "reader", id: `call-${(calls += 1)}`, messageID: "message-1" }
    return (await Effect.runPromise(tools.get(name)!.execute(input, event) as Effect.Effect<any>)).content
  }
}

describe("quoting from a search result", () => {
  test("a late sentence of a long paragraph is quoted by the number the search shows, with its neighbours named", async () => {
    const { store, short } = await project()
    const use = await toolsOf(store)
    const found = await use("library_search", { query: "late frost explains", limit: 1 })
    expect(found).toContain(`<passage address="${short}:1/p1">\n[s1] Orchards were counted`)
    const number = /\[s(\d+)\] Late frost/.exec(found)![1]
    const quoted = await use("evidence_quote", { address: `${short}:1/p1/s${number}` })
    expect(quoted).toContain(`<passage address="${short}:1/p1/s6">\nLate frost explains 20 percent of the fall.\n`)
    expect(quoted).toContain(
      `Not in the quote, the sentence before (${short}:1/p1/s5): The method is described in the appendix.`,
    )
    expect(quoted).not.toContain("the sentence after")
  })

  test("words find their sentence, whatever sentence was numbered", async () => {
    const { quote, short } = await project()
    expect(quote({ address: ":1/p1", words: "fell by 32.5 percent" })).toMatchObject({
      address: `${short}:1/p1/s3`,
      quote: "Yields fell by 32.5 percent in the north.",
    })
    expect(quote({ address: ":1/p1/s2", words: "6.0 PERCENT" }).address).toBe(`${short}:1/p1/s4`)
    expect(quote({ address: "", words: "Pollinator loss" }).address).toBe(`${short}:1/p2/s1`)
    // Words that run over a sentence's end quote both, and `sentences` can ask for more.
    expect(quote({ address: ":1", words: "211 farms. Yields fell" }).quote).toBe(
      "The count covers 211 farms. Yields fell by 32.5 percent in the north.",
    )
    expect(quote({ address: ":1/p1", words: "211 farms", sentences: 3 }).quote).toEndWith("in the south.")
  })

  test("words the extraction broke apart are still found, and the quote is the stored bytes", async () => {
    const { quote } = await project()
    expect(quote({ address: ":1", words: "growth between the northern and southern orchards" }).quote).toBe(
      "Di erential growth b etween the northern and southern orchards explains the rest.",
    )
  })

  test("words that fit nowhere, or in several places, are refused with where they do fit", async () => {
    const { quote, short } = await project()
    // Part of a number or a word is not the number or the word.
    expect(() => quote({ address: ":1/p1", words: "2.5 percent" })).toThrow("those words are not in that passage")
    expect(() => quote({ address: ":1/p1", words: "orchard" })).toThrow("those words are not")
    expect(() => quote({ address: ":1", words: "described in the appendix" })).toThrow(
      `those words fit 2 places: ${short}:1/p1/s5, ${short}:1/p3/s1`,
    )
    expect(quote({ address: ":1/p3/s1", words: "described in the appendix" }).address).toBe(`${short}:1/p3/s1`)
    expect(() => quote({ address: ":1/p1", words: "Growers disagree" })).toThrow(
      `the same work has them at ${short}:1/p3/s2`,
    )
  })

  test("a paragraph of several sentences is not quoted as its first one", async () => {
    const { quote, short } = await project()
    expect(() => quote({ address: ":1/p1" })).toThrow("names a paragraph of 6 sentences, not one of them")
    expect(quote({ address: ":1/p1", sentences: 2 }).address).toBe(`${short}:1/p1/s1`)
  })
})

describe("what a run found and did not use", () => {
  test("a quote on no claim is listed to the session that cut it until it is used", async () => {
    const { store, run, quote, claim } = await project()
    const first = quote({ address: ":1/p1/s3" }).fragment
    const second = quote({ address: ":1/p1/s6" }).fragment
    quote({ address: ":1/p1/s6" })
    quote({ address: ":1/p1/s2" }, "session-other")
    const loose = () => Evidence.looseQuotes(store, run, "session-reader").map((item) => item.fragment)
    // The same words cut twice are listed once.
    expect(loose()).toEqual([first, second])
    claim("Late frost explains a fifth.", second)
    expect(loose()).toEqual([first])
    expect(Evidence.looseQuotes(store, run)).toHaveLength(2)
    // A quote inside a cited one is in use.
    claim("Yields fell everywhere.", quote({ address: ":1/p1/s3", sentences: 2 }).fragment)
    expect(loose()).toEqual([])
  })

  test("a claim the draft does not use is given back once, then the answer discloses it", async () => {
    const { store, run, quote, claim, judge, compose } = await project()
    const frost = claim("Late frost explains 20 percent.", quote({ address: ":1/p1/s6" }).fragment)
    const bees = claim("Pollinator loss explains most of it.", quote({ address: ":1/p2/s1" }).fragment)
    judge()
    const draft = [{ text: "Late frost explains 20 percent of the fall.", claim: frost }]
    expect(() => compose(draft)).toThrow(
      `${Unused.REFUSED}: this run wrote a claim with quotes that the draft does not`,
    )
    const answered = compose(draft)
    expect(answered.markdown).toContain(
      "## Found but not used\n\n- Pollinator loss explains most of it. No reason was given.",
    )
    expect(Answer.render(store, answered.answer, "markdown")).toContain("## Found but not used")
    expect(Answer.render(store, answered.answer, "html")).toContain("Found but not used")
    expect(Team.brief(store.graph(), run, `Compose from ${frost}`)).toContain(`did not name: ${bees}.`)
    expect(await Evidence.check(store, run)).toMatchObject({
      record: { ok: true },
      replay: { ok: true, mismatches: 0, unverifiable: 0 },
    })
  })

  test("nothing is asked for or listed while the check is switched off", async () => {
    const { store, run, quote, claim, judge, compose } = await project()
    const frost = claim("Late frost explains 20 percent.", quote({ address: ":1/p1/s6" }).fragment)
    claim("Pollinator loss explains most of it.", quote({ address: ":1/p2/s1" }).fragment)
    quote({ address: ":1/p1/s3" })
    judge()
    process.env[Switches.VARIABLE] = "unused-findings"
    try {
      expect(Evidence.looseQuotes(store, run)).toEqual([])
      expect(Team.brief(store.graph(), run, frost)).not.toContain("leave_out")
      const written = compose([{ text: "Late frost explains 20 percent of the fall.", claim: frost }])
      expect(Answer.read(store, written.answer).leftOut).toBeUndefined()
    } finally {
      delete process.env[Switches.VARIABLE]
    }
  })

  test("a claim left out with a reason, or used, is never refused", async () => {
    const { quote, claim, judge, compose } = await project()
    const frost = claim("Late frost explains 20 percent.", quote({ address: ":1/p1/s6" }).fragment)
    const bees = claim("Pollinator loss explains most of it.", quote({ address: ":1/p2/s1" }).fragment)
    judge()
    const draft = [{ text: "Late frost explains 20 percent of the fall.", claim: frost }]
    expect(compose(draft, [{ claim: bees, reason: "outside the question" }]).markdown).toContain(
      "- Pollinator loss explains most of it. Left out: Outside the question.",
    )
    expect(compose([...draft, { text: "Pollinator loss explains most of it.", claim: bees }]).markdown).not.toContain(
      "Found but not used",
    )
  })

  test("a run with no room to compose again is not refused", async () => {
    const { store, run, quote, claim, judge, compose } = await project()
    const frost = claim("Late frost explains 20 percent.", quote({ address: ":1/p1/s6" }).fragment)
    claim("Pollinator loss explains most of it.", quote({ address: ":1/p2/s1" }).fragment)
    judge()
    const spent = (input: number) => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, sessions: 1, unread: 0 })
    const limits = Evidence.budget(store.graph(), run, new Date(), spent(0))
    const limit = "inputTokens" in limits ? limits.inputTokens!.limit! : 0
    expect(limit).toBeGreaterThan(0)
    const draft = [{ text: "Late frost explains 20 percent of the fall.", claim: frost }]
    expect(compose(draft, undefined, spent(limit - 1)).markdown).toContain("Found but not used")
  })
})
