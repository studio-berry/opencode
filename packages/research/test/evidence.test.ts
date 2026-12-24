import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Add, Compute, Find, Receipt } from "@opencode/research-library"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Agents } from "../src/agents.js"
import { Answer } from "../src/answer.js"
import { AnswerRender } from "../src/answer-render.js"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Tools } from "../src/tools.js"
import { sources } from "../src/skills.js"
import { makePdf, PAPER as PDF_PAPER } from "../../research-library/test/fixture/pdf.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
  "",
  "Some argue unions mattered little. They point to trade instead.",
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
/** A call in `session`, in `run`, from the reader agent. */
const call = (session = "session-reader", run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "reader" } },
})

/** A call from the critic, in `run`: its receipts pin the critic's skills. */
const critic = (run: string): Evidence.Call => {
  const base = call("session-critic", run)
  return {
    ...base,
    skills: sources("critic"),
    context: { ...base.context, initiator: { voice: "agent", id: "critic" } },
  }
}

/** The critic judges the evidence on each sub-question (or lone claim) of the run enough, where it has not yet. */
const enough = (store: Store.Store, run: string) => {
  for (const group of Integrity.thinGroups(store.graph(), run))
    if (group.judgment === undefined)
      Evidence.thin(store, critic(run), {
        ...(group.key.startsWith("subquestion:")
          ? { subquestion: group.key.slice("subquestion:".length) }
          : { claim: group.key.slice("claim:".length) }),
        claims: group.claims.map((claim) => claim.objectId),
        verdict: "enough",
        reason: "The full text of the study states it directly.",
      })
}

/** A project whose library holds one paper, and the paper's short address. */
async function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-plugin-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call(), allow: () => false })
  return { directory, store, short: Find.outline(store, added.source).short }
}

const plan = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [
    { id: "unions", text: "How much did union decline contribute?" },
    { id: "education", text: "How much did returns to education contribute?" },
  ],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

describe("quoting and claiming", () => {
  test("a claim that nothing cited supports is refused, and nothing is written", async () => {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call(), plan)
    const reader = () => call("session-reader", started.run)
    const quoted = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p1/s1` })
    const seq = lib.store.graph().lastSeq
    const claim = (...roles: Evidence.Role[]) =>
      Evidence.claim(lib.store, reader(), {
        text: "Union decline explains most of the rise.",
        evidence: roles.map((role) => ({ fragment: quoted.fragment, role })),
        subquestion: "unions",
      })
    for (const role of ["qualifies", "challenges", "contextualizes"] as const)
      expect(() => claim(role)).toThrow("nothing cited here supports this claim")
    expect(lib.store.graph().lastSeq).toBe(seq)
    expect(Evidence.status(lib.store.graph(), started.run).account.missing).toEqual(["unions", "education"])
    expect(claim("supports", "qualifies").evidence).toHaveLength(2)
  })

  test("a quote is cut by address and checked against the stored text", async () => {
    const lib = await project()
    const quoted = Evidence.quote(lib.store, call(), { address: `${lib.short}:1/p1/s2` })
    expect(quoted).toMatchObject({
      quote: "The rest comes from changes in the returns to education.",
      before: "Union decline explains about a fifth of the rise in wage inequality.",
      after: "",
    })
    const two = Evidence.quote(lib.store, call(), { address: `${lib.short}:1/p1/s1`, sentences: 2 })
    expect(two.quote).toBe(
      "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
    )
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a quote from a PDF records the page it starts on and its lines' boxes, and the record still verifies", async () => {
    const lib = await project()
    const file = path.join(lib.directory, "paper.pdf")
    fs.writeFileSync(file, PDF_PAPER)
    const added = await Add.add(lib.store, { file }, { ...call(), allow: () => false })
    const short = Find.outline(lib.store, added.source).short
    const quoted = Evidence.quote(lib.store, call(), { address: `${short}:2/p1/s1`, sentences: 2 })
    expect(quoted).toMatchObject({
      quote:
        "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
      page: 1,
    })
    const graph = lib.store.graph()
    const fragment = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === quoted.fragment)!.revision
    if (fragment.kind !== "fragment" || fragment.body.page === "none") throw new Error("the fragment has no page")
    expect(fragment.body.page.number).toBe(1)
    // Three printed lines hold the two sentences, top to bottom.
    expect(fragment.body.page.boxes.map((box) => box[1])).toEqual([620, 606, 592])
    expect(lib.store.verify().ok).toBe(true)

    const exported = path.join(lib.directory, "export")
    lib.store.exportTo(exported)
    const run = Bun.spawnSync(["node", "verify.mjs", "--json"], { cwd: exported })
    expect(run.exitCode).toBe(0)
  })

  test("prose the extraction stored as headings is found, read and quoted, and the record still verifies", async () => {
    const lib = await project()
    const file = path.join(lib.directory, "gardens.md")
    const share =
      "The share of households with a garden was 41.2 percent in 2032, little changed from the year before, and higher than in any other year of the last ten."
    const first = "In 1991, the first year of the survey, it was 58.7 percent."
    fs.writeFileSync(
      file,
      `# Gardens\n\n# ${share} The number of gardens, at\n\n# 14.4 million, fell too. ${first}\n\nThe survey is yearly.\n`,
    )
    const { source } = await Add.add(lib.store, { file }, { ...call(), allow: () => false })
    const short = Find.outline(lib.store, source).short
    // A title is shown whole; a paragraph stored as one by how it opens, and where to read it.
    expect(Find.outline(lib.store, source).sections.map((section) => section.heading)).toEqual([
      "Gardens",
      `${share.split(" ").slice(0, 25).join(" ")} … (2 sentences at ${short}:2/p0)`,
      `14.4 million, fell too. ${first}`,
    ])
    expect(Find.search(lib.store, { query: "households garden share" }).hits[0]?.address).toBe(`${short}:2/p0`)
    expect(Find.grep(lib.store, { pattern: "58\\.7" }).hits.map((hit) => hit.address)).toEqual([`${short}:3/p0/s2`])
    const addresses = (address: string) => Find.read(lib.store, { address }).sentences.map((item) => item.address)
    const rest = ["2/p0/s1", "2/p0/s2", "3/p0/s1", "3/p0/s2", "3/p1/s1"].map((item) => `${short}:${item}`)
    expect(addresses(short)).toEqual([`${short}:1/p0/s1`, ...rest])
    expect(addresses(`${short}:2`)).toEqual(rest)
    expect(addresses(`${short}:3/p0/s2`)).toEqual(rest.slice(3))
    expect(Evidence.quote(lib.store, call(), { address: `${short}:3/p0/s2` }).quote).toBe(first)
    // A sentence cut in two is quoted whole, as the stored text has it: the break between its halves included.
    expect(Evidence.quote(lib.store, call(), { address: `${short}:2/p0/s2`, sentences: 2 })).toMatchObject({
      quote: "The number of gardens, at\n\n14.4 million, fell too.",
      before: share,
      after: first,
    })
    expect(lib.store.verify().ok).toBe(true)
  })

  test("an address past the end of its paragraph is refused, not quoted from its first sentence", async () => {
    const lib = await project()
    expect(() => Evidence.quote(lib.store, call(), { address: `${lib.short}:1/p1/s9` })).toThrow(
      /no sentence at .*: paragraph p1 holds sentences s\d+ to \d+/,
    )
    expect(() => Evidence.quote(lib.store, call(), { address: `${lib.short}:1/p99/s1` })).toThrow(
      /section 1 holds paragraphs p\d+ to \d+/,
    )
    expect(() => Evidence.quote(lib.store, call(), { address: `${lib.short}:99/p1/s1` })).toThrow(
      "the text has no section 99",
    )
  })

  test("an agent may claim only from a fragment its own session cut", async () => {
    const lib = await project()
    const quoted = Evidence.quote(lib.store, call("session-a"), { address: `${lib.short}:1/p1/s1` })
    const evidence = [{ fragment: quoted.fragment, role: "supports" as const }]
    expect(() => Evidence.claim(lib.store, call("session-b"), { text: "Unions explain a fifth.", evidence })).toThrow(
      "never shown to this session",
    )
    const claimed = Evidence.claim(lib.store, call("session-a"), { text: "Unions explain a fifth.", evidence })
    const graph = lib.store.graph()
    const link = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === claimed.evidence[0])!.revision
    expect(link).toMatchObject({ kind: "evidence", author: { voice: "agent" }, body: { role: "supports" } })
  })

  test("a claim that names a sub-question needs the run's protocol, and that sub-question", async () => {
    const lib = await project()
    const quoted = Evidence.quote(lib.store, call(), { address: `${lib.short}:1/p1/s1` })
    const evidence = [{ fragment: quoted.fragment, role: "supports" as const }]
    expect(() =>
      Evidence.claim(lib.store, call(), { text: "Unions explain a fifth.", evidence, subquestion: "unions" }),
    ).toThrow("write the protocol first")
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    expect(() =>
      Evidence.claim(lib.store, call("session-reader", started.run), {
        text: "Unions explain a fifth.",
        evidence,
        subquestion: "trade",
      }),
    ).toThrow("no sub-question trade")
    // The refusal names the ids to pass, since a reader briefed with a sub-question's text tends to pass the text.
    expect(() =>
      Evidence.claim(lib.store, call("session-reader", started.run), {
        text: "Unions explain a fifth.",
        evidence,
        subquestion: "unions: what share of the rise do unions explain?",
      }),
    ).toThrow("it asks unions, education. Pass one of these ids alone")
  })
})

describe("a run", () => {
  test("owes every sub-question a claim or a gap, and a gap names the searches it rests on", async () => {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const reader = () => call("session-reader", started.run)
    expect(Evidence.status(lib.store.graph(), started.run).open.map((item) => item.subquestion)).toEqual([
      "unions",
      "education",
    ])

    const quoted = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p1/s1` })
    Evidence.claim(lib.store, reader(), {
      text: "Union decline explains about a fifth of the rise.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "unions",
    })
    expect(() =>
      Evidence.gap(lib.store, reader(), { subquestion: "education", missing: "an estimate", searched: [], close: "x" }),
    ).toThrow("at least two different wordings")
    expect(() =>
      Evidence.gap(lib.store, reader(), {
        subquestion: "educaton",
        missing: "an estimate",
        searched: ["x"],
        close: "x",
      }),
    ).toThrow("no sub-question educaton")
    const graph = lib.store.graph()
    const search = graph.heads(graph.lastSeq).findLast((entry) => entry.revision.kind === "receipt")!.revision
    Evidence.gap(lib.store, reader(), {
      subquestion: "education",
      missing: "a decomposition of the returns to education",
      searched: [search.objectId],
      close: "add Goldin and Katz (2008)",
      wordings: ["college wage premium", "skill-biased technology"],
    })
    // The answer still owes a critic's pass, and the critic's judgment of whether the evidence is enough.
    expect(Evidence.status(lib.store.graph(), started.run).open).toEqual([
      expect.objectContaining({ subquestion: "unions", detail: expect.stringContaining("no critic's pass") }),
      expect.objectContaining({
        subquestion: "unions",
        detail: expect.stringContaining("no critic's judgment of whether it is enough"),
      }),
    ])
    const claimed = Evidence.claims(lib.store, lib.store.graph(), started.run)[0]!
    Evidence.stands(lib.store, critic(started.run), {
      claim: claimed.claim,
      searched: [search.objectId],
      reason: "No replication of the decomposition disputes it.",
    })
    // Only the critic judges the evidence, and it names a sub-question the protocol asks.
    const judge = {
      subquestion: "unions",
      claims: [claimed.claim],
      verdict: "enough",
      reason: "A full-text decomposition.",
    } as const
    expect(() => Evidence.thin(lib.store, reader(), judge)).toThrow("only the critic")
    expect(() => Evidence.thin(lib.store, critic(started.run), { ...judge, subquestion: "trade" })).toThrow(
      "no sub-question trade",
    )
    expect(() => Evidence.thin(lib.store, critic(started.run), { ...judge, reason: " " })).toThrow("say why")
    // It judges the claims it read: all of the sub-question's, as they stand.
    expect(() => Evidence.thin(lib.store, critic(started.run), { ...judge, claims: [] })).toThrow(
      `rests on claims ${claimed.claim} now`,
    )
    Evidence.thin(lib.store, critic(started.run), judge)
    expect(Evidence.status(lib.store.graph(), started.run)).toMatchObject({ claims: 1, gaps: 1, open: [] })
    expect(lib.store.verify().ok).toBe(true)
  })

  test("the critic passes over each claim: a detractor attached to it, or a record that none was found", async () => {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), {
      ...plan,
      subquestions: [plan.subquestions[0]],
    })
    const reader = () => call("session-reader", started.run)
    const unchecked = () =>
      Evidence.status(lib.store.graph(), started.run).open.map((item) => item.detail.match(/claim-[0-9a-f]+/)?.[0])
    const first = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p1/s1` })
    const fifth = Evidence.claim(lib.store, reader(), {
      text: "Union decline explains about a fifth of the rise.",
      evidence: [{ fragment: first.fragment, role: "supports" }],
      subquestion: "unions",
    })
    const second = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p3/s1` })
    const density = Evidence.claim(lib.store, reader(), {
      text: "Union density fell by two thirds.",
      evidence: [{ fragment: second.fragment, role: "supports" }],
      subquestion: "unions",
    })
    expect(unchecked()).toEqual([fifth.claim, density.claim])

    // The pro reader's own objection, and one from an agent named critic that is not given the critic's skill, are
    // not the critic's pass.
    const counter = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p2/s1` })
    Evidence.dispute(lib.store, reader(), {
      claim: fifth.claim,
      fragment: counter.fragment,
      role: "challenges",
      note: "it says unions mattered little",
      part: "about a fifth",
    })
    const impostor = () => ({ ...critic(started.run), skills: [] })
    const theirs = Evidence.quote(lib.store, impostor(), { address: `${lib.short}:1/p2/s1` })
    Evidence.dispute(lib.store, impostor(), {
      claim: fifth.claim,
      fragment: theirs.fragment,
      role: "challenges",
      note: "it says unions mattered little",
      part: "about a fifth",
    })
    expect(unchecked()).toEqual([fifth.claim, density.claim])

    const objection = Evidence.quote(lib.store, critic(started.run), { address: `${lib.short}:1/p2/s1`, sentences: 2 })
    expect(() =>
      Evidence.dispute(lib.store, critic(started.run), {
        claim: fifth.claim,
        fragment: objection.fragment,
        role: "challenges",
        note: " ",
        part: "about a fifth",
      }),
    ).toThrow("what the quote disputes")
    // A detractor is held to the claim as it was made: the part it disputes is the claim's own words.
    expect(() =>
      Evidence.dispute(lib.store, critic(started.run), {
        claim: fifth.claim,
        fragment: objection.fragment,
        role: "challenges",
        note: "critics point to trade",
        part: "explains all of the rise",
      }),
    ).toThrow("copy the words you dispute exactly")
    Evidence.dispute(lib.store, critic(started.run), {
      claim: fifth.claim,
      fragment: objection.fragment,
      role: "challenges",
      note: "critics point to trade rather than to union decline",
      part: "Union decline explains about a fifth of the rise",
    })
    expect(unchecked()).toEqual([density.claim])
    const search = Receipt.commit(
      lib.store,
      critic(started.run),
      Receipt.now(critic(started.run)),
      {
        tool: "library.search",
        version: "1",
        replay: "stored",
        input: { query: "union density decline dispute" },
        output: { hits: [] },
        schema: { input: "library.search-input@1", output: "library.search-output@1" },
      },
      [],
    )
    expect(() =>
      Evidence.stands(lib.store, critic(started.run), { claim: density.claim, searched: [], reason: "none" }),
    ).toThrow("which searches")
    Evidence.stands(lib.store, critic(started.run), {
      claim: density.claim,
      searched: [search.receipt.objectId],
      reason: "No source disputes the density figures.",
    })
    expect(unchecked()).toEqual([])

    // A claim a reader adds later is owed its own pass.
    const late = Evidence.claim(lib.store, reader(), {
      text: "Union decline explains about a fifth of the rise in inequality.",
      evidence: [{ fragment: first.fragment, role: "supports" }],
      subquestion: "unions",
    })
    expect(unchecked()).toEqual([late.claim])

    // The record gives the critic and the writer each claim's words, quotes and addresses, and its pass.
    const listed = Evidence.claims(lib.store, lib.store.graph(), started.run, { claim: fifth.claim })
    expect(listed).toEqual([
      expect.objectContaining({
        text: "Union decline explains about a fifth of the rise.",
        tier: "quoted",
        critic: "disputed",
        evidence: expect.arrayContaining([
          expect.objectContaining({ role: "supports", address: `${lib.short}:1/p1/s1` }),
          expect.objectContaining({
            role: "challenges",
            by: "critic",
            note: "critics point to trade rather than to union decline",
            address: `${lib.short}:1/p2/s1`,
          }),
        ]),
      }),
    ])

    // The answer prints the detractor beside the claim it disputes, and says where none was found.
    enough(lib.store, started.run)
    const answered = Evidence.answer(lib.store, call("session-writer", started.run), {
      sentences: [
        { text: "Union decline explains about a fifth of the rise.", claim: fifth.claim },
        { text: "Density fell by two thirds.", claim: density.claim },
      ],
      leave_out: Evidence.claimsOf(lib.store.graph(), started.run)
        .filter((id) => id !== fifth.claim && id !== density.claim)
        .map((claim) => ({ claim, reason: "The first claim says the same." })),
    })
    expect(answered.markdown).toContain(
      "The critic found this. Contradicts the claim (the part “Union decline explains about a fifth of the rise”): Critics point to trade rather than to union decline.",
    )
    expect(answered.markdown).toContain("The critic searched for sources that dispute this and found none.")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("once the budget is spent, what the run still owes is disclosed as unfinished, not owed", async () => {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const at = Date.parse(lib.store.graph().ofKind("receipt").at(-1)!.revision.body.at.started)
    expect(Evidence.status(lib.store.graph(), started.run, new Date(at)).open).toHaveLength(2)
    const late = Evidence.status(lib.store.graph(), started.run, new Date(at + 11 * 60_000))
    expect(late).toMatchObject({ open: [], budget: { over: true } })
    expect(late.unfinished.map((item) => item.subquestion)).toEqual(["unions", "education"])
  })

  test("the answer is an artifact over its claims, rendered with tiers, quotes and numbered sources", async () => {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const reader = () => call("session-reader", started.run)
    const quoted = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p1/s1` })
    const claimed = Evidence.claim(lib.store, reader(), {
      text: "Union decline explains about a fifth of the rise.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "unions",
    })
    // Answered plus disclosed must equal asked: the education sub-question is unanswered, so no answer yet.
    expect(() =>
      Evidence.answer(lib.store, call("session-writer", started.run), {
        sentences: [{ text: "Union decline explains about a fifth of the rise.", claim: claimed.claim }],
      }),
    ).toThrow("1 of 2 sub-questions are neither answered nor disclosed")
    expect(Evidence.status(lib.store.graph(), started.run).account).toEqual({
      asked: ["unions", "education"],
      answered: ["unions"],
      disclosed: [],
      missing: ["education"],
    })
    disclose(lib.store, started.run)
    expect(Evidence.status(lib.store.graph(), started.run).account).toMatchObject({
      disclosed: ["education"],
      missing: [],
    })
    enough(lib.store, started.run)
    const answered = Evidence.answer(lib.store, call("session-writer", started.run), {
      sentences: [
        { text: "Union decline explains about a fifth of the rise.", claim: claimed.claim },
        { text: "More work is needed." },
      ],
    })
    expect(answered.markdown).toContain("## Unanswered questions")
    // A source is named by what a reader knows it by, never by its record id: this file has no title or author.
    expect(answered.markdown).toContain("Untitled local file (n.d.).")
    expect(answered.markdown).not.toContain("source-")
    expect(answered.markdown).toContain(
      "Union decline explains about a fifth of the rise. [1, quoted] More work is needed. [**unsupported**]",
    )
    expect(answered.markdown).toContain("Quoted. The answer cites it once.")
    expect(answered.markdown).toContain("> Union decline explains about a fifth of the rise in wage inequality.")
    expect(answered.markdown).toContain("## Open items")
    expect(answered.markdown).toContain(
      "Note 1: no critic has searched yet for sources that dispute it. **[Run Critic Now]**",
    )
    expect(answered.markdown).not.toContain("Next step")
    const page = Answer.render(lib.store, answered.answer, "fragment")
    expect(page).toContain(
      '<button type="button" class="chip chip-action" data-action="critic" data-note="1" data-text="Union decline explains about a fifth of the rise."',
    )
    expect(page).toContain('data-action="gap"')
    expect(page).toContain("Find More Sources")
    expect(page).toContain(
      'data-prompt="Run the critic on this claim: “Union decline explains about a fifth of the rise.” It comes from the research on “Why did wage inequality rise?” Search for sources that dispute it."',
    )
    expect(answered.markdown).not.toContain(claimed.claim)
    const graph = lib.store.graph()
    const artifact = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === answered.answer)!.revision
    expect(artifact).toMatchObject({ kind: "artifact", body: { transformation: "research.answer@1" } })
    expect(await Evidence.check(lib.store, started.run)).toMatchObject({
      record: { ok: true },
      replay: { mismatches: 0 },
    })
  })
})

/** Records a gap for every sub-question of the run that is neither answered nor disclosed, as a reader would. */
function disclose(store: Store.Store, run: string) {
  const graph = store.graph()
  const searched = graph.inRun(run).find((entry) => entry.revision.kind === "receipt")!.revision.objectId
  for (const subquestion of Evidence.status(graph, run).account.missing)
    Evidence.gap(store, call("session-reader", run), {
      subquestion,
      missing: "no stored source addresses it",
      searched: [searched],
      close: "add sources on it",
      wordings: ["tariff schedule", "customs duty"],
    })
}

describe("a computation", () => {
  /** The stored script of the share computation. */
  const script = { expression: "(before - after) / before * 100", inputs: { before: 35, after: 11 } }
  /** The share computation, each input naming the fragment that states it. */
  const share = (fragment: string) => ({
    expression: script.expression,
    inputs: { before: { value: 35, fragment }, after: { value: 11, fragment } },
  })

  /** A run in which a reader quoted the paper's numbers, so it can compute from them. */
  async function computing() {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const reader = () => call("session-reader", started.run)
    const quoted = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p3/s1` })
    return { lib, started, reader, quoted }
  }

  const answer = (lib: Awaited<ReturnType<typeof project>>, run: string, claim: string) => {
    disclose(lib.store, run)
    enough(lib.store, run)
    return Evidence.answer(lib.store, call("session-writer", run), {
      sentences: [{ text: "Union density fell by about two thirds.", claim }],
    })
  }

  /** A draft citing a claim that is now unsupported is refused (integrity v3); its rendering still shows why. */
  const refused = (lib: Awaited<ReturnType<typeof project>>, run: string, claim: string) => {
    expect(() => answer(lib, run, claim)).toThrow(`unsupported-claim, sentence 1: claim ${claim}`)
    const revision = lib.store.graph().latest(claim)!.revision as ResearchRecord.Revision<"claim">
    return AnswerRender.markdown(
      Evidence.view(lib.store, {
        answer: "draft",
        run,
        sentences: [{ text: "Union density fell by about two thirds." }],
        claims: [revision],
      }),
    )
  }

  test("backs a claim at the computed tier, and replays to its recorded result", async () => {
    const run = await computing()
    const computed = Evidence.compute(run.lib.store, run.reader(), share(run.quoted.fragment))
    expect(computed).toMatchObject({ value: (24 / 35) * 100, result: `{"value":${(24 / 35) * 100}}` })
    const graph = run.lib.store.graph()
    const artifact = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === computed.computation)!
    expect(artifact.revision).toMatchObject({ kind: "artifact", body: { transformation: "research.compute@1" } })

    expect(() =>
      Evidence.claim(run.lib.store, call("session-other", run.started.run), {
        text: "Union density fell by about two thirds.",
        evidence: [{ computation: computed.computation, role: "supports" }],
      }),
    ).toThrow("not computed in this session")
    const claimed = Evidence.claim(run.lib.store, run.reader(), {
      text: "Union density fell by about two thirds.",
      evidence: [{ computation: computed.computation, role: "supports" }],
      subquestion: "unions",
    })
    const answered = answer(run.lib, run.started.run, claimed.claim)
    expect(answered.markdown).toContain("Union density fell by about two thirds. [1, computed]")
    expect(answered.markdown).toContain("Computed. The answer cites it once.")
    expect(answered.markdown).toContain(
      "Calculation: `(before - after) / before * 100`, with after = 11, before = 35, gives 68.57.",
    )
    expect(answered.markdown).not.toContain("does not replay")
    const checked = await Evidence.check(run.lib.store, run.started.run)
    expect(checked).toMatchObject({ record: { ok: true }, replay: { ok: true, mismatches: 0, unverifiable: 0 } })
    expect(checked.replay.entries.filter((entry) => entry.step === "script research.compute")).toEqual([
      expect.objectContaining({ status: "match" }),
    ])
  })

  test("needs each input stated by a fragment this session cut", async () => {
    const run = await computing()
    const elsewhere = Evidence.quote(run.lib.store, run.reader(), { address: `${run.lib.short}:1/p1/s1` })
    const head = run.lib.store.head()
    expect(() =>
      Evidence.compute(run.lib.store, run.reader(), {
        expression: "before - after",
        inputs: {
          before: { value: 35, fragment: run.quoted.fragment },
          after: { value: 12, fragment: run.quoted.fragment },
        },
      }),
    ).toThrow(`after is 12, which fragment ${run.quoted.fragment} does not state`)
    expect(() => Evidence.compute(run.lib.store, run.reader(), share(elsewhere.fragment))).toThrow(
      `before is 35, which fragment ${elsewhere.fragment} does not state`,
    )
    expect(() =>
      Evidence.compute(run.lib.store, call("session-other", run.started.run), share(run.quoted.fragment)),
    ).toThrow("never shown to this session")
    expect(run.lib.store.head()).toEqual(head)
  })

  test("that does not evaluate is refused, and evidence names exactly one fragment or computation", async () => {
    const run = await computing()
    const before = run.lib.store.head()
    expect(() => Evidence.compute(run.lib.store, run.reader(), { expression: "before / 0", inputs: {} })).toThrow(
      "unknown name before",
    )
    expect(() => Evidence.compute(run.lib.store, run.reader(), { expression: "1 / 0", inputs: {} })).toThrow(
      "not a finite number",
    )
    expect(run.lib.store.head()).toEqual(before)
    expect(() =>
      Evidence.claim(run.lib.store, run.reader(), { text: "Nothing.", evidence: [{ role: "supports" }] }),
    ).toThrow("exactly one fragment or one computation")
  })

  test("whose stored script was tampered with fails replay and drops the tier", async () => {
    const run = await computing()
    const computed = Evidence.compute(run.lib.store, run.reader(), share(run.quoted.fragment))
    const claimed = Evidence.claim(run.lib.store, run.reader(), {
      text: "Union density fell by about two thirds.",
      evidence: [{ computation: computed.computation, role: "supports" }],
    })
    const graph = run.lib.store.graph()
    const receipt = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === computed.receipt)!.revision
    if (receipt.kind !== "receipt" || receipt.body.step.kind !== "script") throw new Error("expected a script receipt")
    // The script is small, so the store keeps it as a row of record.db.
    const raw = new Database(run.lib.store.layout.database)
    raw
      .query("UPDATE blobs SET bytes = ? WHERE digest = ?")
      .run(new TextEncoder().encode('{"expression":"1","inputs":{}}'), receipt.body.step.script.digest)
    raw.close()
    const markdown = refused(run.lib, run.started.run, claimed.claim)
    expect(markdown).toContain("Unsupported. The answer cites it once.")
    expect(markdown).toContain("Rerunning it gives a different result from the recorded one.")
    expect((await Evidence.check(run.lib.store, run.started.run)).replay).toMatchObject({ ok: false, mismatches: 1 })
  })

  test("whose recorded result is not what its script computes fails replay and stays unsupported", async () => {
    const run = await computing()
    const reader = run.reader()
    // A forged run: the program's own script, but a result it never computed.
    const result = run.lib.store.admit(new TextEncoder().encode('{"value":99}')).digest
    const stored = run.lib.store.admit(new TextEncoder().encode(Canonical.json(script))).digest
    const artifact = Receipt.program(run.lib.store, reader, "artifact", {
      inputs: [],
      output: { digest: result, schema: Compute.RESULT, mediaType: "application/json" },
      transformation: Compute.TRANSFORMATION,
    })
    const forged = Receipt.program(run.lib.store, reader, "receipt", {
      at: { started: "2026-11-15T10:00:00Z", ended: "2026-11-15T10:00:01Z" },
      step: {
        kind: "script",
        script: { digest: stored, schema: Compute.SCRIPT },
        engine: Compute.ENGINE,
        clock: "2026-11-15T10:00:00Z",
        seed: "none",
        calls: [],
        result: { digest: result, schema: Compute.RESULT },
      },
      written: [ResearchRecord.refOf(artifact)],
      skills: [],
      lenses: [],
      outcome: { status: "ok" },
    })
    run.lib.store.commit({ revisions: [artifact, forged] })
    const claimed = Evidence.claim(run.lib.store, run.reader(), {
      text: "Union density fell by 99 percent.",
      evidence: [{ computation: artifact.objectId, role: "supports" }],
    })
    expect(refused(run.lib, run.started.run, claimed.claim)).toContain("Unsupported. The answer cites it once.")
    expect((await Evidence.check(run.lib.store, run.started.run)).replay.entries).toContainEqual(
      expect.objectContaining({ step: "script research.compute", status: "mismatch" }),
    )
  })
})

describe("run resolution", () => {
  test("a child session joins its parent's run, not the newest run in the project", async () => {
    const lib = await project()
    const first = Evidence.protocol(lib.store, call("session-a"), plan)
    Evidence.protocol(lib.store, call("session-b"), plan)
    const parents: Record<string, string | undefined> = { "session-a-reader": "session-a", "session-a": undefined }
    const run = await Effect.runPromise(
      Tools.resolveRun(
        () => lib.store,
        Session.ID.make("session-a-reader"),
        (id) => Effect.succeed(parents[id] === undefined ? undefined : Session.ID.make(parents[id])),
      ),
    )
    expect(run).toBe(first.run)
  })

  test("a session with no protocol and no parent is in no run", async () => {
    const lib = await project()
    const run = await Effect.runPromise(
      Tools.resolveRun(
        () => lib.store,
        Session.ID.make("session-alone"),
        () => Effect.succeed(undefined),
      ),
    )
    expect(run).toBe("none")
  })
})

describe("the research agents' permissions", () => {
  test("deny everything but the research tools, and ask before every fetch and every read outside the project", () => {
    // Later rules win over the agent's allow-everything default: the deny comes first, so shell and edits are refused,
    // fetching always asks, reading asks unless it is in the project, and .env files ask again.
    expect(Agents.rules("/work/project")).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "question", resource: "*", effect: "allow" },
      { action: "library", resource: "*", effect: "allow" },
      { action: "evidence", resource: "*", effect: "allow" },
      { action: "research", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "ask" },
      { action: "read", resource: "*", effect: "ask" },
      { action: "read", resource: "/work/project/*", effect: "allow" },
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
    ])
  })

  test("Sonnet 5.5 leads, Haiku 5.5 reads and writes, and the small tier criticizes and reviews", () => {
    const agents = new Map<string, { model?: unknown; permissions: unknown[] }>()
    const editor = {
      get: (id: string) => agents.get(id),
      update: (id: string, edit: (agent: { model?: unknown; permissions: unknown[] }) => void) => {
        const agent = agents.get(id) ?? { permissions: [] }
        edit(agent)
        agents.set(id, agent)
      },
    }
    Agents.install(editor as never, "/work/project")
    expect(agents.has("orchestrator")).toBe(false)
    // Another family than the Claude tiers checks their work; core's tiers may swap it.
    expect(agents.get("critic")?.model).toEqual({ id: "mimo-v2.6-flash", providerID: "opencode-go" })
    expect(agents.get("reviewer")?.model).toEqual({ id: "mimo-v2.6-flash", providerID: "opencode-go" })
    expect(agents.get("research")?.model).toEqual({ id: "claude-sonnet-5-5", providerID: "anthropic" })
    expect(agents.get("reader")?.model).toEqual({ id: "claude-haiku-5-5", providerID: "anthropic" })
    expect(agents.get("writer")?.model).toEqual({ id: "claude-haiku-5-5", providerID: "anthropic" })
  })

  test("make the orchestrator the lead researcher, and let readers and critics message it", () => {
    type Agent = { system?: string; permissions: { action: string; effect: string }[] }
    const agents = new Map<string, Agent>([["orchestrator", { permissions: [] }]])
    const editor = {
      get: (id: string) => agents.get(id),
      update: (id: string, edit: (agent: Agent) => void) => {
        const agent = agents.get(id) ?? { permissions: [] }
        edit(agent)
        agents.set(id, agent)
      },
    }
    Agents.install(editor as never, "/work/project")
    const lead = agents.get("orchestrator")!
    expect(lead.system).toStartWith(Agents.LEAD)
    expect(lead.system).toContain(agents.get("research")!.system!)
    for (const action of ["library", "evidence", "research"])
      expect(lead.permissions).toContainEqual({ action, resource: "*", effect: "allow" })
    for (const id of ["reader", "critic"])
      expect(agents.get(id)!.permissions.at(-1)).toEqual({ action: "message_parent", resource: "*", effect: "allow" })
    expect(agents.get("writer")!.permissions).not.toContainEqual(expect.objectContaining({ action: "message_parent" }))
  })

  test("let only a lead start a run: research_protocol is hidden from the reader, critic and writer", () => {
    type Agent = { permissions: { action: string; resource: string; effect: string }[] }
    const agents = new Map<string, Agent>([["orchestrator", { permissions: [] }]])
    const editor = {
      get: (id: string) => agents.get(id),
      update: (id: string, edit: (agent: Agent) => void) => {
        const agent = agents.get(id) ?? { permissions: [] }
        edit(agent)
        agents.set(id, agent)
      },
    }
    Agents.install(editor as never, "/work/project")
    // As core decides it: the last rule whose action matches, when it is a deny of every resource, hides the tool.
    const hidden = (id: string, action: string) => {
      const rule = agents.get(id)!.permissions.findLast((item) => item.action === "*" || item.action === action)
      return rule?.effect === "deny" && rule.resource === "*"
    }
    for (const id of ["reader", "critic", "writer"]) {
      expect(hidden(id, Tools.PROTOCOL)).toBe(true)
      expect(hidden(id, "research")).toBe(false)
    }
    for (const id of ["research", "orchestrator"]) expect(hidden(id, Tools.PROTOCOL)).toBe(false)
  })
})

describe("a quoted table row", () => {
  // A made-up table over three pages. Its title and years are printed again on each, so the stored text drops them.
  const TABLE = makePdf(
    ["North", "South", "East"].map((region, page) => [
      { size: 10, x: 72, y: 740, text: "Table 3. Households with a garden, by region, in thousands" },
      { size: 10, x: 300, y: 720, text: "2031" },
      { size: 10, x: 370, y: 720, text: "2032" },
      ...["coast", "hills", "plains"].flatMap((place, index) => [
        { size: 10, x: 72, y: 690 - index * 14, text: `${region} ${place}` },
        { size: 10, x: 300, y: 690 - index * 14, text: `${page + 1},${index + 1}04` },
        { size: 10, x: 370, y: 690 - index * 14, text: `${page + 1},${index + 1}11` },
      ]),
    ]),
  )
  const LINES = [
    "Table title: Table 3. Households with a garden, by region, in thousands",
    "Column headings: 2031 | 2032",
  ]

  /** A run whose reader quoted the table, with the labels `labels` makes of what the source prints. */
  async function quoting(labels: (printed: Evidence.Quoted["table"]) => Evidence.Quoted["table"]) {
    const lib = await project()
    const file = path.join(lib.directory, "table.pdf")
    fs.writeFileSync(file, TABLE)
    const added = await Add.add(lib.store, { file }, { ...call(), allow: () => false })
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const reader = () => call("session-reader", started.run)
    const passage = { address: `${Find.outline(lib.store, added.source).short}:0/p1/s1` }
    const quoted = Evidence.quote(lib.store, reader(), passage, labels(await Evidence.tableAt(lib.store, passage)))
    const claimed = Evidence.claim(lib.store, reader(), {
      text: "On the north coast 1,111 thousand households had a garden in 2032.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "unions",
    })
    disclose(lib.store, started.run)
    enough(lib.store, started.run)
    const written = Evidence.answer(lib.store, call("session-writer", started.run), {
      sentences: [{ text: "On the north coast 1,111 thousand households had a garden in 2032.", claim: claimed.claim }],
    })
    return {
      lib,
      started,
      quoted,
      written,
      evidence: Evidence.claims(lib.store, lib.store.graph(), started.run)[0]!.evidence[0]!,
    }
  }

  test("keeps its title and headings beside the quote, through the claims and the answer, and never in it", async () => {
    const run = await quoting((printed) => printed)
    expect(run.quoted.quote).not.toContain("garden")
    expect(run.quoted.quote).not.toContain("2032")
    expect(run.quoted.table?.title?.text).toBe("Table 3. Households with a garden, by region, in thousands")
    expect(run.quoted.table?.headings.map((line) => line.text)).toEqual(["2031 | 2032"])
    expect(run.evidence).toMatchObject({ quote: run.quoted.quote, table: run.quoted.table })
    // The fragment is what it would be without labels: only the source's own bytes.
    const fragment = run.lib.store.graph().latest(run.quoted.fragment)!.revision
    expect(JSON.stringify(fragment)).not.toContain("garden")

    const view = Answer.read(run.lib.store, run.written.answer)
    expect(view.claims[0]!.quotes[0]).toMatchObject({
      quote: run.quoted.quote,
      verified: true,
      table: run.quoted.table,
    })
    for (const line of LINES) {
      expect(AnswerRender.markdown(view)).toContain(`> ${line}`)
      expect(AnswerRender.html(view)).toContain(line)
    }
    expect(AnswerRender.markdown(view)).toBe(run.written.markdown)
    expect(await Evidence.check(run.lib.store, run.started.run)).toMatchObject({ record: { ok: true } })
  })

  test("says so where the source gives no title or headings", async () => {
    const run = await quoting((printed) => ({ headings: [], rows: printed!.rows }))
    expect(run.written.markdown).toContain("> Table title: not found in the source")
    expect(run.written.markdown).toContain("> Column headings: not found in the source")
  })

  test("is shown without labels when it was cut without them, or when they are not in the stored text", async () => {
    const bare = await quoting(() => undefined)
    expect(bare.evidence).not.toHaveProperty("table")
    expect(bare.written.markdown).not.toContain("Table title")
    const forged = await quoting((printed) => ({
      ...printed!,
      title: { text: "Table 9", parts: [{ text: "Table 9", in: "text", start: 0, end: 7 }] },
    }))
    expect(forged.evidence).not.toHaveProperty("table")
    expect(forged.written.markdown).not.toContain("Table 9")
  })
})

describe("the answer renderer", () => {
  /** A run with one quoted claim on density, the education sub-question disclosed, and the answer written. */
  async function answered(sentences: (claim: string) => Evidence.Sentence[]) {
    const lib = await project()
    const started = Evidence.protocol(lib.store, call("session-lead"), plan)
    const reader = () => call("session-reader", started.run)
    const quoted = Evidence.quote(lib.store, reader(), { address: `${lib.short}:1/p3/s1` })
    const claimed = Evidence.claim(lib.store, reader(), {
      text: "Union density fell from 35% to 11%.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "unions",
    })
    disclose(lib.store, started.run)
    enough(lib.store, started.run)
    const written = Evidence.answer(lib.store, call("session-writer", started.run), {
      sentences: sentences(claimed.claim),
    })
    return { lib, started, claimed, written }
  }

  test("shows each claim's evidence once, however many sentences cite it, and links each sentence to it", async () => {
    const run = await answered((claim) => [
      { text: "Union density fell from 35% to 11%.", claim },
      { text: "That is a fall of more than two thirds since 1979.", claim },
      { text: "Unions will recover." },
    ])
    const view = Answer.read(run.lib.store, run.written.answer)
    expect(view.claims).toHaveLength(1)
    expect(view.claims[0]).toMatchObject({ number: 1, tier: "quoted", citedBy: [1, 2], superseded: false })
    expect(view.sentences.map((sentence) => [sentence.claim, sentence.tier])).toEqual([
      [1, "quoted"],
      [1, "quoted"],
      [undefined, "unsupported"],
    ])
    expect(run.written.markdown.match(/> Union density fell from 35% to 11% between 1979 and 2019\./g)).toHaveLength(1)
    expect(run.written.markdown).toContain("The answer cites it twice.")
    // The stored answer renders the same Markdown later, with no session and no model.
    expect(AnswerRender.markdown(view)).toBe(run.written.markdown)

    const html = AnswerRender.html(view)
    expect(html.startsWith("<!DOCTYPE html>")).toBe(true)
    expect(html.match(/<div class="note" id="note-1"/g)).toHaveLength(1)
    expect(
      html.match(
        /<a class="chip chip-quoted" href="#note-1"[^>]*><span class="chip-slot">1<\/span><span class="chip-label">quoted<\/span><\/a>/g,
      ),
    ).toHaveLength(2)
    expect(html).toContain(
      '<span class="sentence sentence-unsupported" id="s-3">Unions will recover.</span> <span class="chip chip-unsupported"',
    )
    expect(html).toContain('<a href="#s-1">first use</a> <a href="#s-2">second use</a>')
    expect(html).toContain('<li id="source-1">')
    expect(html).not.toContain(`>${run.claimed.claim}<`)
    expect(html).not.toContain("<script")
  })

  test("refuses numbers a sentence states that its evidence does not, and reads a year in context as a year", async () => {
    // The integrity check (#63) refuses the draft; an accepted finding is marked in the render (integrity.test.ts).
    await expect(
      answered((claim) => [
        { text: "Union density fell from 35% to 11% between 1979 and 2019.", claim },
        { text: "It fell to 9% by 2020.", claim },
      ]),
    ).rejects.toThrow(/sentence 2: "9%" is in no quote/)
    expect(Evidence.unbacked("about 67% of it", [0.6667])).toEqual([])
    expect(Evidence.unbacked("1.5 points", [1.46])).toEqual([])
    expect(Evidence.unbacked("1.5 points", [1.4])).toEqual(["1.5"])
    expect(Evidence.unbacked("In 2020, it fell to 1,234.5.", [1234.5])).toEqual(["2020"])
    // Only a percentage reads a fraction as a hundredth: a year is not 20%, and 35 is not 3,500.
    expect(Evidence.unbacked("about 20% of 3,500", [2019, 35])).toEqual(["20", "3,500"])
    expect(Evidence.unbacked("a share of 0.35", [35])).toEqual([])
  })

  test("escapes the record's text in HTML", () => {
    const view: AnswerRender.View = {
      answer: "artifact-1",
      run: "run-1",
      question: "Is <b>this</b> safe?",
      asOfSeq: 1,
      sentences: [
        { text: "A <script>alert(1)</script> sentence.", claim: 1, tier: "quoted", sources: [1], unbacked: [] },
      ],
      claims: [
        {
          number: 1,
          id: "claim-1",
          text: "A & B",
          tier: "quoted",
          flags: [],
          superseded: false,
          critic: "none",
          quotes: [{ source: 1, quote: '"<img src=x>"', role: "supports", detractor: false, note: "", verified: true }],
          computations: [],
          citedBy: [1],
        },
      ],
      references: [{ number: 1, citation: "Doe (2020). <i>Title</i>." }],
      gaps: [],
      open: [],
      unfinished: [],
    }
    const html = AnswerRender.html(view)
    expect(html).not.toContain("<script>")
    expect(html).not.toContain("<img")
    expect(html).not.toContain("<i>")
    expect(html).toContain("A &lt;script&gt;alert(1)&lt;/script&gt; sentence.")
    expect(html).toContain("<title>Is &lt;b&gt;this&lt;/b&gt; safe?</title>")
  })

  test("a claim resting only on grade C or D sources is marked, and each source shows its grade (#59)", () => {
    const view: AnswerRender.View = {
      answer: "artifact-1",
      run: "run-1",
      asOfSeq: 1,
      sentences: [{ text: "Unions matter.", claim: 1, tier: "quoted", sources: [1], unbacked: [], weak: true }],
      claims: [
        {
          number: 1,
          id: "claim-1",
          text: "Unions matter.",
          tier: "quoted",
          flags: [],
          superseded: false,
          critic: "none",
          quotes: [
            { source: 1, quote: "Unions matter.", role: "supports", detractor: false, note: "", verified: true },
          ],
          computations: [],
          citedBy: [1],
          weak: true,
        },
      ],
      references: [
        {
          number: 1,
          citation: "Doe (2020). A report.",
          grade: "C",
          use: "evidence",
          rating: "grade C (a report from a body the metadata does not show as governmental or academic)",
        },
      ],
      gaps: [],
      open: [],
      unfinished: [],
    }
    const markdown = AnswerRender.markdown(view)
    expect(markdown).toContain("Unions matter. [1, quoted; **grey sources only**]")
    expect(markdown).toContain("**Every source it quotes is grade C or D, so it is not an established finding.**")
    expect(markdown).toContain("- Doe (2020). A report. *Grade C (a report from a body")
    const html = AnswerRender.html(view)
    expect(html).toContain("grey sources only")
    expect(html).toContain('<span class="grade" title="grade C (a report')
    expect(html).toContain(">Grade C.</span>")
  })

  test("lists the record's answers by run and renders one by id", async () => {
    const run = await answered((claim) => [{ text: "Union density fell from 35% to 11%.", claim }])
    expect(Answer.list(run.lib.store.graph()).map((item) => item.artifact.objectId)).toEqual([run.written.answer])
    expect(Answer.latest(run.lib.store.graph(), run.started.run)?.run).toBe(run.started.run)
    expect(Answer.latest(run.lib.store.graph(), "run-other")).toBeUndefined()
    expect(() => Answer.read(run.lib.store, "artifact-missing")).toThrow("no answer has the id artifact-missing")
    expect(Answer.render(run.lib.store, run.written.answer, "fragment")).toStartWith('<article class="research-answer"')
  })
})
