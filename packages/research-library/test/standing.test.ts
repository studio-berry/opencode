import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Polite } from "../src/polite.js"
import { Standing } from "../src/standing.js"
import { PAPER as PDF_PAPER } from "./fixture/pdf.js"

setDefaultTimeout(30_000)

/**
 * Local fixtures only: Crossref and OpenAlex answers shaped as their documentation shows them. Crossref's own example
 * of Retraction Watch data is in `updated-by`, with `record-id` once a number and once a string, so both are here.
 * Whether a live answer still looks like this is checked on a machine that can reach the services (see #59).
 */
const WORK = {
  title: ["Union decline and wage inequality"],
  author: [{ family: "Western", given: "Bruce" }],
  issued: { "date-parts": [[2011, 6]] },
  "container-title": ["Social Forces"],
  DOI: "10.1093/sf/soaa001",
  type: "journal-article",
}

const RETRACTION_RW = {
  DOI: "10.1093/sf/retraction1",
  type: "retraction",
  source: "retraction-watch",
  "record-id": 20946,
  label: "Retraction",
  updated: { "date-parts": [[2021, 3, 2]] },
}
const RETRACTION_PUBLISHER = { ...RETRACTION_RW, source: "publisher", "record-id": undefined }
const CONCERN = {
  DOI: "10.1093/sf/eoc1",
  type: "expression_of_concern",
  source: "publisher",
  updated: { "date-parts": [[2020, 1]] },
}
const CORRECTION = {
  DOI: "10.1093/sf/erratum1",
  type: "erratum",
  source: "publisher",
  updated: { "date-parts": [[2019]] },
}

const crossrefOf = (doi: string, updatedBy?: unknown[], updateTo?: unknown[]) =>
  JSON.stringify({
    message: {
      ...WORK,
      DOI: doi,
      ...(updatedBy === undefined ? {} : { "updated-by": updatedBy }),
      ...(updateTo === undefined ? {} : { "update-to": updateTo }),
    },
  })
const openalexOf = (doi: string, retracted?: boolean) =>
  JSON.stringify({
    id: "https://openalex.org/W1",
    doi: `https://doi.org/${doi}`,
    ...(retracted === undefined ? {} : { is_retracted: retracted }),
  })

describe("reading the services' answers", () => {
  test("Crossref notices: Retraction Watch and publisher, numeric and string record ids", () => {
    const parsed = Standing.crossref(
      crossrefOf("10.1093/sf/soaa001", [
        RETRACTION_RW,
        { ...RETRACTION_PUBLISHER },
        { ...CONCERN, "record-id": "44124" },
      ]),
    )!
    expect(parsed.doi).toBe("10.1093/sf/soaa001")
    expect(parsed.notices).toEqual([
      {
        kind: "retraction",
        type: "retraction",
        notice: "10.1093/sf/retraction1",
        date: "2021-03-02",
        label: "Retraction",
        by: "retraction-watch",
        recordId: "20946",
      },
      {
        kind: "retraction",
        type: "retraction",
        notice: "10.1093/sf/retraction1",
        date: "2021-03-02",
        label: "Retraction",
        by: "publisher",
      },
      {
        kind: "expression-of-concern",
        type: "expression_of_concern",
        notice: "10.1093/sf/eoc1",
        date: "2020-01",
        by: "publisher",
        recordId: "44124",
      },
    ])
  })

  test("a notice record names what it is a notice of", () => {
    const parsed = Standing.crossref(
      crossrefOf("10.1093/sf/retraction1", undefined, [{ DOI: "10.1093/sf/soaa001", type: "retraction" }]),
    )!
    expect(parsed.notices).toEqual([])
    expect(parsed.noticeOf).toEqual([{ kind: "retraction", doi: "10.1093/sf/soaa001" }])
  })

  test("not a works answer, or no DOI, reads as nothing", () => {
    expect(Standing.crossref("not json")).toBeUndefined()
    expect(Standing.crossref(JSON.stringify({ message: { title: ["x"] } }))).toBeUndefined()
    expect(Standing.openalex(JSON.stringify({ id: "W1" }))).toBeUndefined()
  })

  test("OpenAlex's flag: true, false, or absent", () => {
    expect(Standing.openalex(openalexOf("10.1/x", true))).toEqual({ doi: "https://doi.org/10.1/x", retracted: true })
    expect(Standing.openalex(openalexOf("10.1/x", false))?.retracted).toBe(false)
    expect(Standing.openalex(openalexOf("10.1/x"))?.retracted).toBeUndefined()
  })

  test("Crossref's types fold, and a type the rules do not know needs review", () => {
    expect(Standing.kindOf("withdrawal")).toBe("retraction")
    expect(Standing.kindOf("partial_retraction")).toBe("partial-retraction")
    expect(Standing.kindOf("expression-of-concern")).toBe("expression-of-concern")
    expect(Standing.kindOf("corrigendum")).toBe("correction")
    expect(Standing.kindOf("new_version")).toBe("update")
    expect(Standing.kindOf("something_new")).toBe("other")
  })

  test("status precedence", () => {
    const of = (...kinds: Standing.Kind[]) => kinds.map((kind) => ({ kind }))
    expect(Standing.statusOf([], undefined, false)).toBe("unchecked")
    expect(Standing.statusOf([], false, true)).toBe("no-notice")
    expect(Standing.statusOf(of("retraction", "correction"), false, true)).toBe("retracted")
    expect(Standing.statusOf(of("retraction", "reinstatement"), undefined, true)).toBe("needs-review")
    expect(Standing.statusOf(of("partial-retraction"), undefined, true)).toBe("needs-review")
    expect(Standing.statusOf(of("other"), undefined, true)).toBe("needs-review")
    // OpenAlex's flag with no notice behind it is weaker than a notice, and says so.
    expect(Standing.statusOf(of("expression-of-concern"), true, true)).toBe("retracted-unconfirmed")
    expect(Standing.statusOf([], true, true)).toBe("retracted-unconfirmed")
    expect(Standing.statusOf(of("expression-of-concern", "correction"), false, true)).toBe("concern")
    expect(Standing.statusOf(of("update"), false, true)).toBe("corrected")
  })
})

// The services, as a local server: what each answers is set per test.
const answers = new Map<string, () => Response>()
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url)
    const answer = answers.get(decodeURIComponent(url.pathname))
    return answer === undefined ? new Response("not found", { status: 404 }) : answer()
  },
})
const origin = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const json = (body: string) => () => new Response(body, { headers: { "content-type": "application/json" } })
const down = () => new Response("down", { status: 503 })

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  answers.clear()
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function library() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-standing-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return { directory, store }
}

const agent = (overrides: Partial<Add.Options> = {}): Add.Options => ({
  program: "research@2.3.0",
  context: {
    run: "run-1",
    session: "session-1",
    message: "message-1",
    call: "call-1",
    initiator: { voice: "agent", id: "reader" },
  },
  crossref: `${origin}/works/`,
  openalex: `${origin}/openalex/`,
  datacite: `${origin}/datacite/`,
  polite: Polite.none,
  render: false,
  // Whether Tesseract is installed must not change what a test sees; OCR has its own tests.
  ocr: false,
  allow: (url) => url.origin === origin,
  ...overrides,
})

const DOI = "10.1093/sf/soaa001"
const paper = (directory: string) => {
  const at = path.join(directory, "paper.pdf")
  fs.writeFileSync(at, PDF_PAPER)
  return at
}

describe("standing on library.add", () => {
  test("a confirmed DOI's retraction is recorded with the answers it was read from", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW, RETRACTION_PUBLISHER])))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, true)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(added.doi?.verdict).toBe("match")
    expect(added.standing).toMatchObject({ doi: DOI, status: "retracted", needsReview: true })
    expect(added.standing!.detail).toBe(
      "retracted (notice 10.1093/sf/retraction1, 2021-03-02, Crossref, from Retraction Watch, publisher)",
    )
    const graph = lib.store.graph()
    const artifacts = added.standing!.artifacts.map((ref) => graph.get(ref, "artifact"))
    expect(artifacts.map((item) => item.body.transformation).toSorted()).toEqual([Standing.CROSSREF, Standing.OPENALEX])
    for (const artifact of artifacts) expect(artifact.body.inputs).toEqual([added.source])
    // Every notice names the stored answer it came from, and the answer is the service's bytes as they arrived.
    const standing = Standing.read(lib.store, graph, added.source.objectId)
    expect(standing.status).toBe("retracted")
    expect(
      standing.notices.every((item) =>
        added.standing!.artifacts.some((ref) => ref.revisionId === item.origin.revisionId),
      ),
    ).toBe(true)
    const crossref = artifacts.find((item) => item.body.transformation === Standing.CROSSREF)!
    expect(new TextDecoder().decode(lib.store.readBlob(crossref.body.output.digest as Canonical.Digest))).toBe(
      crossrefOf(DOI, [RETRACTION_RW, RETRACTION_PUBLISHER]),
    )
    expect(lib.store.verify().ok).toBe(true)
  })

  test("the Crossref answer the citation came from is not asked for twice", async () => {
    let asked = 0
    answers.set(`/works/${DOI}`, () => {
      asked += 1
      return json(crossrefOf(DOI))()
    })
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, false)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(asked).toBe(1)
    expect(added.standing?.status).toBe("no-notice")
    expect(added.standing?.needsReview).toBe(false)
  })

  test("a DOI that was not confirmed records no standing", async () => {
    // Crossref says the DOI is another work's: its retraction is not this copy's.
    answers.set(
      "/works/10.1093/sf/other",
      json(
        JSON.stringify({
          message: {
            ...WORK,
            title: ["Unions and the welfare state"],
            DOI: "10.1093/sf/other",
            "updated-by": [RETRACTION_RW],
          },
        }),
      ),
    )
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: "10.1093/sf/other" }, agent())
    expect(added.doi?.verdict).toBe("mismatch")
    expect(added.standing).toBeUndefined()
    expect(Standing.read(lib.store, lib.store.graph(), added.source.objectId).status).toBe("unchecked")
  })

  test("an answer for another DOI is not used", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI)))
    // OpenAlex merged versions and answers with the preprint's DOI.
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf("10.1101/preprint", true)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(added.standing?.status).toBe("no-notice")
    expect(added.standing?.artifacts).toHaveLength(1)
    expect(added.notes.join("\n")).toContain("OpenAlex answered for https://doi.org/10.1101/preprint")
  })

  test("services that cannot be asked leave it unchecked, never failed", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI)))
    answers.set(`/openalex/doi:${DOI}`, down)
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    // Crossref answered for the citation, so the standing is read from that answer.
    expect(added.standing?.status).toBe("no-notice")
    expect(added.notes.join("\n")).toContain("OpenAlex could not be asked")
  })

  test("a DOI alone: the OpenAlex answer asked for an open-access copy is the one read", async () => {
    let asked = 0
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [CONCERN])))
    answers.set(`/openalex/doi:${DOI}`, () => {
      asked += 1
      return json(openalexOf(DOI, false))()
    })
    const lib = library()
    const added = await Add.add(lib.store, { doi: DOI }, agent())
    expect(asked).toBe(1)
    expect(added.standing).toMatchObject({ status: "concern", needsReview: true })
    expect(added.standing?.artifacts).toHaveLength(2)
  })

  test("an OpenAlex answer that says nothing of retraction is not stored", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI)))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(added.standing?.artifacts).toHaveLength(1)
    expect(added.notes.join("\n")).toContain("says nothing of retraction")
  })

  test("adding the same bytes again reports the record's standing, not only this lookup's", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW])))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, true)))
    const lib = library()
    const file = paper(lib.directory)
    await Add.add(lib.store, { file, doi: DOI }, agent())
    const before = lib.store.graph().ofKind("artifact").length
    // Crossref is down now and OpenAlex answers as before: nothing new is stored, and the retraction stands.
    answers.set(`/works/${DOI}`, down)
    const again = await Add.add(lib.store, { file, doi: DOI }, agent())
    expect(again.status).toBe("existing")
    expect(again.standing).toMatchObject({ status: "retracted", needsReview: true })
    const standingArtifacts = (graph: ReturnType<typeof lib.store.graph>) =>
      graph
        .ofKind("artifact")
        .filter((entry) =>
          [Standing.CROSSREF, Standing.OPENALEX].includes(
            (entry.revision.body as { transformation: string }).transformation,
          ),
        )
    expect(standingArtifacts(lib.store.graph())).toHaveLength(2)
    expect(lib.store.graph().ofKind("artifact").length).toBeGreaterThanOrEqual(before)
  })

  test("standing: false asks nothing", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW])))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent({ standing: false }))
    expect(added.standing).toBeUndefined()
  })
})

describe("standing on demand", () => {
  test("a later lookup that fails never hides a recorded retraction; a later answer replaces the earlier one", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI)))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, false)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    expect(added.standing?.status).toBe("no-notice")
    const firstSeq = lib.store.graph().lastSeq

    // The work is retracted after it was added.
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW])))
    const refreshed = await Standing.refresh(lib.store, [added.source.objectId], agent())
    expect(refreshed.sources[0]).toMatchObject({ source: added.source.objectId, doi: DOI, status: "retracted" })
    // Read at the earlier fence, it is what was known then.
    expect(Standing.read(lib.store, lib.store.graph(), added.source.objectId, firstSeq).status).toBe("no-notice")

    // Both services down: nothing is written, and the retraction stands.
    answers.set(`/works/${DOI}`, down)
    answers.set(`/openalex/doi:${DOI}`, down)
    const failed = await Standing.refresh(lib.store, [added.source.objectId], agent())
    expect(failed.sources[0]?.status).toBe("retracted")
    expect(failed.sources[0]?.notes.join("\n")).toContain("Crossref could not be asked")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("an answer the same as the one stored is not stored again", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW])))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, true)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    const count = () => lib.store.graph().ofKind("artifact").length
    const before = count()
    await Standing.refresh(lib.store, [added.source.objectId, added.source.objectId], agent())
    expect(count()).toBe(before)
  })

  test("a source with no confirmed DOI is reported, not looked up", async () => {
    const lib = library()
    const at = path.join(lib.directory, "note.md")
    fs.writeFileSync(at, "# A note\n\nNothing cited.")
    const added = await Add.add(lib.store, { file: at }, agent())
    const refreshed = await Standing.refresh(lib.store, undefined, agent())
    expect(refreshed.sources).toEqual([
      expect.objectContaining({ source: added.source.objectId, asked: false, status: "unchecked" }),
    ])
  })

  test("the notice key ignores a duplicate report and changes with a new notice", async () => {
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW])))
    answers.set(`/openalex/doi:${DOI}`, json(openalexOf(DOI, true)))
    const lib = library()
    const added = await Add.add(lib.store, { file: paper(lib.directory), doi: DOI }, agent())
    const first = Standing.read(lib.store, lib.store.graph(), added.source.objectId).key
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW, RETRACTION_PUBLISHER])))
    await Standing.refresh(lib.store, [added.source.objectId], agent())
    expect(Standing.read(lib.store, lib.store.graph(), added.source.objectId).key).toBe(first)
    answers.set(`/works/${DOI}`, json(crossrefOf(DOI, [RETRACTION_RW, CORRECTION])))
    await Standing.refresh(lib.store, [added.source.objectId], agent())
    expect(Standing.read(lib.store, lib.store.graph(), added.source.objectId).key).not.toBe(first)
  })
})
