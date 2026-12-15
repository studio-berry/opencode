import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Card } from "../src/card.js"
import { Polite } from "../src/polite.js"
import { Rating } from "../src/rating.js"
import { Standing } from "../src/standing.js"

setDefaultTimeout(60_000)

/**
 * Standing, the authority card and rubric v2 on answers the services really gave, not shaped fixtures. Each file in
 * `fixture/live/` holds, for one DOI, the Crossref works answer, the OpenAlex work, venue and author records, and the
 * OpenAlex group-by counts the card asks for, as retrieved on 2026-12-14 from api.crossref.org and api.openalex.org.
 * Crossref's `updated-by` carries Retraction Watch's data (the Retraction Watch database, open through Crossref since
 * 2023), so a notice names its Retraction Watch record.
 *
 * - LaCour and Green (2014), Science, retracted 2015 (Retraction Watch record 520).
 * - Stapel and Lindenberg (2011), Science, retracted 2011 (Retraction Watch record 491).
 * - Western and Rosenfeld (2011), American Sociological Review: a control with no notice.
 *
 * Set RESEARCH_LIVE=1 to also ask the services themselves (network; skipped otherwise).
 */

interface Live {
  readonly doi: string
  readonly crossref: unknown
  readonly openalex: { readonly primary_location?: { readonly source?: { readonly id?: string } } }
  readonly venue?: unknown
  readonly authors: readonly {
    readonly id: string
    readonly record: unknown
    readonly core: unknown
    readonly cited: unknown
    readonly coreRetracted: unknown
    readonly citedRetracted: unknown
  }[]
}

const fixture = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dir, "fixture/live", `${name}.json`), "utf8")) as Live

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
afterAll(() => server.stop(true))

const made: string[] = []
afterEach(() => {
  answers.clear()
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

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
  now: () => new Date("2026-12-14T12:00:00.000Z"),
  allow: (url) => url.origin === origin,
}

/** A short note giving the work's title, authors, year and journal as its Crossref record has them. */
function noteOf(crossref: unknown) {
  const message = (crossref as { message: Record<string, unknown> }).message
  const title = (message.title as string[])[0]!
  const authors = (message.author as { given?: string; family: string }[]).map((item) =>
    `${item.given ?? ""} ${item.family}`.trim(),
  )
  const year = (message.issued as { "date-parts": number[][] })["date-parts"][0]![0]
  const journal = (message["container-title"] as string[])[0] ?? ""
  return `# ${title}\n\n${authors.join(", ")} (${year}). ${journal}.\n`
}

/** The card library.add makes for the fixture's DOI, from its stored answers. */
async function cardOf(name: string) {
  const live = fixture(name)
  answers.set(`/works/${live.doi}`, live.crossref)
  answers.set(`/works/doi:${live.doi}`, live.openalex)
  const venue = live.openalex.primary_location?.source?.id
  if (venue !== undefined && live.venue !== undefined) answers.set(`/sources/${venue.split("/").at(-1)}`, live.venue)
  const works = `${origin}/works/`
  for (const author of live.authors) {
    answers.set(`/authors/${author.id}`, author.record)
    answers.set(Card.authorWorksUrl(works, author.id, "core").slice(origin.length), author.core)
    answers.set(Card.authorWorksUrl(works, author.id, "cited").slice(origin.length), author.cited)
    answers.set(Card.authorWorksUrl(works, author.id, "core", true).slice(origin.length), author.coreRetracted)
    answers.set(Card.authorWorksUrl(works, author.id, "cited", true).slice(origin.length), author.citedRetracted)
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-live-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  try {
    // A copy that names the work as Crossref does, so library.add confirms the DOI and looks it up.
    const file = path.join(directory, "copy.md")
    fs.writeFileSync(file, noteOf(live.crossref))
    const added = await Add.add(store, { file, doi: live.doi }, options)
    expect(store.verify().ok).toBe(true)
    return Card.read(store, store.graph(), added.source.objectId)
  } finally {
    store.close()
  }
}

describe("real retracted works", () => {
  test.each([
    ["lacour-green-2014", "10.1126/science.aac6638", "520", "2015-06-05"],
    ["stapel-lindenberg-2011", "10.1126/science.334.6060.1202-a", "491", "2011-12-02"],
  ])(
    "%s: retracted on Retraction Watch's record and OpenAlex's, so an object of study only",
    async (name, notice, record, date) => {
      const card = await cardOf(name)
      expect(card.standing.status).toBe("retracted")
      expect(card.standing.notices).toHaveLength(1)
      expect(card.standing.notices[0]).toMatchObject({
        kind: "retraction",
        notice,
        by: "retraction-watch",
        recordId: record,
        date,
      })
      expect(card.standing.openalex?.retracted).toBe(true)
      expect(Standing.describe(card.standing)).toContain(notice)

      const rated = Rating.rate(card)
      expect(rated.rubric.version).toBe(2)
      expect(rated.gates.retraction.result).toBe("fail")
      expect(rated.scholarly).toBe(false)
      expect(rated.use).toBe("object-of-study")
      expect(Rating.line(rated)).toContain("not scholarly")
    },
  )

  test("an author record OpenAlex merged from several people never fails a pillar", async () => {
    // OpenAlex's record for the 2014 paper's first author lists 193 works and no ORCID, for a doctoral student at the
    // time: a merged record. v2 reads it, but fails no pillar on it.
    const card = await cardOf("lacour-green-2014")
    const first = Object.values(card.authorRecords ?? {})[0]!
    expect(first.record.value).not.toBe("unknown")
    const record = first.record.value as Card.AuthorRecord
    expect(record.orcid).toBeUndefined()
    expect(record.works).toBeGreaterThan(100)
    const rated = Rating.rate(card)
    expect(Object.values(rated.authors[0]!.pillars).map((pillar) => pillar.result)).not.toContain("failed")
    expect(rated.authors[0]!.standing).not.toBe("declined")
  })
})

describe("an author's retracted works", () => {
  test("are taken off the counts the pillars read (Stapel, with dozens of retracted papers)", async () => {
    const live = fixture("stapel-lindenberg-2011")
    const stapel = live.authors[0]!
    const count = (answer: unknown, key: string) =>
      (answer as { group_by: { key: string; count: number }[] }).group_by.find((item) => item.key === key)?.count ?? 0
    const field = "https://openalex.org/fields/33"
    const retracted = count(stapel.citedRetracted, field)
    expect(retracted).toBeGreaterThan(10)
    const card = await cardOf("stapel-lindenberg-2011")
    const works = card.authorRecords?.[stapel.id]?.works.value as Card.AuthorWorks
    expect(works.cited["fields/33"]?.count).toBe(count(stapel.cited, field) - retracted)
    expect(works.core["fields/33"]?.count).toBe(count(stapel.core, field) - count(stapel.coreRetracted, field))
  })
})

describe("a real work with no notice", () => {
  test("Western and Rosenfeld (2011): no notice, grade A, and its ORCID-linked authors stand", async () => {
    const card = await cardOf("western-rosenfeld-2011")
    expect(card.standing.status).toBe("no-notice")
    expect(card.standing.openalex?.retracted).toBe(false)
    const records = Object.values(card.authorRecords ?? {})
    expect(records).toHaveLength(2)
    records.forEach((entry) => {
      expect((entry.record.value as Card.AuthorRecord).orcid).toMatch(/^https:\/\/orcid\.org\//)
      expect(entry.works.value).not.toBe("unknown")
    })
    const rated = Rating.rate(card)
    expect(rated.grade).toBe("A")
    expect(rated.gates.retraction.result).toBe("pass")
    expect(rated.use).toBe("evidence")
    expect(rated.authors.map((author) => author.standing)).toEqual(["stands", "stands"])
    // The author records and counts are stored answers, named in the rating's basis.
    const transformations = new Set(
      records
        .flatMap((entry) => [entry.record, entry.works])
        .map((field) => (field as Card.Known<unknown>).origin.objectId),
    )
    transformations.forEach((id) => expect(rated.basis.map((ref) => ref.objectId)).toContain(id))
  })
})

describe.if(process.env.RESEARCH_LIVE === "1")("the services themselves (RESEARCH_LIVE=1)", () => {
  test.each([
    ["10.1126/science.1256151", "10.1126/science.aac6638"],
    ["10.1126/science.1201068", "10.1126/science.334.6060.1202-a"],
  ])("%s is still retracted on Crossref and OpenAlex", async (doi, notice) => {
    const asked = await Standing.lookup(doi, { polite: Polite.none, allow: (url) => ["api.crossref.org", "api.openalex.org"].includes(url.hostname) })
    const crossref =
      "bytes" in asked.crossref ? Standing.crossref(new TextDecoder().decode(asked.crossref.bytes)) : undefined
    expect(crossref?.notices.map((item) => item.notice)).toContain(notice)
    const openalex =
      "bytes" in asked.openalex ? Standing.openalex(new TextDecoder().decode(asked.openalex.bytes)) : undefined
    expect(openalex?.retracted).toBe(true)
  })
})
