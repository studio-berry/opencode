import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find, Rating, Receipt, Search, Searched, Standing } from "@opencode/research-library"
import { Polite } from "../../research-library/src/polite.js"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Answer } from "../src/answer.js"
import { AnswerRender } from "../src/answer-render.js"
import { Evidence } from "../src/evidence.js"
import { Attribution } from "../src/attribution.js"
import { Integrity } from "../src/integrity.js"
import { Ratings } from "../src/ratings.js"
import { Tools } from "../src/tools.js"
import { sources } from "../src/skills.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

setDefaultTimeout(30_000)

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
  "",
  "Union density fell from 35% to 11% between 1979 and 2019.",
].join("\n")

// Crossref, served locally: a work it knows only by its abstract.
const WORK = {
  title: ["Union decline and wage inequality"],
  author: [{ family: "Western", given: "Bruce" }],
  issued: { "date-parts": [[2011, 6]] },
  DOI: "10.1093/sf/soaa001",
  type: "journal-article",
  abstract: "<jats:p>Union decline explains about a fifth of the rise.</jats:p>",
}
// Two works an evaluation run quoted second-hand: a 2024 replication reporting Ranehill et al. (2015), and an umbrella review
// reporting Hviid et al. and Taylor et al. Their abstracts carry the words the evaluation's claims quoted.
const BAREL = {
  title: ["Power posing revisited"],
  author: [
    { family: "Barel", given: "Efrat" },
    { family: "Cohen", given: "Dana" },
  ],
  issued: { "date-parts": [[2024, 3]] },
  DOI: "10.1000/barel2024",
  type: "journal-article",
  abstract:
    "<jats:p>Ranehill et al. (2015), using a substantially larger sample, could not replicate the effects of power posing on testosterone and risk-taking. The original was a random-assignment experiment with high- versus low-power poses.</jats:p>",
}
const UMBRELLA = {
  title: ["Vaccines and autism: an umbrella review"],
  author: [
    { family: "Modabbernia", given: "Amirhossein" },
    { family: "Velthorst", given: "Eva" },
    { family: "Reichenberg", given: "Abraham" },
  ],
  issued: { "date-parts": [[2017, 1]] },
  DOI: "10.1000/umbrella2017",
  type: "journal-article",
  abstract:
    "<jats:p>A Danish nationwide cohort of 657,461 children (Hviid et al.) found no increased autism risk after MMR vaccination. A meta-analysis by Taylor et al. found no higher autism risk in vaccinated children. Taylor et al. also pooled three MMR-specific studies and found a non-significant decrease in autism risk.</jats:p>",
}
const WORKS: Record<string, unknown> = {
  "/works/10.1093%2Fsf%2Fsoaa001": WORK,
  "/works/10.1000%2Fbarel2024": BAREL,
  "/works/10.1000%2Fumbrella2017": UMBRELLA,
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    const work = WORKS[new URL(request.url).pathname]
    return work === undefined ? new Response("not found", { status: 404 }) : Response.json({ message: work })
  },
})
const origin = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

let calls = 0
const call = (session = "session-reader", run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "reader" } },
})

/** A call from the critic: its receipts pin the critic's skills, unless `skills` is false (an impostor). */
const critic = (run: string, skills = true): Evidence.Call => {
  const base = call("session-critic", run)
  return {
    ...base,
    skills: skills ? sources("critic") : [],
    context: { ...base.context, initiator: { voice: "agent", id: "critic" } },
  }
}

const plan = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

/**
 * A run whose library holds one paper in full, with one quoted claim on union density, whose evidence the critic has
 * judged enough.
 */
async function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-integrity-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, PAPER)
  const added = await Add.add(store, { file }, { ...call(), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call("session-lead"), plan)
  const reader = () => call("session-reader", started.run)
  const quoted = Evidence.quote(store, reader(), { address: `${short}:1/p2/s1` })
  const claimed = Evidence.claim(store, reader(), {
    text: "Union density fell by about two thirds.",
    evidence: [{ fragment: quoted.fragment, role: "supports" }],
    subquestion: "unions",
  })
  const compose = (sentences: Evidence.Sentence[]) =>
    Evidence.answer(store, call("session-writer", started.run), { sentences })
  const judge = (
    target: { subquestion: string } | { claim: string },
    verdict: "enough" | "thin",
    reason = "The full text states the figures directly.",
    skills = true,
  ) => {
    // The critic names every claim it read: the sub-question's claims as they stand.
    const key = "claim" in target ? `claim:${target.claim}` : `subquestion:${target.subquestion}`
    const group = Integrity.thinGroups(store.graph(), started.run).find((item) => item.key === key)
    const claims = group?.claims.map((claim) => claim.objectId) ?? []
    return Evidence.thin(store, critic(started.run, skills), { ...target, claims, verdict, reason })
  }
  judge({ subquestion: "unions" }, "enough")
  return { directory, store, short, started, reader, quoted, claimed, compose, judge }
}

/** The researcher accepts a finding at a terminal: an attested decision, as `opencode research accept` writes it. */
function accept(
  store: Store.Store,
  verdict: string,
  key: string,
  attestation: "tty" | "unattested" = "tty",
  reason = "The figure comes from the 2020 release, which the record does not hold yet.",
) {
  const graph = store.graph()
  const read = Integrity.read(store, graph, graph.latest(verdict)!.revision as ResearchRecord.Revision<"artifact">)!
  const finding = read.checks
    .flatMap((item) => item.findings.map((f) => ({ ...f, check: item.check })))
    .find((f) => f.key === key)!
  const body = {
    type: "integrity-acceptance" as const,
    reason,
    attestation: { level: attestation, surface: "opencode research accept" },
    protocol: read.protocol,
    check: finding.check,
    finding: finding.key,
    rests: finding.restsDigest,
    verdict: read.artifact,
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

/** The refusal's verdict id, read from the message the writer is given. */
function refused(compose: () => unknown) {
  try {
    compose()
  } catch (error) {
    const message = (error as Error).message
    return { message, verdict: /verdict (artifact-[0-9a-f]+)/.exec(message)![1] }
  }
  throw new Error("the draft was not refused")
}

describe("reading the numbers a sentence states", () => {
  const written = (text: string, years: number[] = []) => Integrity.figures(text, years).map((item) => item.written)

  test("skips years, page and section labels, names and confidence levels", () => {
    expect(written("Between 1979 and 2019 it fell, by 2020 further (Western, 2011).")).toEqual([])
    expect(written("See p. 12, section 3.2, table 4 and figure 2.")).toEqual([])
    expect(written("COVID-19 and the 95% CI both appear.")).toEqual([])
    expect(written("The 1980s and the 20th century.")).toEqual([])
    expect(written("Smith 2019 found it.", [2019])).toEqual([])
  })

  test("keeps figures, including four-digit ones that are not years in context", () => {
    expect(written("It rose to 1800 members and 2000 participants answered.")).toEqual(["1800", "2000"])
    expect(written("A share of .35, 1,234.5 units and 12 trials.")).toEqual([".35", "1,234.5", "12"])
    expect(written("p = 0.03 with n = 120")).toEqual(["0.03", "120"])
    // A range's first year-like number reads as a year; its second, followed by what it counts, does not.
    expect(written("(N = 2000) and in 1800 participants, between 1500 and 2000 patients")).toEqual([
      "2000",
      "1800",
      "2000",
    ])
    expect(written("A dose of 500mg in (1) adults and (2) children.")).toEqual(["500"])
    expect(written("Estimates ranged over [0.45,0.67].")).toEqual(["0.45", "0.67"])
  })

  test("backs a figure within its written rounding, as a percentage or a fraction", () => {
    const backs = (text: string, stated: number[]) => Integrity.figures(text).every((f) => Integrity.backed(f, stated))
    expect(backs("about 67% of it", [0.6667])).toBe(true)
    expect(backs("a share of 0.35", [35])).toBe(true)
    expect(backs("1.5 points", [1.46])).toBe(true)
    expect(backs("1.5 points", [1.4])).toBe(false)
  })
})

describe("the integrity check before an answer", () => {
  test("passes a draft whose numbers its quotes state, and records the verdict with the answer", async () => {
    const lib = await run()
    const written = lib.compose([
      { text: "Union density fell from 35% to 11% between 1979 and 2019.", claim: lib.claimed.claim },
    ])
    const view = Answer.read(lib.store, written.answer)
    expect(view.integrity?.checks.map((item) => [item.check, item.status])).toEqual([
      ["invented-number", "pass"],
      ["method", "pass"],
      ["thin-evidence", "pass"],
      ["source-standing", "pass"],
      ["unsupported-claim", "pass"],
      ["attribution", "pass"],
    ])
    expect(written.markdown).toContain("## Integrity checks")
    expect(written.markdown).toContain("- **Sufficient evidence:** Unions. The full text states the figures directly.")
    expect(view.integrity?.judged).toHaveLength(1)
    expect(AnswerRender.markdown(view)).toBe(written.markdown)
    expect(AnswerRender.html(view)).toContain('<section class="integrity">')
  })

  test("refuses an invented number, which only the researcher can accept, and the acceptance shows", async () => {
    const lib = await run()
    const draft = [
      { text: "Union density fell from 35% to 11%.", claim: lib.claimed.claim },
      { text: "It fell to 9% by 2020.", claim: lib.claimed.claim },
    ]
    const first = refused(() => lib.compose(draft))
    expect(first.message).toContain(`1. invented-number, sentence 2: "9%" is in no quote or computation result`)
    expect(first.message).toContain("Only the researcher can accept")
    // The same failing draft again writes no second verdict.
    expect(refused(() => lib.compose(draft)).verdict).toBe(first.verdict)

    // An unattested acceptance, such as one an agent typed in a shell, counts for nothing.
    accept(lib.store, first.verdict, `${lib.claimed.claim}:0.09`, "unattested")
    expect(refused(() => lib.compose(draft)).verdict).toBe(first.verdict)

    accept(lib.store, first.verdict, `${lib.claimed.claim}:0.09`)
    const written = lib.compose(draft)
    const view = Answer.read(lib.store, written.answer)
    expect(view.sentences.map((sentence) => sentence.unbacked)).toEqual([[], ["9"]])
    expect(view.integrity?.checks[0]).toMatchObject({
      check: "invented-number",
      status: "accepted",
      findings: [
        { sentence: 2, accepted: "The figure comes from the 2020 release, which the record does not hold yet." },
      ],
    })
    expect(written.markdown).toContain(
      "- **! Numbers:** You accepted the finding: every number appears in a quoted passage or a calculation result.",
    )
  })

  test("reopens an accepted finding once the evidence it rests on changes", async () => {
    const lib = await run()
    const draft = [{ text: "It fell to 9% by 2020.", claim: lib.claimed.claim }]
    const first = refused(() => lib.compose(draft))
    accept(lib.store, first.verdict, `${lib.claimed.claim}:0.09`)
    // A detractor on the claim: the finding now rests on evidence the researcher did not read when accepting it.
    const critic = call("session-critic", lib.started.run)
    const other = Evidence.quote(lib.store, critic, { address: `${lib.short}:1/p1/s2` })
    Evidence.dispute(
      lib.store,
      { ...critic, key: `call-${(calls += 1)}` },
      {
        claim: lib.claimed.claim,
        fragment: other.fragment,
        role: "qualifies",
        note: "Education explains the rest.",
        part: "about two thirds",
      },
    )
    expect(() => lib.compose(draft)).toThrow("invented-number")
  })

  test("refuses a method the record does not show, but not a source's own method", async () => {
    const lib = await run()
    const refusedDraft = refused(() =>
      lib.compose([
        { text: "We conducted a systematic review and searched PubMed and OpenAlex." },
        { text: "We found 3 studies on union density." },
      ]),
    )
    expect(refusedDraft.message).toContain(
      "method, sentence 1: the answer calls the run systematic, but its protocol states no inclusion criteria",
    )
    expect(refusedDraft.message).toContain("searched PubMed, but no tool here searches it")
    expect(refusedDraft.message).toContain(
      "searched OpenAlex, but no receipt shows OpenAlex answering a search of this run",
    )
    expect(refusedDraft.message).toContain("the answer says 3 studies, but the run added 0 sources")
    // "3" is the method check's count, not an invented number as well.
    expect(refusedDraft.message).not.toContain('"3"')

    // A source's systematic review is not the run's method.
    expect(() =>
      lib.compose([{ text: "A systematic review found density fell from 35% to 11%.", claim: lib.claimed.claim }]),
    ).not.toThrow()
  })

  test("names only the databases whose answers the run's receipts hold (version 7)", async () => {
    expect(Integrity.VERSION).toBe("9")
    const lib = await run()
    // A library_find receipt as the tool writes it: Europe PMC answered, ClinicalTrials.gov did not.
    const searcher = call("session-reader", lib.started.run)
    const answer = new TextEncoder().encode(
      JSON.stringify({ resultList: { result: [{ title: "Union density.", pubYear: "2011" }] } }),
    )
    const result: Search.Result = {
      works: Search.read("europepmc", answer),
      source: "europepmc",
      missed: [],
      response: {
        bytes: answer,
        url: "https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=unions",
        mediaType: "application/json",
      },
    }
    const kept = Searched.store(lib.store, searcher, [result])
    Receipt.commit(
      lib.store,
      searcher,
      Receipt.now(searcher),
      Tools.stored(
        Searched.TOOL,
        { query: "unions", limit: 5, provider: ["europepmc", "clinicaltrials"] },
        {
          asked: ["europepmc", "clinicaltrials"],
          searches: kept.entries,
          missed: [{ source: "clinicaltrials", reason: "503" }],
        },
        Searched.OUTPUT_VERSION,
      ),
      kept.revisions,
    )
    const message = refused(() =>
      lib.compose([
        { text: "We searched Europe PMC and Crossref." },
        { text: "We also searched ClinicalTrials.gov for registered trials." },
      ]),
    ).message
    expect(message).not.toContain("searched Europe PMC")
    // Version 7 reads dotted names whole, so the registry is "ClinicalTrials.gov", not cut at its first full stop.
    expect(message).toContain("searched ClinicalTrials.gov, but no receipt shows ClinicalTrials.gov answering")
    expect(message).toContain("searched Crossref, but no receipt shows Crossref answering")
    expect(message).toContain("name only the searches the run made: Europe PMC (library_find), or the library")
    expect(() => lib.compose([{ text: "We searched Europe PMC." }])).not.toThrow()

    // Version 6, where only OpenAlex counted as searched, replays as it ran: Europe PMC is a database no tool searched.
    const graph = lib.store.graph()
    const v6 = Integrity.check(
      lib.store,
      graph,
      {
        run: lib.started.run,
        asOfSeq: graph.lastSeq,
        sentences: [{ text: "We searched Europe PMC.", claim: "none" }],
        budgetOver: false,
      },
      "6",
    )
    const findings = v6.checks.find((item) => item.check === "method")!.findings
    expect(findings.map((item) => item.detail)).toEqual([
      "the answer says the run searched Europe PMC, but no tool here searches it (OpenAlex and the project's library only)",
    ])
  })

  test("reads every database a method sentence lists, and replays older versions with the cut they ran", async () => {
    // A comma list, "and", "or", the Oxford comma, dotted names and a passive list: every item is read.
    const lists: [string, string[]][] = [
      ["We searched PubMed, Scopus and OpenAlex.", ["PubMed", "Scopus", "OpenAlex"]],
      ["We searched PubMed, Scopus, and OpenAlex.", ["PubMed", "Scopus", "OpenAlex"]],
      ["We searched PubMed, Scopus or OpenAlex, which returned 40 studies.", ["PubMed", "Scopus", "OpenAlex"]],
      ["We searched both PubMed and Scopus; we read 4.", ["PubMed", "Scopus"]],
      ["We searched Europe PMC, ClinicalTrials.gov and Crossref.", ["Europe PMC", "ClinicalTrials.gov", "Crossref"]],
      ["We searched Web of Science, PubMed, and Embase (via Ovid).", ["Web of Science", "PubMed", "Embase"]],
      ["We searched OpenAlex, the project's library and Crossref.", ["OpenAlex", "the project's library", "Crossref"]],
      ["PubMed, Scopus, and ClinicalTrials.gov were searched in May.", ["PubMed", "Scopus", "ClinicalTrials.gov"]],
      ["In total, PubMed and Scopus were searched.", ["PubMed", "Scopus"]],
      // A comma before a new clause or a qualifier ends the list; a preposition never opens one.
      ["We searched PubMed, then screened 30 papers.", ["PubMed"]],
      ["We searched PubMed, Scopus, limited to English, and found 4 studies.", ["PubMed", "Scopus"]],
      ["We searched PubMed, 2010-2020.", ["PubMed"]],
      ["We searched OpenAlex: 40 hits.", ["OpenAlex"]],
      ["We searched in May.", []],
    ]
    for (const [text, names] of lists) expect([text, Integrity.searchedNames(text)]).toEqual([text, names])

    // Version 6 and earlier cut each list at the first comma or full stop, as their receipts ran.
    const cut: [string, string[]][] = [
      ["We searched PubMed, Scopus and OpenAlex.", ["PubMed"]],
      ["We searched PubMed and Scopus.", ["PubMed", "Scopus"]],
      ["We also searched ClinicalTrials.gov for registered trials.", ["ClinicalTrials"]],
      ["PubMed, Scopus and OpenAlex were searched.", ["OpenAlex"]],
    ]
    for (const version of ["1", "6"] as const)
      for (const [text, names] of cut) expect([text, Integrity.searchedNames(text, version)]).toEqual([text, names])

    // A long run of names costs a bounded scan, not one per position.
    const long = "We searched " + "Alpha, ".repeat(20_000) + "and Beta were searched."
    const started = performance.now()
    expect(Integrity.searchedNames(long).length).toBeGreaterThan(20_000)
    expect(performance.now() - started).toBeLessThan(2_000)

    // End to end: a run with no search receipts is told about every database the sentence names, not only the first.
    const lib = await run()
    const message = refused(() => lib.compose([{ text: "We searched PubMed, Scopus, and OpenAlex." }])).message
    expect(message).toContain("searched PubMed, but no tool here searches it")
    expect(message).toContain("searched Scopus, but no tool here searches it")
    expect(message).toContain("searched OpenAlex, but no receipt shows OpenAlex answering")
    // The same sentence under version 6 replays with only its first item checked.
    const graph = lib.store.graph()
    const v6 = Integrity.check(
      lib.store,
      graph,
      {
        run: lib.started.run,
        asOfSeq: graph.lastSeq,
        sentences: [{ text: "We searched PubMed, Scopus, and OpenAlex.", claim: "none" }],
        budgetOver: false,
      },
      "6",
    )
    expect(v6.checks.find((item) => item.check === "method")!.findings.map((item) => item.key)).toEqual([
      "searched:pubmed",
    ])
  })

  test("refuses evidence the critic has not judged as it stands, or judged thin, until a gap discloses the failed search", async () => {
    const lib = await run()
    const reader = lib.reader()
    const added = await Add.add(
      lib.store,
      { doi: "10.1093/sf/soaa001" },
      {
        ...reader,
        crossref: `${origin}/works/`,
        openalex: `${origin}/openalex/`,
        polite: Polite.none,
        render: false,
        allow: (url) => url.origin === origin,
      },
    )
    expect(added.status).toBe("abstract-only")
    const short = Find.outline(lib.store, added.source).short
    const session = call("session-abstract", lib.started.run)
    const first = Find.read(lib.store, { address: short }).sentences[0].address
    const quoted = Evidence.quote(lib.store, session, { address: first })
    const claimed = Evidence.claim(
      lib.store,
      { ...session, key: `call-${(calls += 1)}` },
      {
        text: "Union decline explains about a fifth of the rise.",
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
        subquestion: "unions",
      },
    )
    const draft = [{ text: "Union decline explains about a fifth of the rise.", claim: claimed.claim }]
    // A new claim on the sub-question: the critic's earlier judgment no longer rests on its evidence as it stands.
    expect(refused(() => lib.compose(draft)).message).toContain(
      "thin-evidence, sentence 1: the critic has not judged whether the evidence on sub-question unions is enough as it now stands (2 supporting quotes from 2 sources, 1 quoted from an abstract only)",
    )
    // A version 3 receipt replays with the rule it ran: abstract-only evidence is thin, whatever a model would say.
    const graph = lib.store.graph()
    const v3 = Integrity.check(
      lib.store,
      graph,
      {
        run: lib.started.run,
        asOfSeq: graph.lastSeq,
        sentences: [{ text: draft[0].text, claim: ResearchRecord.refOf(graph.latest(claimed.claim)!.revision) }],
        budgetOver: false,
      },
      "3",
    )
    expect(v3.checks.find((item) => item.check === "thin-evidence")?.findings[0]?.detail).toBe(
      "sub-question unions rests only on abstract-only evidence",
    )
    expect(v3.judged).toBeUndefined()
    // Only the critic judges, and an agent named critic without the critic's skill is not the critic.
    expect(() =>
      Evidence.thin(lib.store, lib.reader(), { subquestion: "unions", verdict: "enough", reason: "Fine." }),
    ).toThrow("only the critic")
    lib.judge({ subquestion: "unions" }, "enough", "Fine.", false)
    expect(() => lib.compose(draft)).toThrow("the critic has not judged")
    lib.judge(
      { subquestion: "unions" },
      "thin",
      "The causal share rests on one abstract; the full decomposition is not read.",
    )
    expect(refused(() => lib.compose(draft)).message).toContain(
      "thin-evidence, sentence 1: the critic judged the evidence on sub-question unions thin: The causal share rests on one abstract",
    )
    // research_status owes it too, so the lead sends a reader back before the writer.
    const owed = () => Evidence.status(lib.store.graph(), lib.started.run).open.map((item) => item.detail)
    expect(owed()).toContain(
      "the critic judged the evidence on sub-question unions thin: The causal share rests on one abstract; the full decomposition is not read.",
    )
    // The gap must name a search or fetch made after the judgment: the first add found only the abstract.
    const tool = (name: string) => (entry: { revision: ResearchRecord.Revision }) =>
      entry.revision.kind === "receipt" &&
      entry.revision.body.step.kind === "tool" &&
      entry.revision.body.step.tool === name
    const early = lib.store.graph().inRun(lib.started.run).findLast(tool("library.add"))!
    const gap = (receipt: string) =>
      Evidence.gap(lib.store, call("session-reader", lib.started.run), {
        subquestion: "unions",
        missing: "a full text of Western (2011)",
        searched: [receipt],
        close: "add the article's PDF",
        wordings: ["variance decomposition appendix", "reweighting counterfactual"],
      })
    gap(early.revision.objectId)
    expect(() => lib.compose(draft)).toThrow("thin-evidence")
    // Fetching it again for a fuller copy, which Crossref does not have.
    await Add.add(
      lib.store,
      { doi: "10.1093/sf/soaa001" },
      {
        ...call("session-reader", lib.started.run),
        crossref: `${origin}/works/`,
        openalex: `${origin}/openalex/`,
        polite: Polite.none,
        render: false,
        allow: (url) => url.origin === origin,
      },
    )
    const fetched = lib.store.graph().inRun(lib.started.run).findLast(tool("library.add"))!
    expect(fetched.revision.objectId).not.toBe(early.revision.objectId)
    gap(fetched.revision.objectId)
    expect(owed().filter((detail) => detail.includes("thin"))).toEqual([])
    const written = lib.compose(draft)
    expect(written.markdown).toContain(
      "- **Disclosed:** The critic judged the evidence on sub-question unions thin: The causal share rests on one abstract; the full decomposition is not read.",
    )
  })

  test("records one verdict per draft, even when two drafts pass alike", async () => {
    const lib = await run()
    const one = lib.compose([{ text: "Union density fell from 35% to 11%.", claim: lib.claimed.claim }])
    const two = lib.compose([{ text: "Density fell to 11% by 2019.", claim: lib.claimed.claim }])
    const verdicts = [one, two].map((written) => Answer.read(lib.store, written.answer).integrity!.verdict)
    expect(new Set(verdicts).size).toBe(2)
  })

  test("replay reruns the check to the recorded verdict", async () => {
    const lib = await run()
    refused(() => lib.compose([{ text: "It fell to 9% by 2020.", claim: lib.claimed.claim }]))
    lib.compose([{ text: "Union density fell from 35% to 11%.", claim: lib.claimed.claim }])
    const checked = await Evidence.check(lib.store, lib.started.run)
    const integrity = checked.replay.entries.filter((entry) => entry.step === `tool ${Integrity.TOOL}`)
    expect(integrity.map((entry) => entry.status)).toEqual(["match", "match"])
    // The ratings the answer was composed under rerun too, by the rubric they name (#59).
    expect(checked.replay.entries.filter((entry) => entry.step === `tool ${Ratings.TOOL}`)).toEqual([
      expect.objectContaining({ status: "match" }),
    ])
    expect(checked.record.ok).toBe(true)
  })

  test("new ratings use rubric v2, and a rating receipt made under v1 still reruns", async () => {
    const lib = await run()
    lib.compose([{ text: "Union density fell from 35% to 11%.", claim: lib.claimed.claim }])
    const graph = lib.store.graph()
    const source = graph.ofKind("source")[0]!.revision.objectId
    const current = Ratings.inputOf(graph, [source])
    expect(current.rubric.version).toBe(2)
    const v1 = { ...current, rubric: { id: Rating.V1.id, version: 1, digest: Rating.digest(Rating.V1) } }
    const rerun = (input: unknown) =>
      Ratings.rerun(lib.store)(Ratings.TOOL, Ratings.VERSION, new TextEncoder().encode(Canonical.json(input)))
    const replayed = JSON.parse(new TextDecoder().decode(rerun(v1)!)) as Ratings.Output
    expect(replayed.ratings.map((item) => item.rubric.version)).toEqual([1])
    // A rubric this build does not ship is unverifiable here, not a mismatch.
    expect(
      rerun({ ...current, rubric: { ...current.rubric, version: 3, digest: "sha256:" + "0".repeat(64) } }),
    ).toBeUndefined()
  })

  test("status lists the last verdict's findings with the refs they rest on", async () => {
    const lib = await run()
    refused(() => lib.compose([{ text: "It fell to 9% by 2020.", claim: lib.claimed.claim }]))
    const latest = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!
    const finding = latest.checks.find((item) => item.check === "invented-number")!.findings[0]
    expect(finding.rests.map((ref) => ref.objectId)).toContain(lib.claimed.claim)
    expect(latest.checks.map((item) => item.status)).toEqual(["fail", "pass", "pass", "pass", "pass", "pass"])
    expect(Canonical.isDigest(finding.restsDigest)).toBe(true)
  })
})

describe("seeded drafts (#63 done-when)", () => {
  // One run, one claim on density quoted in full text, which the critic judged enough, and one on the rise quoted from
  // an abstract, which it judged thin. Each draft is checked without being written. Clean drafts state only what the
  // quotes state; each seeded draft carries one error.
  const CLEAN = [
    "Union density fell from 35% to 11%.",
    "Density fell between 1979 and 2019.",
    "By 2019, density stood at 11%.",
    "In 1979 about 35% of workers were members.",
    "Membership fell by more than two thirds.",
    "Union density in the United States fell sharply (Western, 2011).",
    "As section 2 shows, density fell to 11%.",
    "The fall from 35 percent to 11 percent spans four decades.",
    "We read the full text of each work on union density.",
    "A systematic review found density fell from 35% to 11%.",
    "Some studies report a smaller fall.",
    "Density was 0.35 in 1979 and 0.11 in 2019.",
    "Between 1979 and 2019 the share fell to 11%.",
    "Table 1 lists density at 35% in 1979.",
    "The 1980s saw the steepest part of the fall.",
    "In the US, a systematic review found density fell from 35% to 11%.",
    "We found no systematic review on union density.",
    "This review reports that density fell to 11% by 2019.",
  ]
  const SEEDED: { check: Integrity.Check; text: string; claim: "density" | "abstract" | "none" }[] = [
    { check: "invented-number", text: "Union density fell from 35% to 9%.", claim: "density" },
    { check: "invented-number", text: "Density fell by 40 points.", claim: "density" },
    { check: "invented-number", text: "About 2000 unions closed.", claim: "density" },
    { check: "invented-number", text: "Density fell to 0.08 by 2019.", claim: "density" },
    { check: "invented-number", text: "Density was 12.5% in 2019.", claim: "density" },
    { check: "invented-number", text: "Density fell to 11% (N = 2000).", claim: "density" },
    { check: "method", text: "We conducted a systematic review of union density.", claim: "none" },
    { check: "method", text: "We searched Scopus for studies of union density.", claim: "none" },
    { check: "method", text: "We found 7 studies on union density.", claim: "none" },
    { check: "method", text: "Our meta-analysis shows density fell from 35% to 11%.", claim: "density" },
    { check: "method", text: "We searched OpenAlex for union density.", claim: "none" },
    { check: "thin-evidence", text: "Union decline explains about a fifth of the rise.", claim: "abstract" },
  ]

  test("catches every seeded error and flags no clean draft", async () => {
    const lib = await run()
    const added = await Add.add(
      lib.store,
      { doi: "10.1093/sf/soaa001" },
      {
        ...call("session-adder", "none"),
        crossref: `${origin}/works/`,
        openalex: `${origin}/openalex/`,
        polite: Polite.none,
        render: false,
        allow: (url) => url.origin === origin,
      },
    )
    const session = call("session-abstract", lib.started.run)
    const quoted = Evidence.quote(lib.store, session, {
      address: Find.read(lib.store, { address: Find.outline(lib.store, added.source).short }).sentences[0].address,
    })
    const abstract = Evidence.claim(
      lib.store,
      { ...session, key: `call-${(calls += 1)}` },
      {
        text: "Union decline explains about a fifth of the rise.",
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
      },
    )
    lib.judge({ claim: abstract.claim }, "thin", "A causal share from one abstract.")
    const graph = lib.store.graph()
    const refs = {
      density: ResearchRecord.refOf(graph.latest(lib.claimed.claim)!.revision),
      abstract: ResearchRecord.refOf(graph.latest(abstract.claim)!.revision),
      none: "none" as const,
    }
    const verdict = (text: string, claim: keyof typeof refs) =>
      Integrity.check(lib.store, graph, {
        run: lib.started.run,
        asOfSeq: graph.lastSeq,
        sentences: [{ text, claim: refs[claim] }],
        budgetOver: false,
      })
    const flagged = CLEAN.filter((text) => Integrity.blocking(verdict(text, "density")).length > 0)
    const caught = SEEDED.filter((item) =>
      Integrity.blocking(verdict(item.text, item.claim)).some((finding) => finding.check === item.check),
    )
    console.log(
      `seeded drafts: ${caught.length} of ${SEEDED.length} caught; clean drafts: ${flagged.length} of ${CLEAN.length} flagged`,
    )
    expect(flagged).toEqual([])
    expect(caught.length).toBe(SEEDED.length)
  })
})

describe("sources with a notice (#59)", () => {
  const DOI = "10.1093/sf/soaa001"
  const RETRACTION = {
    DOI: "10.1093/sf/retraction1",
    type: "retraction",
    source: "retraction-watch",
    "record-id": 20946,
    updated: { "date-parts": [[2021, 3, 2]] },
  }
  const CORRECTION = {
    DOI: "10.1093/sf/erratum1",
    type: "erratum",
    source: "publisher",
    updated: { "date-parts": [[2019]] },
  }

  /**
   * Gives the run's source a confirmed DOI and records what Crossref (and OpenAlex) answered about its standing, as
   * library.add or library_standing would: the services' answers are local fixtures.
   */
  function answered(lib: Awaited<ReturnType<typeof run>>, notices: unknown[], openalex?: boolean) {
    const graph = lib.store.graph()
    const id = Find.outline(lib.store, lib.short).source.objectId
    const head = graph.latest(id)!.revision as ResearchRecord.Revision<"source">
    const confirmed = head.body.identifiers.some((each) => each.scheme === "doi")
    const source = confirmed
      ? head
      : (ResearchRecord.create({
          projectId: lib.store.projectId,
          kind: "source",
          schema: "source@1",
          objectId: head.objectId,
          parent: ResearchRecord.refOf(head),
          author: head.author,
          context: head.context,
          body: { ...head.body, identifiers: [{ scheme: "doi", value: DOI }, ...head.body.identifiers] },
        }) as ResearchRecord.Revision<"source">)
    const bytes = (value: unknown) => ({ bytes: new TextEncoder().encode(JSON.stringify(value)) })
    const made = Standing.revisions(lib.store, call(), source, {
      doi: DOI,
      crossref: bytes({ message: { ...WORK, "updated-by": notices } }),
      openalex:
        openalex === undefined ? { found: false } : bytes({ doi: `https://doi.org/${DOI}`, is_retracted: openalex }),
    })
    Receipt.commit(
      lib.store,
      call(),
      Receipt.now(call()),
      {
        tool: Standing.TOOL,
        version: Standing.VERSION,
        replay: "stored",
        input: { sources: [id] },
        output: {},
        schema: { input: "library-standing-input@1", output: "library-standing-output@1" },
      },
      [...(confirmed ? [] : [source]), ...made.revisions],
    )
    return id
  }

  const DRAFT = "Union density fell from 35% to 11% between 1979 and 2019."

  test("a claim citing a retracted source is refused until the researcher accepts it, and is shown beside the claim", async () => {
    const lib = await run()
    const source = answered(lib, [RETRACTION])
    const draft = refused(() => lib.compose([{ text: DRAFT, claim: lib.claimed.claim }]))
    expect(draft.message).toContain(
      `source-standing, sentence 1: claim ${lib.claimed.claim} cites source ${source} (${DOI}), which is retracted (notice 10.1093/sf/retraction1, 2021-03-02, Crossref, from Retraction Watch)`,
    )
    const status = Integrity.standing(lib.store, lib.store.graph(), lib.started.run)
    expect(status.flagged).toEqual([
      expect.objectContaining({ source, status: "retracted", claims: [lib.claimed.claim] }),
    ])
    const finding = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!.checks.find(
      (item) => item.check === "source-standing",
    )!.findings[0]!
    // It rests on the claim alone: the standing answers are among the verdict's inputs, not what an acceptance binds.
    expect(finding.rests.map((ref) => ref.objectId)).toEqual([lib.claimed.claim])
    accept(lib.store, draft.verdict, finding.key, "tty", "The sentence reports the retracted figure as history.")
    const written = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    const view = Answer.read(lib.store, written.answer)
    expect(view.integrity?.checks.find((item) => item.check === "source-standing")?.status).toBe("accepted")
    expect(view.claims[0]?.notices).toEqual([
      { source: 1, status: "retracted", detail: expect.stringContaining("retracted (notice 10.1093/sf/retraction1") },
    ])
    // The tier is untouched: the notice is shown, never folded into it silently.
    expect(view.claims[0]?.tier).toBe("quoted")
    expect(view.references[0]?.standing).toBe("retracted")
    const markdown = AnswerRender.markdown(view)
    expect(markdown).toMatch(/^\*\*Retracted\.\*\* .* is retracted \(notice 10\.1093\/sf\/retraction1/m)
    expect(markdown).toMatch(
      /^- .* \*\*Retracted\.\*\* \*Grade .*; object of study only \(.*not scholarly: retracted \(notice/m,
    )
    // The answer was composed under the cited source's rating, which the rubric's failed gate makes an object of study.
    expect(view.references[0]).toMatchObject({ use: "object-of-study" })
    expect(AnswerRender.html(view)).toContain('<strong class="notice notice-serious">Retracted.</strong>')
    // The verdict names the stored answers it read.
    const verdict = lib.store.graph().latest(written.answer)!.revision as ResearchRecord.Revision<"artifact">
    const checked = verdict.body.inputs
      .map((ref) => lib.store.graph().get(ref))
      .find((item) => item.kind === "artifact" && item.body.transformation === Integrity.TRANSFORMATION)!
    const read = Standing.read(lib.store, lib.store.graph(), source).read
    expect(
      read.every((ref) =>
        (checked as ResearchRecord.Revision<"artifact">).body.inputs.some(
          (input) => input.revisionId === ref.revisionId,
        ),
      ),
    ).toBe(true)
  })

  test("a re-check with the same notices keeps the acceptance; a new notice reopens it", async () => {
    const lib = await run()
    answered(lib, [RETRACTION])
    const draft = refused(() => lib.compose([{ text: DRAFT, claim: lib.claimed.claim }]))
    const key = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!.checks.find(
      (item) => item.check === "source-standing",
    )!.findings[0]!.key
    accept(lib.store, draft.verdict, key)
    // The publisher reports the same retraction too: still one notice.
    answered(lib, [RETRACTION, { ...RETRACTION, source: "publisher", "record-id": undefined }])
    lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    answered(lib, [RETRACTION, CORRECTION])
    refused(() => lib.compose([{ text: DRAFT, claim: lib.claimed.claim }]))
  })

  test("OpenAlex alone flagging it holds the claim, and says the flag is OpenAlex's only", async () => {
    const lib = await run()
    answered(lib, [], true)
    const draft = refused(() => lib.compose([{ text: DRAFT, claim: lib.claimed.claim }]))
    expect(draft.message).toContain("flagged as retracted by OpenAlex only, with no retraction notice in Crossref")
  })

  test("a corrected source is disclosed, not refused", async () => {
    const lib = await run()
    answered(lib, [CORRECTION], false)
    const written = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    const view = Answer.read(lib.store, written.answer)
    expect(view.integrity?.disclosed.map((item) => item.detail)).toEqual([
      expect.stringContaining("which is corrected (notice 10.1093/sf/erratum1, 2019, Crossref, from publisher)"),
    ])
    expect(view.claims[0]?.notices?.[0]?.status).toBe("corrected")
  })

  test("a source never looked up passes, and the answer says how many were not", async () => {
    const lib = await run()
    const written = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    const view = Answer.read(lib.store, written.answer)
    expect(view.integrity?.unchecked).toBe(1)
    expect(written.markdown).toContain(
      "- **Lookup skipped:** The check did not look up 1 cited source for retractions or corrections.",
    )
    expect(Integrity.standing(lib.store, lib.store.graph(), lib.started.run).unchecked).toHaveLength(1)
  })

  test("a notice recorded after the answer was checked is marked as learned since", async () => {
    const lib = await run()
    const written = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    answered(lib, [RETRACTION])
    const view = Answer.read(lib.store, written.answer)
    expect(view.claims[0]?.notices?.[0]).toMatchObject({ status: "retracted", since: true })
    expect(AnswerRender.markdown(view)).toContain("The record learned this after the integrity check ran.")
  })

  test("recorded verdicts replay to the same digest after later answers land past their fence", async () => {
    const lib = await run()
    answered(lib, [RETRACTION])
    refused(() => lib.compose([{ text: DRAFT, claim: lib.claimed.claim }]))
    answered(lib, [RETRACTION, CORRECTION], true)
    const checked = await Evidence.check(lib.store, lib.started.run)
    const integrity = checked.replay.entries.filter((entry) => entry.step === `tool ${Integrity.TOOL}`)
    expect(integrity.map((entry) => entry.status)).toEqual(["match"])
    expect(checked.record.ok).toBe(true)
  })

  test("a version 1 receipt still replays as version 1, with three checks", async () => {
    const lib = await run()
    answered(lib, [RETRACTION])
    const graph = lib.store.graph()
    const input: Integrity.Input = {
      run: lib.started.run,
      asOfSeq: graph.lastSeq,
      sentences: [{ text: DRAFT, claim: ResearchRecord.refOf(graph.latest(lib.claimed.claim)!.revision) }],
      budgetOver: false,
    }
    const v1 = Integrity.check(lib.store, graph, input, "1")
    expect(v1.checks.map((item) => item.check)).toEqual(["invented-number", "method", "thin-evidence"])
    expect(v1.standing).toBeUndefined()
    const bytes = new TextEncoder().encode(Canonical.json(input))
    expect(new TextDecoder().decode(Integrity.rerun(lib.store)(Integrity.TOOL, "1", bytes)!)).toBe(Canonical.json(v1))
    const v2 = JSON.parse(new TextDecoder().decode(Integrity.rerun(lib.store)(Integrity.TOOL, "2", bytes)!))
    expect(v2.checks.at(-1)).toMatchObject({ check: "source-standing", status: "fail" })
    const v3 = JSON.parse(new TextDecoder().decode(Integrity.rerun(lib.store)(Integrity.TOOL, "3", bytes)!))
    expect(v3.checks.map((item: { check: string }) => item.check)).toEqual(
      Integrity.CHECKS.filter((check) => check !== "attribution"),
    )
    const v5 = JSON.parse(new TextDecoder().decode(Integrity.rerun(lib.store)(Integrity.TOOL, "5", bytes)!))
    expect(v5.checks.map((item: { check: string }) => item.check)).toEqual([...Integrity.CHECKS])
    expect(Integrity.rerun(lib.store)(Integrity.TOOL, "10", bytes)).toBeUndefined()
  })
})

// evidence_claim now refuses an agent such a claim; a record written before that may hold one, and so may a researcher's.
const unsupported = (actor: Evidence.Call): Evidence.Call => ({
  ...actor,
  context: { ...(actor.context as object), initiator: { voice: "researcher", id: "owner" } } as never,
})

describe("unsupported claims (version 3)", () => {
  test("a sentence citing a claim its quotes only qualify is refused; uncited, the sentence passes", async () => {
    const lib = await run()
    // The quote is real and shown, but it only qualifies the claim: nothing supports it.
    const weak = Evidence.claim(lib.store, unsupported(lib.reader()), {
      text: "Unions explain most of the rise in inequality.",
      evidence: [{ fragment: lib.quoted.fragment, role: "qualifies" }],
      subquestion: "unions",
    })
    // A new claim on the sub-question: the critic judges its evidence again.
    lib.judge({ subquestion: "unions" }, "enough")
    const draft = (claim?: string) => [
      { text: "Union density fell by about two thirds.", claim: lib.claimed.claim },
      { text: "Unions explain most of the rise in inequality.", ...(claim === undefined ? {} : { claim }) },
    ]
    const refusal = refused(() => lib.compose(draft(weak.claim)))
    expect(refusal.message).toContain(`unsupported-claim, sentence 2: claim ${weak.claim}`)
    expect(refusal.message).toContain("its evidence only qualifies it")
    const verdict = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!
    const finding = verdict.checks.find((item) => item.check === "unsupported-claim")!.findings[0]
    expect(finding.rests.map((ref) => ref.objectId)).toContain(weak.claim)
    // Left without a claim, the sentence is marked unsupported in the answer, and the check passes.
    const answered = lib.compose(draft())
    expect(answered.markdown).toContain("Unions explain most of the rise in inequality. [**unsupported**]")
  })

  test("the researcher can accept the finding, and version 2 never raised it", async () => {
    const lib = await run()
    const weak = Evidence.claim(lib.store, unsupported(lib.reader()), {
      text: "Unions explain most of the rise in inequality.",
      evidence: [{ fragment: lib.quoted.fragment, role: "challenges" }],
      subquestion: "unions",
    })
    // A new claim on the sub-question: the critic judges its evidence again.
    lib.judge({ subquestion: "unions" }, "enough")
    const sentences = [{ text: "Unions explain most of the rise in inequality.", claim: weak.claim }]
    const refusal = refused(() => lib.compose(sentences))
    const graph = lib.store.graph()
    const input: Integrity.Input = {
      run: lib.started.run,
      asOfSeq: graph.lastSeq,
      sentences: [{ text: sentences[0].text, claim: ResearchRecord.refOf(graph.latest(weak.claim)!.revision) }],
      budgetOver: false,
    }
    expect(Integrity.check(lib.store, graph, input, "2").checks.every((item) => item.status === "pass")).toBe(true)
    accept(lib.store, refusal.verdict, `unsupported:${weak.claim}`, "tty", "The sentence reports the detractor itself.")
    expect(lib.compose(sentences).answer).toMatch(/^artifact-/)
  })
})

describe("attribution (version 5)", () => {
  /** The run, plus a claim quoting Western (2011), which Crossref holds with its authors and year. */
  async function western() {
    const lib = await run()
    const added = await Add.add(
      lib.store,
      { doi: "10.1093/sf/soaa001" },
      {
        ...lib.reader(),
        crossref: `${origin}/works/`,
        openalex: `${origin}/openalex/`,
        polite: Polite.none,
        render: false,
        allow: (url) => url.origin === origin,
      },
    )
    const short = Find.outline(lib.store, added.source).short
    const session = call("session-western", lib.started.run)
    const quoted = Evidence.quote(lib.store, session, {
      address: Find.read(lib.store, { address: short }).sentences[0].address,
    })
    const claimed = Evidence.claim(
      lib.store,
      { ...session, key: `call-${(calls += 1)}` },
      {
        text: "Union decline explains about a fifth of the rise.",
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
        subquestion: "unions",
      },
    )
    lib.judge({ subquestion: "unions" }, "enough")
    return { ...lib, western: claimed.claim }
  }

  test("a sentence crediting the quote to an author who wrote none of its sources is refused (evaluation case)", async () => {
    const lib = await western()
    const refusal = refused(() =>
      lib.compose([
        { text: "Ranehill et al. find that union decline explains about a fifth of the rise.", claim: lib.western },
      ]),
    )
    expect(refusal.message).toContain(
      'attribution, sentence 1: the sentence names Ranehill et al., but Ranehill wrote none of the sources its claim quotes: Western (2011), "Union decline and wage inequality"',
    )
    // The operator's text names the source by author, year and title, never by its id.
    expect(refusal.message).not.toMatch(/attribution[^\n]*source-/)
    const finding = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!.checks.find(
      (item) => item.check === "attribution",
    )!.findings[0]
    expect(finding.key).toBe(`attribution:${lib.western}:ranehill et al`)
    expect(finding.rests.map((ref) => ref.objectId)).toContain(lib.western)
    // Named right, the same sentence passes, and the verdict is version 5 with six checks.
    const answered = lib.compose([
      { text: "Western (2011) finds that union decline explains about a fifth of the rise.", claim: lib.western },
    ])
    expect(answered.answer).toMatch(/^artifact-/)
    const verdict = Integrity.latest(lib.store, lib.store.graph(), lib.started.run)!
    expect(verdict.checks.map((item) => [item.check, item.status])).toContainEqual(["attribution", "pass"])
  })

  test("a year more than three years from the source's is refused; a nearby edition passes", async () => {
    const lib = await western()
    const refusal = refused(() =>
      lib.compose([{ text: "Union decline explains about a fifth of the rise (Western, 2024).", claim: lib.western }]),
    )
    expect(refusal.message).toContain(
      "the sentence dates Western's work to 2024, but the source its claim quotes is from 2011",
    )
    expect(
      lib.compose([{ text: "Union decline explains about a fifth of the rise (Western, 2013).", claim: lib.western }])
        .answer,
    ).toMatch(/^artifact-/)
  })

  test("a source with no stored authors cannot be checked, so naming anyone passes; version 4 never checked", async () => {
    const lib = await run()
    const sentences = [
      { text: "Ranehill et al. report that union density fell by about two thirds.", claim: lib.claimed.claim },
    ]
    expect(lib.compose(sentences).answer).toMatch(/^artifact-/)
    const lib2 = await western()
    const graph = lib2.store.graph()
    const input: Integrity.Input = {
      run: lib2.started.run,
      asOfSeq: graph.lastSeq,
      sentences: [
        {
          text: "Ranehill et al. find that union decline explains about a fifth of the rise.",
          claim: ResearchRecord.refOf(graph.latest(lib2.western)!.revision),
        },
      ],
      budgetOver: false,
    }
    expect(Integrity.check(lib2.store, graph, input, "4").checks.map((item) => item.check)).not.toContain("attribution")
    expect(Integrity.check(lib2.store, graph, input).checks.at(-1)).toMatchObject({
      check: "attribution",
      status: "fail",
    })
  })
})

describe("author citations", () => {
  const western = {
    authors: [{ family: "Western", given: "Bruce" }],
    year: 2011,
    title: "Union decline and wage inequality",
  }
  const context = (sentence: string, quoted = "", library = [western]) => ({
    sentence,
    quoted,
    elsewhere: [],
    library: () => library,
  })
  const check = (sentence: string, sources = [western], quoted = "", library = [western]) =>
    Attribution.mentions(sentence).map((mention) =>
      Attribution.problem(mention, sources, context(sentence, quoted, library)),
    )

  test("reads et al., narrative and bracketed citations, and leaves out words and acronyms", () => {
    expect(Attribution.mentions("In Ranehill et al.'s replication, the effect vanished.")).toEqual([
      { written: "Ranehill et al.'s", names: ["Ranehill"], strong: true, listed: [], afterArticle: false },
    ])
    expect(
      Attribution.mentions("The rise is large (Western and Rosenfeld, 2011; see also Card et al., 2004).").map(
        (item) => [item.names, item.year],
      ),
    ).toEqual([
      [["Western", "Rosenfeld"], 2011],
      [["Card"], 2004],
    ])
    expect(
      Attribution.mentions("García Márquez (1967) and van der Berg et al., 2001 differ.").map((item) => item.names),
    ).toEqual([["García Márquez"], ["van der Berg"]])
    for (const text of [
      "The OECD (2019) agrees.",
      "Cohen's d was 0.4 and Cronbach's alpha 0.8.",
      "Wage inequality rose after 1980.",
    ])
      expect(Attribution.mentions(text)).toEqual([])
  })

  test("a single name before a year is an author's only when the library holds one by that name, or the quote names it", () => {
    // Brexit is no author in the library: a thing, not a citation; so is a place after "the".
    expect(check("Union decline sped up after Brexit (2016).")).toEqual([undefined])
    expect(check("Density in the United States (2019) fell.", [western], "the United States")).toEqual([undefined])
    // The one-author form of that case: the quote reports Ranehill, and the sentence credits Ranehill alone.
    const quoted = "Ranehill et al. (2015) found no effect on testosterone."
    expect(check("Ranehill (2015) found no effect.", [western], quoted)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
    expect(check("(Ranehill, 2015) found no effect.", [western], quoted)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
    expect(
      check("Smith (2016) finds the same.", [western], "", [western, { authors: [{ family: "Smith" }] }]),
    ).toMatchObject([{ kind: "author", name: "Smith" }])
    // "et al." is a citation whatever the name.
    expect(check("Smith et al. find the same.")).toMatchObject([{ kind: "author", name: "Smith" }])
  })

  test("a word before a comma is not read as a co-author; a given name never matches", () => {
    for (const text of [
      "Similarly, Western (2011) finds a fifth.",
      "Moreover, Western et al. (2011) find a fifth.",
      "In Sweden, Western et al. (2011) find a fifth.",
      "In the United States, Western et al. find a fifth.",
      "Western's (2011) estimate is a fifth.",
    ])
      expect(check(text)).toEqual([undefined])
    expect(check("Bruce et al. (2011) find a fifth.")).toMatchObject([{ kind: "author", name: "Bruce" }])
  })

  test("a finding reported second-hand passes when the sentence says who reports it", () => {
    const quoted = "Ranehill et al. (2015) found no effect on testosterone."
    expect(check("Western (2011), citing Ranehill et al. (2015), reports no effect.", [western], quoted)).toEqual([
      undefined,
      undefined,
    ])
    expect(check("Ranehill et al. (2015) found no effect.", [western], quoted)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
  })

  test("a name from the title, a contrast with a source cited elsewhere, or a source without authors passes", () => {
    expect(check("Union (2011) data agree.", [western], "", [{ authors: [{ family: "Union" }] }])).toEqual([undefined])
    const sentence = "Unlike Card et al., this study finds a large effect."
    expect(
      Attribution.mentions(sentence).map((mention) =>
        Attribution.problem(mention, [western], {
          ...context(sentence),
          elsewhere: [{ authors: [{ family: "Card" }] }],
        }),
      ),
    ).toEqual([undefined])
    expect(check("Ranehill et al. find it.", [western, { authors: [] }])).toEqual([undefined])
  })
})

describe("second-hand reports (version 6)", () => {
  // Fixtures from #141's classification of the 37 version 5 findings on the evaluation's answers: 1 true misattribution, 2
  // unhedged second-hand, 34 hedged second-hand. The cited source is Barel et al. (2024), which reports Ranehill 2015.
  const barel = { authors: [{ family: "Barel" }, { family: "Cohen" }], year: 2024, title: "Power posing revisited" }
  const REPORTS = "Ranehill et al. (2015) found no effect of power posing on testosterone or cortisol."
  const SILENT = "Hormonal effects of the original study did not replicate."
  const flagged = (sentence: string, quoted: string, reported: boolean) =>
    Attribution.mentions(sentence).flatMap((mention) => {
      const problem = Attribution.problem(mention, [barel], {
        sentence,
        quoted,
        elsewhere: [],
        library: () => [barel],
        reported: reported && Attribution.reports(sentence),
      })
      return problem === undefined ? [] : [problem]
    })

  test("a hedged report whose quote names the author passes at version 6, and failed at version 5", () => {
    for (const sentence of [
      "As summarised in an umbrella review, Ranehill et al. (2015) found no hormonal effect.",
      "A later commentary reports that Ranehill et al. found no effect on testosterone.",
      "According to a secondary paper, Ranehill et al. (2015) found no effect.",
      "Ranehill et al. (2015), as reported in a 2024 review, found no effect on cortisol.",
      "The null hormonal result of Ranehill et al. is cited by a later replication.",
      "The 2024 study describes Ranehill et al. as having failed to replicate the hormone effects.",
      "Ranehill et al. (2015) is described as the largest replication.",
      "Ranehill et al. is described only second-hand.",
    ]) {
      expect(flagged(sentence, REPORTS, true)).toEqual([])
      expect(flagged(sentence, REPORTS, false)).toMatchObject([{ kind: "author", name: "Ranehill" }])
    }
  })

  test("the evaluation's misattribution and unhedged second-hand reports are still refused", () => {
    // C1-Q2-r1: the quote is Barel's and does not name Ranehill, and the sentence does not say it is reported.
    expect(flagged("Ranehill et al. describe the original study's hormone results.", SILENT, true)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
    // A hedge does not help when the quote never names the author.
    expect(flagged("As reported in a review, Ranehill et al. found no effect.", SILENT, true)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
    // The quote names Ranehill, but the sentence credits the finding as if Ranehill were cited directly.
    expect(flagged("Ranehill et al. (2015) found no effect on testosterone.", REPORTS, true)).toMatchObject([
      { kind: "author", name: "Ranehill" },
    ])
  })

  test('"describe" alone does not say a finding is reported', () => {
    expect(Attribution.reports("Ranehill et al. describe the original results.")).toBe(false)
    expect(Attribution.reports("as described by Barel et al.")).toBe(true)
  })
})

describe("the four findings left on the evaluation's answers (version 6)", () => {
  /** A claim quoting one sentence of a work's abstract, on the run's one sub-question. */
  async function quoting(lib: Awaited<ReturnType<typeof run>>, doi: string, sentence: number) {
    const added = await Add.add(
      lib.store,
      { doi },
      {
        ...lib.reader(),
        crossref: `${origin}/works/`,
        openalex: `${origin}/openalex/`,
        polite: Polite.none,
        render: false,
        allow: (url) => url.origin === origin,
      },
    )
    const short = Find.outline(lib.store, added.source).short
    const session = call(`session-${doi}-${sentence}`, lib.started.run)
    const fragment = Evidence.quote(lib.store, session, {
      address: Find.read(lib.store, { address: short }).sentences[sentence]!.address,
    }).fragment
    return Evidence.claim(
      lib.store,
      { ...session, key: `call-${(calls += 1)}` },
      {
        text: `Claim from ${doi}, sentence ${sentence + 1}.`,
        evidence: [{ fragment, role: "supports" }],
        subquestion: "unions",
      },
    ).claim
  }

  const attribution = (lib: Awaited<ReturnType<typeof run>>, sentences: { text: string; claim: string }[]) => {
    const graph = lib.store.graph()
    return Integrity.check(lib.store, graph, {
      run: lib.started.run,
      asOfSeq: graph.lastSeq,
      sentences: sentences.map((item) => ({
        text: item.text,
        claim: ResearchRecord.refOf(graph.latest(item.claim)!.revision),
      })),
      budgetOver: false,
    }).checks.find((item) => item.check === "attribution")!
  }

  test("each is refused as the evaluation run wrote it, with a repair that names the source quoted, and passes once repaired", async () => {
    const lib = await run()
    const reports = await quoting(lib, "10.1000/barel2024", 0)
    const original = await quoting(lib, "10.1000/barel2024", 1)
    const cohort = await quoting(lib, "10.1000/umbrella2017", 0)
    const metaAnalysis = await quoting(lib, "10.1000/umbrella2017", 1)
    const pooling = await quoting(lib, "10.1000/umbrella2017", 2)
    lib.judge({ subquestion: "unions" }, "enough")

    // T, C1-Q2-r1 s3: Barel's words credited to Ranehill.
    const t = attribution(lib, [
      {
        text: "Ranehill et al. describe the original as a random-assignment high- versus low-power posing experiment.",
        claim: original,
      },
    ])
    expect(t.status).toBe("fail")
    expect(t.findings[0]!.detail).toContain(
      "the quoted words are Barel and Cohen (2024)'s, and they do not name Ranehill",
    )
    expect(t.findings[0]!.close).toContain(
      'credit the words to Barel and Cohen (2024) ("Barel and Cohen (2024) describe…")',
    )
    expect(
      attribution(lib, [
        {
          text: "Barel and Cohen (2024) describe the original as a random-assignment high- versus low-power posing experiment.",
          claim: original,
        },
      ]).status,
    ).toBe("pass")

    // U, C1-Q2-r1 s17 and C1-Q3-r1 s2: the named study's finding, reported second-hand without saying so.
    const u = attribution(lib, [
      {
        text: "Ranehill et al. (2015), using a substantially larger sample, could not replicate the effects on testosterone.",
        claim: reports,
      },
      {
        text: "A Danish nationwide cohort of 657,461 children (Hviid et al.) found no increased autism risk after MMR vaccination.",
        claim: cohort,
      },
    ])
    expect(u.findings.map((item) => item.sentence)).toEqual([1, 2])
    expect(u.findings[0]!.detail).toContain("Ranehill's finding reaches the record only through Barel and Cohen (2024)")
    expect(u.findings[0]!.close).toContain(
      'say that it is reported: "Ranehill et al. (2015), as reported by Barel and Cohen (2024), …"',
    )
    expect(u.findings[1]!.close).toContain("as reported by Modabbernia et al. (2017)")
    expect(
      attribution(lib, [
        {
          text: "Ranehill et al. (2015), as reported by Barel and Cohen (2024), could not replicate the effects on testosterone.",
          claim: reports,
        },
        {
          text: "A Danish nationwide cohort of 657,461 children (Hviid et al.), as reported in an umbrella review, found no increased autism risk.",
          claim: cohort,
        },
      ]).status,
    ).toBe("pass")

    // H, C1-Q3-r1 s11 to s13: the follow-on sentence takes the hedge of the one before it on the same source.
    const follow = [
      {
        text: "A meta-analysis by Taylor et al., as reported in an umbrella review, found no higher autism risk in vaccinated children.",
        claim: metaAnalysis,
      },
      {
        text: "Taylor et al.'s separate pooling of three MMR-specific studies found a non-significant decrease in autism risk.",
        claim: pooling,
      },
    ]
    expect(attribution(lib, follow).status).toBe("pass")
    // Alone, or after a sentence on another source, it has no hedge to take.
    expect(attribution(lib, [follow[1]!]).status).toBe("fail")
    expect(
      attribution(lib, [{ text: "Union density fell by about two thirds.", claim: lib.claimed.claim }, follow[1]!])
        .status,
    ).toBe("fail")
  })
})
describe("a claim citing a source whose DOI was not confirmed", () => {
  const DRAFT = "Union density fell from 35% to 11% between 1979 and 2019."
  const WRONG = "10.1111/1467-9213.00273"

  /** A new revision of the run's source with these identifiers, as library.add writes after a DOI check. */
  function identified(lib: Awaited<ReturnType<typeof run>>, identifiers: { scheme: string; value: string }[]) {
    const id = Find.outline(lib.store, lib.short).source.objectId
    const head = lib.store.graph().latest(id)!.revision as ResearchRecord.Revision<"source">
    const source = ResearchRecord.create({
      projectId: lib.store.projectId,
      kind: "source",
      schema: "source@1",
      objectId: head.objectId,
      parent: ResearchRecord.refOf(head),
      author: head.author,
      context: head.context,
      body: { ...head.body, identifiers },
    })
    Receipt.commit(
      lib.store,
      call(),
      Receipt.now(call()),
      {
        tool: Add.TOOL,
        version: Add.VERSION,
        replay: "stored",
        input: { sources: [id] },
        output: {},
        schema: { input: "library-add-input@1", output: "library-add-output@1" },
      },
      [source],
    )
    return id
  }

  test("carries the doi-unverified flag in research_claims, research_status and the answer, until a DOI is confirmed", async () => {
    const lib = await run()
    const source = identified(lib, [{ scheme: Add.UNVERIFIED, value: WRONG }])
    const graph = lib.store.graph()
    expect(Evidence.claims(lib.store, graph, lib.started.run)[0]?.flags).toEqual(["doi-unverified"])
    expect(Integrity.standing(lib.store, graph, lib.started.run).unconfirmed).toEqual([
      { source, doi: WRONG, claims: [lib.claimed.claim] },
    ])
    const flagged = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    const view = Answer.read(lib.store, flagged.answer)
    expect(view.claims[0]?.flags).toEqual(["doi-unverified"])
    expect(view.claims[0]?.tier).toBe("quoted")
    expect(AnswerRender.markdown(view)).toContain("the library could not confirm the source's DOI against its copy")

    // A later add confirms the right DOI: the source's head drops the unconfirmed one and the flag clears.
    identified(lib, [{ scheme: "doi", value: "10.1093/sf/soaa001" }])
    const after = lib.store.graph()
    expect(Evidence.claims(lib.store, after, lib.started.run)[0]?.flags).toEqual([])
    expect(Integrity.standing(lib.store, after, lib.started.run).unconfirmed).toEqual([])
    const clean = lib.compose([{ text: DRAFT, claim: lib.claimed.claim }])
    expect(Answer.read(lib.store, clean.answer).claims[0]?.flags).toEqual([])
  })
})
