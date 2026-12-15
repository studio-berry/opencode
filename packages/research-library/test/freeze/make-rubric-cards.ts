// Builds the frozen inputs for an authority rubric version (v1, or v2 with its added cases): one card per case, each made the way library.add makes it, from
// Crossref and OpenAlex answers served locally (shaped as the live answers were on 2026-12-07, as in card.test.ts).
// The cards are written once and committed. The freeze test rates them and compares with the committed ratings, and
// also builds them again through library.add, so a change in how a card is read from stored answers that would change
// a rating (and so a replayed rating receipt) fails too.
//
//   bun test/freeze/make-rubric-cards.ts [--version 2]           print what would be written, change nothing
//   bun test/freeze/make-rubric-cards.ts [--version 2] --write   write authority-rubric-v<n>.cards.jsonl and .ratings.json
//
// Rewriting the file is a rubric version change: see FREEZE.md. The ratings come from the rubric code at the time of
// writing, so run --write only on a tree whose rubric is the version the file is named for.
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../../src/add.js"
import { Card } from "../../src/card.js"
import { Polite } from "../../src/polite.js"
import { Rating } from "../../src/rating.js"
import { Receipt } from "../../src/receipt.js"
import { Venues } from "../../src/venues.js"
import { PAPER } from "../fixture/pdf.js"
import { casesOf, project, type Case, type Ratings } from "./rubric.js"

const DOI = "10.1093/sf/soaa001"
const VENUE = "https://openalex.org/S49861241"

const crossrefOf = (doi: string, extra: Record<string, unknown> = {}) => ({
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

const workOf = (doi: string, extra: Record<string, unknown> = {}) => ({
  id: "https://openalex.org/W1",
  doi: `https://doi.org/${doi.toLowerCase()}`,
  type: "article",
  publication_year: 2011,
  is_retracted: false,
  primary_location: { version: "publishedVersion", source: venueRecord() },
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

const unaffiliated = [{ author: { display_name: "A. Writer" }, institutions: [] }]
const atInstitute = (type: string, name: string) => [
  { author: { display_name: "A. Writer" }, institutions: [{ display_name: name, type, country_code: "US" }] },
]

/** One case: the answers served for its DOI (undefined: not found) and, optionally, a venue list to rate under. */
interface Spec {
  readonly name: string
  readonly doi?: string
  readonly crossref?: unknown
  readonly openalex?: unknown
  readonly venue?: unknown
  readonly venues?: Rating.VenueList
  /** v2: a venue list recorded in the project before the work is added, as `opencode research venues` records it. */
  readonly recorded?: Venues.List
  /** More answers, by path and query, such as an author's record and their works counted by field. */
  readonly more?: Readonly<Record<string, unknown>>
}

const preprint = (id: string) => `10.31235/osf.io/${id}`
const SPECS: Spec[] = [
  { name: "journal article, core journal, review presumed", crossref: crossrefOf(DOI), openalex: workOf(DOI) },
  {
    name: "journal article, DOAJ journal, review stated",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, {
      primary_location: { version: "publishedVersion", source: venueRecord({ is_in_doaj: true, is_core: false }) },
    }),
    venue: venueRecord({ is_in_doaj: true, is_core: false }),
  },
  {
    name: "retraction notice on record",
    crossref: crossrefOf(DOI, {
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
    openalex: workOf(DOI, { is_retracted: true }),
  },
  {
    name: "expression of concern",
    crossref: crossrefOf(DOI, {
      "updated-by": [
        {
          DOI: "10.1093/sf/eoc1",
          type: "expression_of_concern",
          source: "publisher",
          updated: { "date-parts": [[2020]] },
        },
      ],
    }),
    openalex: workOf(DOI),
  },
  {
    name: "correction on record, and a published reply",
    crossref: crossrefOf(DOI, {
      "updated-by": [
        { DOI: "10.1093/sf/corr1", type: "correction", source: "publisher", updated: { "date-parts": [[2012, 1, 5]] } },
      ],
      relation: { "has-reply": [{ "id-type": "doi", id: "10.1093/sf/reply1", "asserted-by": "subject" }] },
    }),
    openalex: workOf(DOI),
  },
  {
    name: "on a configured predatory-venue list",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI),
    venues: { name: "a test list", issns: ["00377732"] },
  },
  {
    name: "not on a configured venue list",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI),
    venues: { name: "a test list", issns: ["1234-5678"] },
  },
  {
    name: "low reception",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, {
      citation_normalized_percentile: { value: 0.1, is_in_top_1_percent: false, is_in_top_10_percent: false },
    }),
  },
  {
    name: "reception exactly at the high threshold",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, {
      citation_normalized_percentile: { value: 0.9, is_in_top_1_percent: false, is_in_top_10_percent: true },
    }),
  },
  {
    name: "reception exactly at the low threshold",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, {
      citation_normalized_percentile: { value: 0.25, is_in_top_1_percent: false, is_in_top_10_percent: false },
    }),
  },
  {
    name: "two years old: just old enough to judge reception",
    crossref: crossrefOf(DOI, { issued: { "date-parts": [[2024, 2]] } }),
    openalex: workOf(DOI, { publication_year: 2024 }),
  },
  {
    name: "too new to judge reception",
    crossref: crossrefOf(DOI, { issued: { "date-parts": [[2026, 2]] } }),
    openalex: workOf(DOI, { publication_year: 2026 }),
  },
  {
    name: "preprint later published in a core journal",
    doi: preprint("abcde"),
    crossref: crossrefOf(preprint("abcde"), { type: "posted-content", subtype: "preprint" }),
    openalex: workOf(DOI),
  },
  {
    name: "preprint whose published version is listed as retracted",
    doi: preprint("klmno"),
    crossref: crossrefOf(preprint("klmno"), { type: "posted-content" }),
    openalex: workOf(DOI, { is_retracted: true }),
  },
  {
    name: "preprint, author with an institution",
    doi: preprint("inst1"),
    crossref: crossrefOf(preprint("inst1"), { type: "posted-content" }),
    openalex: workOf(preprint("inst1"), {
      type: "preprint",
      citation_normalized_percentile: null,
      fwci: null,
      primary_location: { version: "submittedVersion", source: null },
    }),
  },
  {
    name: "preprint in a repository series, no institution",
    doi: preprint("repo1"),
    crossref: crossrefOf(preprint("repo1"), { type: "posted-content" }),
    openalex: workOf(preprint("repo1"), {
      type: "preprint",
      citation_normalized_percentile: null,
      fwci: null,
      primary_location: {
        version: "submittedVersion",
        source: {
          id: "https://openalex.org/S2",
          display_name: "SocArXiv",
          type: "repository",
          is_in_doaj: false,
          is_core: false,
        },
      },
      authorships: unaffiliated,
    }),
    venue: undefined,
  },
  {
    name: "preprint, no institution, outside a repository",
    doi: preprint("fghij"),
    crossref: crossrefOf(preprint("fghij"), { type: "posted-content" }),
    openalex: workOf(preprint("fghij"), {
      type: "preprint",
      citation_normalized_percentile: null,
      fwci: null,
      primary_location: { version: "submittedVersion", source: null },
      authorships: unaffiliated,
    }),
  },
  {
    name: "preprint OpenAlex does not know: authors not read",
    doi: preprint("pqrst"),
    crossref: crossrefOf(preprint("pqrst"), { type: "posted-content" }),
  },
  {
    name: "report, author at a university",
    doi: "10.3386/w12345",
    crossref: crossrefOf("10.3386/w12345", { type: "report" }),
    openalex: workOf("10.3386/w12345", {
      type: "report",
      primary_location: { version: "publishedVersion", source: null },
    }),
  },
  {
    name: "report, author at a company",
    doi: "10.3386/w67890",
    crossref: crossrefOf("10.3386/w67890", { type: "report" }),
    openalex: workOf("10.3386/w67890", {
      type: "report",
      primary_location: { version: "publishedVersion", source: null },
      authorships: atInstitute("company", "A Consulting Firm"),
    }),
  },
  {
    name: "dissertation",
    doi: "10.7916/d8-diss1",
    crossref: crossrefOf("10.7916/d8-diss1", { type: "dissertation" }),
    openalex: workOf("10.7916/d8-diss1", {
      type: "dissertation",
      primary_location: { version: "publishedVersion", source: null },
    }),
  },
  {
    name: "dissertation by Crossref's type only",
    doi: "10.7916/d8-diss2",
    crossref: crossrefOf("10.7916/d8-diss2", { type: "dissertation" }),
    openalex: workOf("10.7916/d8-diss2", {
      type: "article",
      primary_location: { version: "publishedVersion", source: null },
    }),
  },
  {
    name: "no author listed, issued by a publisher",
    doi: "10.1017/issued1",
    crossref: crossrefOf("10.1017/issued1", { type: "report", author: [] }),
    openalex: workOf("10.1017/issued1", {
      type: "report",
      authorships: [],
      primary_location: {
        version: "publishedVersion",
        source: {
          id: "https://openalex.org/S4",
          display_name: "A Statistics Office Series",
          type: "book series",
          host_organization_name: "A Statistics Office",
        },
      },
    }),
    venue: undefined,
  },
  {
    name: "editorial: not a research work",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, { type: "editorial" }),
  },
  {
    name: "book chapter",
    doi: "10.1017/cbo-chap1",
    crossref: crossrefOf("10.1017/cbo-chap1", { type: "book-chapter" }),
    openalex: workOf("10.1017/cbo-chap1", {
      type: "book-chapter",
      primary_location: { version: "publishedVersion", source: null },
    }),
  },
  {
    name: "conference paper",
    doi: "10.1145/conf1",
    crossref: crossrefOf("10.1145/conf1", { type: "proceedings-article" }),
    openalex: workOf("10.1145/conf1", {
      primary_location: {
        version: "publishedVersion",
        source: {
          id: "https://openalex.org/S3",
          display_name: "A Conference",
          type: "conference",
          is_in_doaj: false,
          is_core: false,
        },
      },
    }),
    venue: undefined,
  },
  {
    name: "journal neither in DOAJ nor core",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, {
      primary_location: { version: "publishedVersion", source: venueRecord({ is_core: false }) },
    }),
    venue: venueRecord({ is_core: false }),
  },
  { name: "journal article OpenAlex does not know", crossref: crossrefOf(DOI) },
  { name: "neither service knows the DOI" },
]

// ---------------------------------------------------------------------------------------------------------------
// v2's added cases: author pillars read from OpenAlex author records, and the venue gate from a recorded list.

const AUTHOR = "A1"
const coreUrl = Card.authorWorksUrl("/works", AUTHOR, "core")
const citedUrl = Card.authorWorksUrl("/works", AUTHOR, "cited")
const groups = (counts: Record<string, number>) => ({
  meta: { count: Object.values(counts).reduce((a, b) => a + b, 0) },
  group_by: Object.entries(counts).map(([id, count]) => ({
    key: `https://openalex.org/fields/${id}`,
    key_display_name: id === "33" ? "Social Sciences" : id === "17" ? "Computer Science" : `Field ${id}`,
    count,
  })),
})
const authorRecord = (extra: Record<string, unknown> = {}) => ({
  id: `https://openalex.org/${AUTHOR}`,
  display_name: "A. Writer",
  orcid: "https://orcid.org/0000-0002-1825-0097",
  works_count: 40,
  cited_by_count: 900,
  summary_stats: { h_index: 12 },
  affiliations: [
    { institution: { display_name: "University of Somewhere", type: "education" }, years: [2010, 2011, 2012] },
  ],
  ...extra,
})
const authorAnswers = (
  record: unknown,
  core: Record<string, number>,
  cited: Record<string, number>,
  retracted: { core?: Record<string, number>; cited?: Record<string, number> } = {},
) => ({
  [`/authors/${AUTHOR}`]: record,
  [coreUrl]: groups(core),
  [citedUrl]: groups(cited),
  [Card.authorWorksUrl("/works", AUTHOR, "core", true)]: groups(retracted.core ?? {}),
  [Card.authorWorksUrl("/works", AUTHOR, "cited", true)]: groups(retracted.cited ?? {}),
})
const unaffiliatedWithId = [
  { author: { id: `https://openalex.org/${AUTHOR}`, display_name: "A. Writer" }, institutions: [] },
]
const loosePreprint = (id: string) => ({
  doi: preprint(id),
  crossref: crossrefOf(preprint(id), { type: "posted-content" }),
  openalex: workOf(preprint(id), {
    type: "preprint",
    citation_normalized_percentile: null,
    fwci: null,
    primary_location: { version: "submittedVersion", source: null },
    authorships: unaffiliatedWithId,
  }),
})
const outOfField = authorRecord({
  affiliations: [{ institution: { display_name: "Old College", type: "education" }, years: [1990, 1995, 2000] }],
})

const V2_SPECS: Spec[] = [
  {
    name: "v2: preprint by an author the record shows affiliated, published and cited in the field: stands",
    ...loosePreprint("au001"),
    more: authorAnswers(authorRecord(), { "33": 6 }, { "33": 4 }),
  },
  {
    name: "v2: preprint by an ORCID-linked author with no affiliation that year and no core work in the field: declined",
    ...loosePreprint("au002"),
    more: authorAnswers(outOfField, { "17": 9 }, { "17": 7 }),
  },
  {
    name: "v2: the same author record without an ORCID: unknown, never declined",
    ...loosePreprint("au003"),
    more: authorAnswers({ ...outOfField, orcid: null }, { "17": 9 }, { "17": 7 }),
  },
  {
    name: "v2: a grade-A work counts although its ORCID-linked author has no affiliation on record that year",
    crossref: crossrefOf(DOI),
    openalex: workOf(DOI, { authorships: unaffiliatedWithId }),
    more: authorAnswers(outOfField, { "17": 9 }, { "17": 7 }),
  },
  {
    name: "v2: cited works in the field under the threshold leave community respect unknown",
    ...loosePreprint("au004"),
    more: authorAnswers(authorRecord(), { "33": 1 }, { "33": 2 }),
  },
  {
    name: "v2: retracted works do not count toward an author's pillars",
    ...loosePreprint("au005"),
    more: authorAnswers(authorRecord(), { "33": 2 }, { "33": 5 }, { core: { "33": 2 }, cited: { "33": 4 } }),
  },
  {
    name: "v2: landing page on a recorded hijacked-journal domain",
    crossref: crossrefOf(DOI, { resource: { primary: { URL: "https://www.clone-journal.example/article/1" } } }),
    openalex: workOf(DOI),
    recorded: {
      name: "a test list",
      source: "test fixture",
      entries: [{ domain: "clone-journal.example", reason: "a clone of Social Forces" }],
    },
  },
]

/** v2 reads a recorded list, not one passed in: the v1 cases that pass a list record it instead. */
function forVersion(spec: Spec, version: number): Spec {
  if (version < 2 || spec.venues === undefined) return spec
  const { venues, ...rest } = spec
  return {
    ...rest,
    recorded: { name: venues.name, source: "test fixture", entries: venues.issns.map((issn) => ({ issn })) },
  }
}

const NO_DOI = "source with no DOI"

/** Every case built afresh: its answers stored by library.add, its card read back, and the card rated under `version`. */
export async function build(version = 1): Promise<Case[]> {
  const rubric = Rating.RUBRICS.find((item) => item.version === version)
  if (rubric === undefined) throw new Error(`this build ships no rubric v${version}`)
  const answers = new Map<string, unknown>()
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url)
      const answer =
        answers.get(decodeURIComponent(url.pathname + url.search)) ?? answers.get(decodeURIComponent(url.pathname))
      return answer === undefined
        ? new Response("not found", { status: 404 })
        : new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } })
    },
  })
  const origin = `http://127.0.0.1:${server.port}`
  const options: Add.Options = {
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
    now: () => new Date("2026-12-07T12:00:00.000Z"),
    allow: (url) => url.origin === origin,
  }

  const cases: Case[] = []
  const directories: string[] = []
  try {
    const specs = [...SPECS, ...(version >= 2 ? V2_SPECS : []), { name: NO_DOI } as Spec].map((spec) =>
      forVersion(spec, version),
    )
    for (const spec of specs) {
      answers.clear()
      Object.entries(spec.more ?? {}).forEach(([key, value]) => answers.set(key, value))
      const doi = spec.doi ?? DOI
      if (spec.crossref !== undefined) answers.set(`/works/${doi}`, spec.crossref)
      if (spec.openalex !== undefined) answers.set(`/works/doi:${doi}`, spec.openalex)
      answers.set("/sources/S49861241", "venue" in spec ? spec.venue : venueRecord())
      if ("venue" in spec && spec.venue === undefined) answers.delete("/sources/S49861241")
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), "rubric-freeze-"))
      directories.push(directory)
      const store = Store.open(directory, { projectId: "project-1" })
      try {
        const file = path.join(directory, spec.name === NO_DOI ? "note.md" : "paper.pdf")
        fs.writeFileSync(file, spec.name === NO_DOI ? "# A note\n\nNothing cited." : PAPER)
        if (spec.recorded !== undefined) Venues.record(store, options satisfies Receipt.Actor, spec.recorded)
        const added = await Add.add(store, spec.name === NO_DOI ? { file } : { file, doi }, options)
        const card = Card.read(store, store.graph(), added.source.objectId)
        // A JSON round trip, so the committed card is exactly what the test reads back.
        const stored = JSON.parse(JSON.stringify(card)) as Card.Card
        cases.push({
          name: spec.name,
          ...(spec.venues === undefined ? {} : { venues: spec.venues }),
          card: stored,
          rated: project(Rating.rate(stored, rubric, spec.venues)),
          line: Rating.line(Rating.rate(stored, rubric, spec.venues)),
        })
      } finally {
        store.close()
      }
    }
  } finally {
    server.stop(true)
    directories.forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
  }
  const names = new Set(cases.map((item) => item.name))
  if (names.size !== cases.length) throw new Error("two cases share a name")
  return cases
}

async function main() {
  const at = process.argv.indexOf("--version")
  const version = at < 0 ? 1 : Number(process.argv[at + 1])
  const rubric = Rating.RUBRICS.find((item) => item.version === version)!
  const { cards: CARDS, ratings: RATINGS } = casesOf(version)
  const cases = await build(version)
  const grades = cases.map((item) => `${item.rated.grade.padEnd(7)} ${item.rated.use.padEnd(15)} ${item.name}`)
  console.log(grades.join("\n"))
  const ratings: Ratings = {
    rubric: { id: rubric.id, version: rubric.version, digest: Rating.digest(rubric) },
    ratings: Object.fromEntries(cases.map((item) => [item.name, item.rated])),
    lines: Object.fromEntries(cases.map((item) => [item.name, item.line])),
  }
  if (process.argv.includes("--write")) {
    fs.writeFileSync(CARDS, cases.map(({ rated: _, line: __, ...input }) => JSON.stringify(input)).join("\n") + "\n")
    fs.writeFileSync(RATINGS, JSON.stringify(ratings, null, 2) + "\n")
    console.log(`wrote ${cases.length} cases to ${path.basename(CARDS)} and ${path.basename(RATINGS)}`)
  }
}

if (import.meta.main) await main()
