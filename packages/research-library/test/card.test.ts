import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Card } from "../src/card.js"
import { Polite } from "../src/polite.js"
import { Rating } from "../src/rating.js"
import { PAPER as PDF_PAPER } from "./fixture/pdf.js"

setDefaultTimeout(30_000)

/**
 * Local fixtures only, shaped as the live answers were on 2026-12-07 (checked live against Crossref and
 * OpenAlex): OpenAlex lowercases a work's DOI URL, gives `citation_normalized_percentile` and `fwci` as null for a
 * preprint, and names the venue by id in `primary_location.source`, whose own record is at `/sources/<id>`.
 */
const DOI = "10.1093/sf/soaa001"
const VENUE = "https://openalex.org/S49861241"

const crossrefOf = (doi: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    message: {
      title: ["Union decline and wage inequality"],
      author: [{ family: "Western", given: "Bruce" }],
      issued: { "date-parts": [[2011, 6]] },
      "container-title": ["Social Forces"],
      DOI: doi.toUpperCase(),
      type: "journal-article",
      ...extra,
    },
  })

const workOf = (doi: string, extra: Record<string, unknown> = {}) => ({
  id: "https://openalex.org/W1",
  doi: `https://doi.org/${doi.toLowerCase()}`,
  type: "article",
  publication_year: 2011,
  is_retracted: false,
  primary_location: {
    version: "publishedVersion",
    source: {
      id: VENUE,
      display_name: "Social Forces",
      type: "journal",
      issn_l: "0037-7732",
      is_in_doaj: false,
      is_core: true,
      host_organization_name: "Oxford University Press",
    },
  },
  authorships: [
    {
      author_position: "first",
      author: { id: "https://openalex.org/A1", display_name: "Bruce Western", orcid: null },
      institutions: [{ display_name: "Harvard University", type: "education", country_code: "US" }],
      raw_affiliation_strings: ["Harvard University"],
    },
  ],
  cited_by_count: 1500,
  fwci: 4.2,
  citation_normalized_percentile: { value: 0.97, is_in_top_1_percent: false, is_in_top_10_percent: true },
  primary_topic: {
    id: "https://openalex.org/T1",
    display_name: "Labor unions",
    subfield: { display_name: "Sociology and Political Science" },
    field: { id: "https://openalex.org/fields/33", display_name: "Social Sciences" },
    domain: { display_name: "Social Sciences" },
  },
  ...extra,
})

const venueRecord = (extra: Record<string, unknown> = {}) => ({
  id: VENUE,
  display_name: "Social Forces",
  type: "journal",
  issn_l: "0037-7732",
  is_in_doaj: false,
  is_core: true,
  host_organization_name: "Oxford University Press",
  ...extra,
})

const answers = new Map<string, () => Response>()
const asked: string[] = []
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url)
    const key = decodeURIComponent(url.pathname)
    asked.push(key)
    const answer = answers.get(key)
    return answer === undefined ? new Response("not found", { status: 404 }) : answer()
  },
})
const origin = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const json = (body: unknown) => () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { headers: { "content-type": "application/json" } })

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  answers.clear()
  asked.splice(0)
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function library() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-card-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return { directory, store }
}

const agent = (now = "2026-12-07T12:00:00.000Z", overrides: Partial<Add.Options> = {}): Add.Options => ({
  program: "research@2.3.0",
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
  crossref: `${origin}/works/`,
  openalex: `${origin}/works/`,
  datacite: `${origin}/datacite/`,
  polite: Polite.none,
  render: false,
  ocr: false,
  now: () => new Date(now),
  allow: (url) => url.origin === origin,
  ...overrides,
})

const paper = (directory: string) => {
  const at = path.join(directory, "paper.pdf")
  fs.writeFileSync(at, PDF_PAPER)
  return at
}

const serve = (doi: string, crossref: string, work: unknown, venue: unknown = venueRecord()) => {
  answers.set(`/works/${doi}`, json(crossref))
  answers.set(`/works/doi:${doi}`, json(work))
  answers.set(`/sources/S49861241`, json(venue))
}

describe("the card on library.add", () => {
  test("a journal article: every field names its answer and when it was retrieved; grade A", async () => {
    serve(DOI, crossrefOf(DOI), workOf(DOI))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(asked).toContain("/sources/S49861241")
    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(card.lookups.crossref.status).toBe("answered")
    expect(card.lookups.venue.status).toBe("answered")
    expect(card.venue.name).toMatchObject({ value: "Social Forces", retrieved: "2026-12-07T12:00:00.000Z" })
    expect(card.venue.core.value).toBe(true)
    expect(card.work.peerReview.value).toBe("presumed")
    expect(card.work.year.value).toBe(2011)
    expect(card.reception.age.value).toBe(15)
    expect(card.reception.perYear.value).toBe(93.8)
    expect(card.reception.percentile.value).toEqual({ value: 0.97, top1: false, top10: true })
    expect(card.work.venueFlag.value).toBe("unknown")
    // The venue record and the work's summary of it are different answers: the venue field names the venue record.
    const venueOrigin = (card.venue.name as Card.Known<string>).origin
    expect(lib.store.graph().get(venueOrigin, "artifact").body.transformation).toBe(Card.VENUE)

    const rated = Rating.rate(card)
    expect(rated.grade).toBe("A")
    expect(rated.use).toBe("evidence")
    expect(rated.modifiers.reception.level).toBe("high")
    expect(rated.authors[0]?.pillars.affiliation.result).toBe("met")
    expect(rated.authors[0]?.standing).toBe("stands")
    expect(rated.gates.venue.result).toBe("unknown")
    expect(rated.basis.length).toBeGreaterThanOrEqual(3)
    expect(Rating.line(rated)).toContain("grade A")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a retracted work fails the first gate and is an object of study only", async () => {
    serve(
      DOI,
      crossrefOf(DOI, {
        "updated-by": [
          {
            DOI: "10.1093/sf/retraction1",
            type: "retraction",
            source: "retraction-watch",
            "record-id": "20946",
            updated: { "date-parts": [[2021, 3, 2]] },
          },
        ],
      }),
      workOf(DOI, { is_retracted: true }),
    )
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    const rated = Rating.read(lib.store, lib.store.graph(), added.source.objectId)
    // The grade still reads the work; the gate decides how it may be used.
    expect(rated.grade).toBe("A")
    expect(rated.gates.retraction.result).toBe("fail")
    expect(rated.scholarly).toBe(false)
    expect(rated.use).toBe("object-of-study")
    expect(rated.reasons.join("\n")).toContain("not scholarly: retracted")
  })

  test("a preprint later published: upgraded, both kept", async () => {
    const preprint = "10.31235/osf.io/abcde"
    answers.set(`/works/${preprint}`, json(crossrefOf(preprint, { type: "posted-content", subtype: "preprint" })))
    // OpenAlex merged the preprint into the journal version and answers with it.
    answers.set(`/works/doi:${preprint}`, json(workOf(DOI)))
    const lib = library()
    const added = await Add.add(lib.store, { doi: preprint, file: paper(lib.directory) }, agent())
    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(card.work.preprint.value).toBe(true)
    expect(card.work.peerReview.value).toBe("no")
    expect(card.publishedAs?.value).toMatchObject({ doi: DOI, venue: "Social Forces", venueType: "journal", core: true })
    // OpenAlex's answer is the published work's, so its reception is not the preprint's.
    expect(card.reception.citedBy.value).toBe("unknown")
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("A")
    expect(rated.reasons[0]).toContain("upgraded, and both are kept")
    expect(rated.modifiers.currency[0]).toContain(`superseded by the published version ${DOI}`)
  })

  test("a preprint whose published version OpenAlex lists as retracted is not upgraded", async () => {
    const preprint = "10.31235/osf.io/klmno"
    answers.set(`/works/${preprint}`, json(crossrefOf(preprint, { type: "posted-content" })))
    answers.set(`/works/doi:${preprint}`, json(workOf(DOI, { is_retracted: true })))
    const lib = library()
    const added = await Add.add(lib.store, { doi: preprint, file: paper(lib.directory) }, agent())
    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(card.lookups.openalex.status).toBe("answered")
    expect(card.reception.citedBy).toEqual({
      value: "unknown",
      reason: "OpenAlex holds this DOI as a version of another work and answered only for that work",
    })
    const rated = Rating.rate(card)
    expect(rated.grade).not.toBe("A")
    expect(rated.gates.retraction.result).toBe("unknown")
    expect(rated.gates.retraction.reason).toContain("as retracted")
  })

  test("a report by a university author is grade B; authors not read leave a preprint unknown, not C", async () => {
    const report = "10.3386/w12345"
    answers.set(`/works/${report}`, json(crossrefOf(report, { type: "report" })))
    answers.set(
      `/works/doi:${report}`,
      json(workOf(report, { type: "report", primary_location: { version: "publishedVersion", source: null } })),
    )
    const lib = library()
    const added = await Add.add(lib.store, { doi: report, file: paper(lib.directory) }, agent())
    const rated = Rating.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(rated.grade).toBe("B")
    expect(rated.reasons[0]).toContain("Harvard University (education)")

    const preprint = "10.31235/osf.io/pqrst"
    // OpenAlex does not know it: nobody's institutions were read.
    answers.set(`/works/${preprint}`, json(crossrefOf(preprint, { type: "posted-content" })))
    const second = await Add.add(lib.store, { doi: preprint }, agent())
    const unread = Rating.read(lib.store, lib.store.graph(), second.source.objectId)
    expect(unread.grade).toBe("unknown")
    expect(unread.weak).toBe(false)
    expect(unread.reasons[0]).toContain("OpenAlex does not know this DOI")
  })

  test("a preprint with no listed institution is grade C; with one, grade B", async () => {
    const preprint = "10.31235/osf.io/fghij"
    const lone = workOf(preprint, {
      type: "preprint",
      citation_normalized_percentile: null,
      fwci: null,
      primary_location: { version: "submittedVersion", source: null },
      authorships: [{ author: { display_name: "A. Writer" }, institutions: [] }],
    })
    answers.set(`/works/${preprint}`, json(crossrefOf(preprint, { type: "posted-content" })))
    answers.set(`/works/doi:${preprint}`, json(lone))
    const lib = library()
    const added = await Add.add(lib.store, { doi: preprint, file: paper(lib.directory) }, agent())
    const rated = Rating.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(rated.grade).toBe("C")
    expect(rated.weak).toBe(true)
    expect(rated.authors[0]?.pillars.affiliation.result).toBe("unknown")
    // Missing is never failing: nobody is declined on what was not found.
    expect(rated.authorStanding).toBe("unknown")
    expect(rated.use).toBe("evidence")
    expect(rated.modifiers.reception.level).toBe("unknown")

    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    const placed = {
      ...card,
      authors: {
        ...(card.authors as Card.Known<readonly Card.Author[]>),
        value: [{ name: "A. Writer", institutions: [{ name: "A University", type: "education" }], affiliations: [] }],
      },
    }
    expect(Rating.rate(placed).grade).toBe("B")
  })

  test("a work OpenAlex does not know: unknown, never guessed; the miss is recorded once", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI)))
    const lib = library()
    const file = paper(lib.directory)
    const added = await Add.add(lib.store, { file, doi: DOI }, agent())
    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(card.lookups.openalex.status).toBe("not-found")
    expect(card.venue.name).toEqual({ value: "unknown", reason: "OpenAlex does not know this DOI" })
    expect(card.reception.citedBy.value).toBe("unknown")
    expect(card.work.crossrefType.value).toBe("journal-article")
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("unknown")
    expect(rated.use).toBe("evidence")
    expect(rated.weak).toBe(false)

    const misses = () =>
      lib.store
        .graph()
        .ofKind("artifact")
        .filter((entry) => (entry.revision.body as { transformation: string }).transformation === Card.MISS)
    expect(misses()).toHaveLength(1)
    await Card.refresh(lib.store, [added.source.objectId], agent())
    expect(misses()).toHaveLength(1)
  })

  test("a source with no DOI: every field unknown, the grade unknown, nothing failed", async () => {
    const lib = library()
    const at = path.join(lib.directory, "note.md")
    fs.writeFileSync(at, "# A note\n\nNothing cited.")
    const added = await Add.add(lib.store, { file: at }, agent())
    const card = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(card.lookups).toEqual({
      crossref: { status: "not-asked" },
      openalex: { status: "not-asked" },
      venue: { status: "not-asked" },
    })
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("unknown")
    expect(Object.values(rated.gates).some((gate) => gate.result === "fail")).toBe(false)
    expect(rated.scholarly).toBe("unknown")
    expect(rated.use).toBe("evidence")
    expect(rated.reasons).toEqual(["nothing was looked up: the source has no confirmed DOI"])
  })
})

describe("the rubric", () => {
  const cardOf = async (work: unknown, crossref = crossrefOf(DOI), venue: unknown = venueRecord()) => {
    serve(DOI, crossref, work, venue)
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    return Card.read(lib.store, lib.store.graph(), added.source.objectId)
  }

  test("a predatory-venue flag fails the first gate, from a configured list", async () => {
    const card = await cardOf(workOf(DOI))
    const rated = Rating.rate(card, Rating.V1, { name: "a test list", issns: ["00377732"] })
    expect(rated.gates.venue).toEqual({ result: "fail", reason: "the venue (ISSN 0037-7732) is on a test list" })
    expect(rated.use).toBe("object-of-study")
    expect(Rating.rate(card, Rating.V1, { name: "a test list", issns: ["1234-5678"] }).gates.venue.result).toBe("pass")
  })

  test("an expression of concern takes an A to a B, with its reason", async () => {
    const card = await cardOf(
      workOf(DOI),
      crossrefOf(DOI, {
        "updated-by": [
          { DOI: "10.1093/sf/eoc1", type: "expression_of_concern", source: "publisher", updated: { "date-parts": [[2020]] } },
        ],
      }),
    )
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("B")
    expect(rated.reasons[0]).toContain("expression of concern")
  })

  test("precedence: a grade-A work stands whatever its authors; B to D are declined when their authors are", () => {
    // v1 never fails a pillar on its own (author records are not looked up), so the rule is checked directly.
    expect(Rating.useOf("A", false, "declined")).toBe("evidence")
    expect(Rating.useOf("B", false, "declined")).toBe("object-of-study")
    expect(Rating.useOf("C", false, "stands")).toBe("evidence")
    expect(Rating.useOf("D", false, "unknown")).toBe("context")
    expect(Rating.useOf("unknown", false, "declined")).toBe("evidence")
    expect(Rating.useOf("A", true, "stands")).toBe("object-of-study")
  })

  test("the journal's review not on record leaves the grade unknown, not low", async () => {
    const card = await cardOf(
      workOf(DOI, {
        primary_location: { version: "publishedVersion", source: { ...venueRecord(), is_core: false } },
      }),
      crossrefOf(DOI),
      venueRecord({ is_core: false }),
    )
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("unknown")
    expect(rated.reasons[0]).toContain("review is not on record")
  })

  test("the same record position gives the same card and rating, whatever the date", async () => {
    serve(DOI, crossrefOf(DOI), workOf(DOI))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    const at = lib.store.graph().lastSeq
    const first = Rating.read(lib.store, lib.store.graph(), added.source.objectId, at)
    // Retrieved again three years later: the citation count and age change, the earlier position does not.
    serve(DOI, crossrefOf(DOI), workOf(DOI, { cited_by_count: 1600 }))
    await Card.refresh(lib.store, [added.source.objectId], agent("2029-12-07T12:00:00.000Z"))
    expect(Rating.read(lib.store, lib.store.graph(), added.source.objectId, at)).toEqual(first)
    const later = Card.read(lib.store, lib.store.graph(), added.source.objectId)
    expect(later.reception.citedBy.value).toBe(1600)
    expect(later.reception.age.value).toBe(18)
  })

  test("the rubric pins as a skill, and its digest names the version", () => {
    const pinned = Rating.source()
    expect(pinned.name).toBe("authority-rubric")
    expect(Object.keys(pinned.files).toSorted()).toEqual(["SKILL.md", "rubric.json"])
    // New ratings use the current rubric; every shipped rubric is found again by its digest, for replay.
    expect(Rating.digest()).toBe(Rating.digest(Rating.CURRENT))
    expect(Rating.CURRENT.version).toBe(2)
    expect(Rating.digest(Rating.V1)).not.toBe(Rating.digest(Rating.V2))
    expect(Rating.byDigest(Rating.digest(Rating.V1))).toBe(Rating.V1)
    expect(Rating.byDigest(Rating.digest(Rating.V2))).toBe(Rating.V2)
    expect(Rating.byDigest(Rating.digest({ ...Rating.V2, version: 3 }))).toBeUndefined()
  })
})
