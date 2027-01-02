import { afterEach, describe, expect, test } from "bun:test"
import { Search } from "../src/search.js"

const OPENALEX = JSON.stringify({
  results: [
    { title: "The Future of Remote Work", doi: "https://doi.org/10.2139/ssrn.3638597", publication_year: 2020 },
    { title: null, doi: null },
  ],
})

const CROSSREF = JSON.stringify({
  status: "ok",
  message: {
    items: [
      {
        title: ["Remote work and <i>productivity</i>\n evidence"],
        DOI: "10.1016/J.LABECO.2023.1",
        issued: { "date-parts": [[2023, 4]] },
      },
      { title: [], DOI: "10.1/none" },
      { title: ["No date"], DOI: "10.1/nodate", issued: { "date-parts": [[null]] } },
    ],
  },
})

const S2 = JSON.stringify({
  total: 2,
  data: [
    {
      paperId: "a",
      title: "Does working from home work?",
      year: 2015,
      externalIds: { DOI: "10.1093/QJE/QJU032", MAG: "1" },
    },
    { paperId: "b", title: "A preprint", year: null, externalIds: { ArXiv: "2001.00001" } },
  ],
})

interface Seen {
  readonly url: URL
  readonly headers: Headers
}

/** A fake network: each host answers with the status and body given, and every request is kept. */
function network(
  answers: Partial<Record<string, { status: number; body?: string; headers?: Record<string, string> }>>,
) {
  const seen: Seen[] = []
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    seen.push({ url, headers: new Headers(init?.headers) })
    const answer = answers[url.hostname]
    if (answer === undefined) throw new Error(`no route to ${url.hostname}`)
    return new Response(answer.body ?? "", { status: answer.status, headers: answer.headers })
  }) as typeof globalThis.fetch
  return { fetch: fake, seen, hosts: () => seen.map((each) => each.url.hostname) }
}

const allow = () => true
// A daily cap is refused with a long wait, which Fetch does not sit through.
const SPENT = { status: 429, body: "{}", headers: { "retry-after": "40000" } }

afterEach(() => {
  Search.reset()
  delete process.env.S2_API_KEY
  delete process.env.CROSSREF_MAILTO
})

describe("Search.mode", () => {
  test("names a source or falls back to auto", () => {
    expect(Search.mode({})).toBe("auto")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: " OpenAlex " })).toBe("openalex")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: "crossref" })).toBe("crossref")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: "semanticscholar" })).toBe("semanticscholar")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: "europepmc" })).toBe("europepmc")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: "clinicaltrials" })).toBe("clinicaltrials")
    expect(Search.mode({ OPENCODE_RESEARCH_SEARCH: "google" })).toBe("auto")
  })
})

describe("Search.find", () => {
  test("auto: OpenAlex answers, and no other source is asked", async () => {
    const net = network({ "api.openalex.org": { status: 200, body: OPENALEX } })
    const result = await Search.find("remote work", 5, { allow, mode: "auto", fetch: net.fetch })
    const { response, ...rest } = result
    expect(rest).toEqual({
      source: "openalex",
      missed: [],
      works: [{ title: "The Future of Remote Work", doi: "10.2139/ssrn.3638597", year: 2020 }],
    })
    // The raw answer comes back byte for byte, so the caller can store what the works were read from.
    expect(new TextDecoder().decode(response.bytes)).toBe(OPENALEX)
    expect(response.url).toBe(net.seen[0]!.url.href)
    expect(net.hosts()).toEqual(["api.openalex.org"])
    expect(net.seen[0]!.url.searchParams.get("per-page")).toBe("5")
  })

  test("auto: a database the user turned off is not asked, and the record says so", async () => {
    const net = network({ "api.crossref.org": { status: 200, body: CROSSREF } })
    const result = await Search.find("remote teams", 5, {
      allow,
      mode: "auto",
      allowed: ["crossref", "europepmc"],
      fetch: net.fetch,
    })
    expect(net.hosts()).toEqual(["api.crossref.org"])
    expect(result.source).toBe("crossref")
    expect(result.missed).toEqual([
      { source: "openalex", reason: "turned off in settings" },
      { source: "semanticscholar", reason: "turned off in settings" },
    ])
  })

  test("auto: with no general index allowed, it asks what is", async () => {
    const net = network({ "www.ebi.ac.uk": { status: 500 }, "clinicaltrials.gov": { status: 500 } })
    const asked = Search.find("statins", 5, {
      allow,
      mode: "auto",
      allowed: ["europepmc", "clinicaltrials"],
      fetch: net.fetch,
    })
    expect(asked).rejects.toThrow("turned off in settings")
    await asked.catch(() => undefined)
    expect(new Set(net.hosts())).toEqual(new Set(["www.ebi.ac.uk", "clinicaltrials.gov"]))
  })

  test("auto: spent OpenAlex credit moves to Crossref, and OpenAlex is not asked again until 00:00 UTC", async () => {
    const net = network({ "api.openalex.org": SPENT, "api.crossref.org": { status: 200, body: CROSSREF } })
    let now = Date.UTC(2026, 11, 10, 6, 0)
    const options = { allow, mode: "auto" as const, fetch: net.fetch, now: () => now }
    const first = await Search.find("remote work", 3, options)
    expect(first.source).toBe("crossref")
    expect(first.missed).toHaveLength(1)
    expect(first.missed[0]!.source).toBe("openalex")
    expect(first.missed[0]!.reason).toContain("429")
    expect(first.works).toEqual([
      { title: "Remote work and productivity evidence", doi: "10.1016/j.labeco.2023.1", year: 2023 },
      { title: "No date", doi: "10.1/nodate" },
    ])

    const second = await Search.find("remote work", 3, options)
    expect(second.source).toBe("crossref")
    expect(second.missed[0]!.reason).toContain("2026-12-11T00:00:00.000Z")
    expect(net.hosts().filter((host) => host === "api.openalex.org")).toHaveLength(1)

    now = Date.UTC(2026, 11, 11, 0, 1)
    await Search.find("remote work", 3, options)
    expect(net.hosts().filter((host) => host === "api.openalex.org")).toHaveLength(2)
  })

  test("Crossref is asked for research types only, and for the polite pool only with an address", async () => {
    const net = network({ "api.crossref.org": { status: 200, body: CROSSREF } })
    await Search.find("remote work", 3, { allow, mode: "crossref", fetch: net.fetch })
    const url = net.seen[0]!.url
    expect(url.searchParams.get("filter")).toContain("type:journal-article")
    expect(url.searchParams.get("filter")).not.toContain("peer-review")
    expect(url.searchParams.has("mailto")).toBe(false)
    process.env.CROSSREF_MAILTO = "someone@example.org"
    Search.reset() // else the cache answers the repeat
    await Search.find("remote work", 3, { allow, mode: "crossref", fetch: net.fetch })
    expect(net.seen[1]!.url.searchParams.get("mailto")).toBe("someone@example.org")
  })

  test("Crossref queries go one at a time, spaced, even when sent together", async () => {
    let open = 0
    let most = 0
    const times: number[] = []
    const fetch = (async () => {
      times.push(Date.now())
      most = Math.max(most, ++open)
      await new Promise((resolve) => setTimeout(resolve, 30))
      open--
      return new Response(CROSSREF, { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const options = { allow, mode: "crossref" as const, fetch, crossrefGapMs: 120 }
    await Promise.all([Search.find("a", 1, options), Search.find("b", 1, options), Search.find("c", 1, options)])
    expect(most).toBe(1)
    const sorted = times.toSorted((x, y) => x - y)
    expect(sorted[1]! - sorted[0]!).toBeGreaterThanOrEqual(110)
    expect(sorted[2]! - sorted[1]!).toBeGreaterThanOrEqual(110)
  })

  test("a lane's gap counts from the end of the request before, so a slow (retried) one is not followed at once", async () => {
    const started: number[] = []
    const slow = () =>
      Search.inLane("test-gap", 50, async () => {
        started.push(Date.now())
        await new Promise((resolve) => setTimeout(resolve, 150))
      })
    await Promise.all([slow(), slow()])
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(190)
  })

  test("a Crossref 429 is asked again up to three times, and a failed query does not stop the queue", async () => {
    let calls = 0
    const fetch = (async () => {
      calls++
      return calls <= 3
        ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } })
        : new Response(CROSSREF, { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const options = { allow, mode: "crossref" as const, fetch, crossrefGapMs: 1 }
    const found = await Search.find("retried", 1, options)
    expect(calls).toBe(4)
    expect(found.source).toBe("crossref")
    const refused = (async () => new Response("no", { status: 500 })) as unknown as typeof globalThis.fetch
    await expect(Search.find("broken", 1, { ...options, fetch: refused })).rejects.toThrow("500")
    expect((await Search.find("after", 1, options)).source).toBe("crossref")
  })

  test("auto: Semantic Scholar answers when both others fail, with its key in a header only", async () => {
    process.env.S2_API_KEY = "secret-key"
    const net = network({
      "api.openalex.org": { status: 500 },
      "api.crossref.org": { status: 503, body: "", headers: { "retry-after": "40000" } },
      "api.semanticscholar.org": { status: 200, body: S2 },
    })
    const result = await Search.find("working from home", 2, { allow, mode: "auto", fetch: net.fetch })
    expect(result.source).toBe("semanticscholar")
    expect(result.missed.map((miss) => miss.source)).toEqual(["openalex", "crossref"])
    expect(result.works).toEqual([
      { title: "Does working from home work?", doi: "10.1093/qje/qju032", year: 2015 },
      { title: "A preprint" },
    ])
    const s2 = net.seen.find((each) => each.url.hostname === "api.semanticscholar.org")!
    expect(s2.headers.get("x-api-key")).toBe("secret-key")
    expect(s2.url.href).not.toContain("secret-key")
    for (const other of net.seen.filter((each) => each.url.hostname !== "api.semanticscholar.org"))
      expect(other.headers.get("x-api-key")).toBeNull()
  })

  test("pinned: a source that cannot answer is an error, never a switch", async () => {
    const net = network({ "api.openalex.org": SPENT, "api.crossref.org": { status: 200, body: CROSSREF } })
    const error = await Search.find("remote work", 3, { allow, mode: "openalex", fetch: net.fetch }).catch((e) => e)
    expect(error).toBeInstanceOf(Search.SearchError)
    expect(error.message).toContain("pins its search source to openalex")
    expect(net.hosts()).toEqual(["api.openalex.org"])
  })

  test("auto: every source failing is an error naming each", async () => {
    const net = network({})
    const error = await Search.find("x", 1, { allow, mode: "auto", fetch: net.fetch }).catch((e) => e)
    expect(error).toBeInstanceOf(Search.SearchError)
    expect(error.missed.map((miss: Search.Miss) => miss.source)).toEqual(["openalex", "crossref", "semanticscholar"])
  })

  test("a refused URL is a miss: the session's rules still decide every request", async () => {
    const net = network({ "api.crossref.org": { status: 200, body: CROSSREF } })
    const result = await Search.find("x", 1, {
      allow: (url) => url.hostname !== "api.openalex.org",
      mode: "auto",
      fetch: net.fetch,
    })
    expect(result.source).toBe("crossref")
    expect(result.missed[0]!.reason).toContain("not allowed")
    expect(net.hosts()).toEqual(["api.crossref.org"])
  })

  test("Crossref titles lose all markup, nested tags and stray angle brackets included", async () => {
    const body = JSON.stringify({
      message: {
        items: [{ title: ["<<i>script>alert(1)<</i>/script> Unions <jats:sub>2</jats:sub> a < b"], DOI: "10.1/x" }],
      },
    })
    const net = network({ "api.crossref.org": { status: 200, body } })
    const result = await Search.find("x", 1, { allow, mode: "crossref", fetch: net.fetch })
    expect(result.works[0]!.title).toBe("alert(1) Unions 2 a b")
    expect(result.works[0]!.title).not.toMatch(/[<>]/)
  })

  test("a repeated search is answered from the cache, marked with when it was fetched", async () => {
    const net = network({ "api.openalex.org": { status: 200, body: OPENALEX } })
    let now = Date.UTC(2026, 11, 10, 6, 0)
    const options = { allow, mode: "auto" as const, fetch: net.fetch, now: () => now }
    const first = await Search.find("Remote  work", 5, options)
    expect(first.cachedAt).toBeUndefined()
    now += 60_000
    const second = await Search.find("remote work", 5, options)
    expect(second.works).toEqual(first.works)
    expect(second.source).toBe("openalex")
    expect(second.cachedAt).toBe("2026-12-10T06:00:00.000Z")
    expect(net.hosts()).toHaveLength(1)
    // Another size is another search.
    await Search.find("remote work", 6, options)
    expect(net.hosts()).toHaveLength(2)
    now += Search.CACHE_MS
    await Search.find("remote work", 5, options)
    expect(net.hosts()).toHaveLength(3)
  })

  test("Semantic Scholar requests are spaced, even when sent together", async () => {
    const times: number[] = []
    const fetch = (async () => {
      times.push(Date.now())
      return new Response(S2, { status: 200 })
    }) as unknown as typeof globalThis.fetch
    const options = { allow, mode: "semanticscholar" as const, fetch, s2GapMs: 150 }
    await Promise.all([Search.find("a", 1, options), Search.find("b", 1, options), Search.find("c", 1, options)])
    expect(times).toHaveLength(3)
    const sorted = times.toSorted((x, y) => x - y)
    expect(sorted[1]! - sorted[0]!).toBeGreaterThanOrEqual(140)
    expect(sorted[2]! - sorted[1]!).toBeGreaterThanOrEqual(140)
  })
})

// Shaped after Europe PMC's REST documentation (resultList.result[], lite fields); not a captured live answer.
const EUROPE_PMC = JSON.stringify({
  version: "6.9",
  hitCount: 3,
  resultList: {
    result: [
      {
        id: "38000001",
        source: "MED",
        pmid: "38000001",
        doi: "10.1136/BMJ-2023-075000",
        title: "Metformin and <i>ageing</i>: a randomised trial.",
        pubYear: "2023",
      },
      { id: "PPR1", source: "PPR", title: "A preprint with no DOI.", pubYear: "2024" },
      { id: "x", source: "MED", title: "" },
    ],
  },
})

// Shaped after ClinicalTrials.gov API v2 (studies[].protocolSection); not a captured live answer.
const TRIALS = JSON.stringify({
  studies: [
    {
      protocolSection: {
        identificationModule: { nctId: "NCT02432287", briefTitle: "Targeting  Aging With Metformin" },
        statusModule: { overallStatus: "RECRUITING", startDateStruct: { date: "2016-01" } },
      },
    },
    { protocolSection: { identificationModule: { nctId: "not-an-id", briefTitle: "Malformed" } } },
    { protocolSection: { identificationModule: { nctId: "NCT00000001", officialTitle: "Official title only" } } },
  ],
  nextPageToken: "abc",
})

describe("Search providers beyond the auto chain", () => {
  test("Europe PMC: titles cleaned, DOIs lower case, PubMed ids kept, empty titles dropped", async () => {
    const net = network({ "www.ebi.ac.uk": { status: 200, body: EUROPE_PMC } })
    const result = await Search.find("metformin ageing", 3, { allow, mode: "europepmc", fetch: net.fetch })
    expect(result.source).toBe("europepmc")
    expect(result.works).toEqual([
      {
        title: "Metformin and ageing: a randomised trial",
        doi: "10.1136/bmj-2023-075000",
        year: 2023,
        pmid: "38000001",
      },
      { title: "A preprint with no DOI", year: 2024 },
    ])
    const url = net.seen[0]!.url
    expect(url.pathname).toBe("/europepmc/webservices/rest/search")
    expect(url.searchParams.get("format")).toBe("json")
    expect(url.searchParams.get("pageSize")).toBe("3")
  })

  test("ClinicalTrials.gov: works carry their NCT id and start year; malformed ids are dropped", async () => {
    const net = network({ "clinicaltrials.gov": { status: 200, body: TRIALS } })
    const result = await Search.find("metformin aging", 3, { allow, mode: "clinicaltrials", fetch: net.fetch })
    expect(result.works).toEqual([
      { title: "Targeting Aging With Metformin", trial: "NCT02432287", year: 2016 },
      { title: "Official title only", trial: "NCT00000001" },
    ])
    expect(net.seen[0]!.url.searchParams.get("query.term")).toBe("metformin aging")
    expect(net.seen[0]!.url.searchParams.get("fields")).toBe(Search.TRIAL_FIELDS.join(","))
  })

  test("auto never falls into a biomedical or trial provider", async () => {
    const net = network({
      "api.openalex.org": SPENT,
      "api.crossref.org": { status: 500 },
      "api.semanticscholar.org": { status: 500 },
      "www.ebi.ac.uk": { status: 200, body: EUROPE_PMC },
      "clinicaltrials.gov": { status: 200, body: TRIALS },
    })
    await expect(
      Search.find("x", 3, { allow, mode: "auto", fetch: net.fetch, s2GapMs: 0, crossrefGapMs: 0 }),
    ).rejects.toThrow(Search.SearchError)
    expect(net.hosts().some((host) => host === "www.ebi.ac.uk" || host === "clinicaltrials.gov")).toBe(false)
  })

  test("findAll asks every named provider, and one that fails does not stop the others", async () => {
    const net = network({
      "api.openalex.org": { status: 200, body: OPENALEX },
      "www.ebi.ac.uk": { status: 200, body: EUROPE_PMC },
      "clinicaltrials.gov": { status: 400, body: "bad request" },
    })
    const several = await Search.findAll("metformin", 3, ["openalex", "europepmc", "clinicaltrials", "openalex"], {
      allow,
      fetch: net.fetch,
    })
    expect(several.results.map((result) => result.source)).toEqual(["openalex", "europepmc"])
    expect(several.missed.map((miss) => miss.source)).toEqual(["clinicaltrials"])
    // Each result keeps its own provider's raw answer.
    expect(new TextDecoder().decode(several.results[1]!.response.bytes)).toBe(EUROPE_PMC)
    // A provider named twice is asked once.
    expect(net.hosts().filter((host) => host === "api.openalex.org")).toHaveLength(1)
  })

  test("findAll fails only when no provider answers", async () => {
    const net = network({ "www.ebi.ac.uk": { status: 500 }, "clinicaltrials.gov": { status: 500 } })
    const failed = await Search.findAll("x", 3, ["europepmc", "clinicaltrials"], { allow, fetch: net.fetch }).catch(
      (error: unknown) => error,
    )
    expect(failed).toBeInstanceOf(Search.SearchError)
    expect((failed as Search.SearchError).missed.map((miss) => miss.source)).toEqual(["europepmc", "clinicaltrials"])
  })

  test("the recorded request never carries the Crossref polite-pool address", async () => {
    process.env.CROSSREF_MAILTO = "someone@example.org"
    const net = network({ "api.crossref.org": { status: 200, body: CROSSREF } })
    const result = await Search.find("x", 3, { allow, mode: "crossref", fetch: net.fetch, crossrefGapMs: 0 })
    expect(net.seen[0]!.url.searchParams.get("mailto")).toBe("someone@example.org")
    expect(result.response.url).not.toContain("mailto")
    expect(result.response.url).not.toContain("example.org")
  })

  test("trial ids have one spelling", () => {
    expect(Search.trialId(" nct02432287 ")).toBe("NCT02432287")
    expect(Search.trialId("NCT123")).toBeUndefined()
    expect(Search.trialsIn("see nct02432287 and NCT00000001.")).toEqual(["NCT02432287", "NCT00000001"])
  })
})
