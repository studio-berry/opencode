import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Replay, Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Find } from "../src/find.js"
import { Polite } from "../src/polite.js"
import { Receipt } from "../src/receipt.js"
import { Search } from "../src/search.js"
import { Searched } from "../src/searched.js"
import { Trial } from "../src/trial.js"

setDefaultTimeout(30_000)

// Shaped after ClinicalTrials.gov API v2's single-study answer; not a captured live answer.
const STUDY = {
  protocolSection: {
    identificationModule: {
      nctId: "NCT02432287",
      briefTitle: "Targeting Aging With Metformin",
      officialTitle: "Targeting Aging With Metformin: a randomized trial in older adults",
    },
    statusModule: {
      overallStatus: "RECRUITING",
      startDateStruct: { date: "2016-01", type: "ACTUAL" },
      studyFirstSubmitDate: "2015-04-28",
      lastUpdatePostDateStruct: { date: "2024-02-01", type: "ACTUAL" },
    },
    sponsorCollaboratorsModule: { leadSponsor: { name: "American Federation for Aging Research" } },
    descriptionModule: {
      briefSummary:
        "This trial tests whether metformin delays\nage-related disease.\n\nIt enrolls adults aged 65 to 79.",
    },
    conditionsModule: { conditions: ["Aging", "Multimorbidity"] },
    designModule: {
      studyType: "INTERVENTIONAL",
      phases: ["PHASE3"],
      enrollmentInfo: { count: 3000, type: "ESTIMATED" },
    },
    armsInterventionsModule: {
      interventions: [{ type: "DRUG", name: "Metformin", description: "1500 mg daily." }],
    },
    outcomesModule: {
      primaryOutcomes: [{ measure: "Time to first age-related disease", timeFrame: "6 years" }],
    },
    eligibilityModule: {
      eligibilityCriteria: "Inclusion Criteria:\n\n* Age 65 to 79",
      sex: "ALL",
      minimumAge: "65 Years",
    },
  },
  hasResults: false,
}

const TRIALS_SEARCH = JSON.stringify({
  studies: [
    {
      protocolSection: {
        identificationModule: { nctId: "NCT02432287", briefTitle: "Targeting Aging With Metformin" },
        statusModule: { startDateStruct: { date: "2016-01" } },
      },
    },
  ],
})

const OPENALEX = JSON.stringify({
  results: [{ title: "Metformin and ageing", doi: "https://doi.org/10.1/met", publication_year: 2020 }],
})

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url)
    if (url.pathname === "/studies/NCT02432287") return Response.json(STUDY)
    if (url.pathname === "/studies/NCT00000002") return Response.json({ ...STUDY })
    if (url.pathname === "/studies")
      return new Response(TRIALS_SEARCH, { headers: { "content-type": "application/json" } })
    if (url.pathname === "/openalex") return new Response(OPENALEX, { headers: { "content-type": "application/json" } })
    return new Response("not found", { status: 404 })
  },
})
const origin = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  Search.reset()
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function library() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-providers-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return store
}

const actor: Receipt.Actor = {
  program: "research@2.3.0",
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
}

const agent = (): Add.Options => ({
  ...actor,
  clinicalTrials: `${origin}/studies/`,
  polite: Polite.none,
  render: false,
  ocr: false,
  titleSearch: false,
  allow: (url) => url.origin === origin,
})

describe("a trial registration added to the library", () => {
  test("is a dataset whose every field names the registry's stored answer, with its record as quotable text", async () => {
    const store = library()
    const added = await Add.add(store, { trial: "nct02432287" }, agent())
    expect(added.status).toBe("added")
    const graph = store.graph()
    const source = graph.get(added.source, "source")
    const copy = graph.get(added.copy!, "copy")
    expect(source.body.type).toBe("dataset")
    expect(source.body.identifiers).toEqual([{ scheme: "nct", value: "NCT02432287" }])
    // The copy is the registry's JSON byte for byte, and it is the origin every field names.
    expect(copy.body.mediaType).toBe("application/json")
    expect(copy.body.retrieved.from).toBe(`${origin}/studies/NCT02432287?format=json`)
    for (const field of Object.values(source.body.fields))
      expect(field.origin).toEqual({ by: "service", service: "clinicaltrials", response: copy.body.blob })
    expect(source.body.fields.title!.value).toBe("Targeting Aging With Metformin: a randomized trial in older adults")
    expect(source.body.fields["title-short"]!.value).toBe("Targeting Aging With Metformin")
    expect(source.body.fields.issued!.value).toEqual({ "date-parts": [[2015, 4, 28]] })
    expect(source.body.fields.version!.value).toBe("2024-02-01")
    expect(source.body.fields.author!.value).toEqual([{ family: "American Federation for Aging Research" }])
    const representation = graph.get(added.representation!, "representation")
    expect(representation.body.extractor).toEqual(Trial.EXTRACTOR)
    const outline = Find.outline(store, added.source.objectId)
    expect(outline.sections.map((section) => section.heading)).toEqual(
      expect.arrayContaining(["Brief summary", "Design", "Interventions", "Primary outcomes", "Eligibility", "Status"]),
    )
    const hits = Find.grep(store, { pattern: "metformin delays age-related disease" })
    expect(hits.hits).toHaveLength(1)
    expect(store.verify().ok).toBe(true)
  })

  test("is held once: asked again under any spelling, the registry is not asked again", async () => {
    const store = library()
    const first = await Add.add(store, { trial: "NCT02432287" }, agent())
    let asked = 0
    const again = await Add.add(
      store,
      { trial: " nct02432287 " },
      {
        ...agent(),
        allow: (url) => {
          asked += 1
          return url.origin === origin
        },
      },
    )
    expect(again.source).toEqual(first.source)
    expect(asked).toBe(0)
  })

  test("refuses what is not a trial id, and a registry answer for another study, writing nothing", async () => {
    const store = library()
    await expect(Add.add(store, { trial: "NCT123" }, agent())).rejects.toThrow("is not a ClinicalTrials.gov id")
    await expect(Add.add(store, { trial: "NCT00000002" }, agent())).rejects.toThrow(
      "did not answer with the registration",
    )
    await expect(Add.add(store, { trial: "NCT99999999" }, agent())).rejects.toThrow("has no study NCT99999999")
    expect(store.head()).toBeUndefined()
  })
})

/** A `library.find` receipt as the find tool writes it (packages/research tools.ts). */
function commitSearch(store: Store.Store, results: readonly Search.Result[], missed: readonly Search.Miss[] = []) {
  const kept = Searched.store(store, actor, results)
  const written = Receipt.commit(
    store,
    actor,
    Receipt.now(actor),
    {
      tool: Searched.TOOL,
      version: "1",
      replay: "stored",
      input: { query: "metformin", limit: 5 },
      output: { asked: results.map((result) => result.source), searches: kept.entries, missed },
      schema: { input: `${Searched.TOOL}-input@1`, output: Searched.OUTPUT },
    },
    kept.revisions,
  )
  return { written, kept }
}

describe("a search kept in the record", () => {
  const options = {
    allow: (url: URL) => url.origin === origin,
    openalex: `${origin}/openalex`,
    clinicalTrials: `${origin}/studies`,
  }

  test("stores each provider's answer as an artifact the receipt writes, cited as the works' origin", async () => {
    const store = library()
    const several = await Search.findAll("metformin", 5, ["openalex", "clinicaltrials"], options)
    const { written, kept } = commitSearch(store, several.results)
    const graph = store.graph()
    const receipt = graph.get(written.receipt, "receipt")
    expect(kept.revisions).toHaveLength(2)
    expect(receipt.body.written).toEqual(
      kept.revisions.map(ResearchRecord.refOf).toSorted((a, b) => a.objectId.localeCompare(b.objectId)),
    )
    for (const entry of kept.entries) {
      const artifact = graph.get(entry.artifact, "artifact")
      expect(artifact.body.inputs).toEqual([])
      expect(Searched.providerOf(artifact)).toBe(entry.provider)
      expect(artifact.body.output.digest).toBe(entry.origin.response)
      // The contract requires the answer's bytes: the record cannot lose them unnoticed.
      expect(ResearchRecord.blobs(artifact)).toContain(entry.origin.response)
    }
    expect(store.verify().ok).toBe(true)
    // The receipt names the providers that answered, in order.
    if (receipt.body.step.kind !== "tool" || receipt.body.step.output === "none") throw new Error("not a tool step")
    const output = store.readBlob(receipt.body.step.output.digest as Canonical.Digest)
    expect(Searched.providers(receipt.body.step.output.schema, output)).toEqual([
      { provider: "openalex", works: 1 },
      { provider: "clinicaltrials", works: 1 },
    ])
  })

  test("replay rechecks the works from the stored answers, with no network", async () => {
    const store = library()
    const several = await Search.findAll("metformin", 5, ["openalex", "clinicaltrials"], options)
    commitSearch(store, several.results)
    const report = Replay.run(store, { recheck: Searched.recheck })
    const entry = report.entries.find((item) => item.step.includes("library.find"))!
    expect(entry.status).toBe("match")
    expect(entry.detail).toContain("OpenAlex, ClinicalTrials.gov")
    // Without the recheck, the same step is judged on intact files alone.
    expect(Replay.run(store).entries.find((item) => item.step.includes("library.find"))!.detail).toBe(
      "the stored output is intact",
    )
  })

  test("a stored answer that lists other works than the receipt is a mismatch", async () => {
    const store = library()
    const result = await Search.find("metformin", 5, { ...options, mode: "openalex" })
    const { written } = commitSearch(store, [{ ...result, works: [{ title: "Not in the answer" }] }])
    const receipt = store.graph().get(written.receipt, "receipt")
    if (receipt.body.step.kind !== "tool" || receipt.body.step.output === "none") throw new Error("not a tool step")
    const checked = Searched.recheck(
      receipt.body.step,
      store.readBlob(receipt.body.step.output.digest as Canonical.Digest),
      (digest) => store.readBlob(digest as Canonical.Digest),
    )
    expect(checked).toEqual({
      ok: false,
      detail: "OpenAlex: its stored answer lists other works than the receipt recorded",
    })
  })

  test("the same answer asked again cites the artifact already written", async () => {
    const store = library()
    const first = await Search.find("metformin", 5, { ...options, mode: "openalex" })
    commitSearch(store, [first])
    const cached = await Search.find("metformin", 5, { ...options, mode: "openalex" })
    expect(cached.cachedAt).toBeDefined()
    const again = Searched.store(store, actor, [cached])
    expect(again.revisions).toEqual([])
  })

  test("outputs from before answers were stored still name their provider and are left to the intact-file check", () => {
    const v2 = new TextEncoder().encode(JSON.stringify({ works: [{ title: "a" }], source: "crossref", missed: [] }))
    const v1 = new TextEncoder().encode(JSON.stringify({ works: [{ title: "a" }, { title: "b" }] }))
    expect(Searched.providers("library.find-output@2", v2)).toEqual([{ provider: "crossref", works: 1 }])
    expect(Searched.providers("library.find-output@1", v1)).toEqual([{ provider: "openalex", works: 2 }])
    expect(
      Searched.recheck(
        { tool: "library.find", output: { schema: "library.find-output@2" } },
        v2,
        () => new Uint8Array(),
      ),
    ).toBeUndefined()
  })
})
