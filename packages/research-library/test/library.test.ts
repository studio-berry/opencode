import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"
import { Canonical, Fragment, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Fetch } from "../src/fetch.js"
import { Find } from "../src/find.js"
import type { Match } from "../src/match.js"
import { Pdf } from "../src/pdf.js"
import { Polite } from "../src/polite.js"
import { Receipt } from "../src/receipt.js"
import { Workspace } from "../src/workspace.js"
import { makePdf, PAPER as PDF_PAPER } from "./fixture/pdf.js"

// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality — façade naïveté ✓. The rest comes from changes in the returns to education.",
  "",
  "# References",
  "",
  "Western, B. and Rosenfeld, J. (2011). Unions, norms, and the rise in US wage inequality.",
].join("\n")

const HTML = [
  "<html><head>",
  '<meta name="citation_title" content="Union decline and wage inequality">',
  '<meta name="citation_author" content="Western, Bruce">',
  '<meta name="citation_publication_date" content="2011/06/01">',
  '<meta name="citation_journal_title" content="Social Forces">',
  '<meta name="citation_doi" content="10.1093/sf/soaa001">',
  "<title>Fallback title</title>",
  "</head><body><h1>Union decline</h1>",
  "<p>Union decline explains about a fifth of the rise in wage inequality.</p>",
  "</body></html>",
].join("")

const WORK = {
  title: ["Union decline and wage inequality"],
  author: [{ family: "Western", given: "Bruce" }],
  issued: { "date-parts": [[2011, 6]] },
  "container-title": ["Social Forces"],
  DOI: "10.1093/sf/soaa001",
  type: "journal-article",
  abstract: "<jats:p>Union decline explains about a fifth of the rise.</jats:p>",
}

const OTHER = {
  title: ["Unions and the welfare state in rich democracies"],
  author: [{ family: "Western", given: "Bruce" }],
  issued: { "date-parts": [[1997]] },
  "container-title": ["Social Forces"],
  DOI: "10.1093/sf/other",
  type: "journal-article",
}

/** A PDF with no citation anywhere: a title in large type, its author and year, and a paragraph (#159). */
const front = (title: readonly string[]) => [
  ...title.map((line, index) => ({ size: 20, x: 72, y: 700 - index * 24, text: line })),
  { size: 11, x: 72, y: 640, text: "Bruce Western" },
  { size: 11, x: 72, y: 626, text: "Social Forces, 2011" },
  { size: 11, x: 72, y: 600, text: "Union decline explains about a fifth of the rise in wage inequality since the" },
  { size: 11, x: 72, y: 586, text: "nineteen seventies. The rest comes from changes in the returns to education." },
  { size: 11, x: 72, y: 572, text: "Membership fell fastest in the private sector, among men without a degree." },
]
const TITLED = makePdf([front(["Union decline and", "wage inequality"])])
const SIBLING = makePdf([front(["Bargaining power in", "postwar labour markets"])])
// Its title is set in body type, so only the document information can give it.
const INFO = makePdf(
  [front(["Union decline and", "wage inequality"]).map((line) => (line.size === 20 ? { ...line, size: 11 } : line))],
  undefined,
  { Title: "Union decline and wage inequality" },
)
const TEMPLATE = makePdf([front(["Union decline and", "wage inequality"])], undefined, {
  Title: "Microsoft Word - draft3_final.docx",
})
const searched: string[] = []

// A real local server stands in for the web and for Crossref, so redirects and body limits go through real HTTP.
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const url = new URL(request.url)
    const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
    const pdf = (body: Uint8Array) =>
      new Response(new Blob([body as Uint8Array<ArrayBuffer>]), { headers: { "content-type": "application/pdf" } })
    const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } })
    if (url.pathname === "/paper") return html(HTML)
    if (url.pathname === "/note")
      return html("<html><head><title>A note</title></head><body><p>A note.</p></body></html>")
    if (url.pathname === "/moved") return redirect("/paper")
    if (url.pathname === "/away") return redirect("http://localhost:1/elsewhere")
    if (url.pathname === "/loop") return redirect("/loop")
    // #154: a PDF's URL moved to a maintenance page while its site was down.
    if (url.pathname === "/papers/w18079.pdf") return redirect("/maintenance.html")
    if (url.pathname === "/maintenance.html")
      return html(
        "<html><head><title>NBER: National Bureau of Economic Research</title></head><body>Down.</body></html>",
      )
    // A PDF's URL that answers, without moving, with a page that leads nowhere, and one that answers with plain text.
    if (url.pathname === "/papers/soft-error.pdf") return html("<html><body><p>File not found.</p></body></html>")
    if (url.pathname === "/papers/text.pdf") return new Response("busy", { headers: { "content-type": "text/plain" } })
    // A PDF's URL moved to another copy of the PDF (an archive's nearest capture), and a viewer at the PDF's own URL.
    if (url.pathname === "/papers/archived.pdf") return redirect("/papers/capture/archived.pdf")
    if (url.pathname === "/papers/capture/archived.pdf" || url.pathname === "/files/viewed.pdf")
      return new Response(new Uint8Array(PDF_PAPER).buffer, { headers: { "content-type": "application/pdf" } })
    if (url.pathname === "/papers/moved-viewer.pdf") return redirect("/view/moved-viewer")
    if (url.pathname === "/papers/viewer.pdf" || url.pathname === "/view/moved-viewer")
      return html('<html><head><meta name="citation_pdf_url" content="/files/viewed.pdf"></head><body></body></html>')
    if (url.pathname === "/big") return new Response("x".repeat(4096), { headers: { "content-type": "text/plain" } })
    // Crossref's search by title (#159): the work and a sibling by the same author, or only the sibling.
    if (url.pathname === "/works" && url.searchParams.has("query.bibliographic")) {
      const query = url.searchParams.get("query.bibliographic")!
      searched.push(query)
      return Response.json({ message: { items: query.includes("wage inequality") ? [OTHER, WORK] : [OTHER] } })
    }
    if (url.pathname === "/pdf/titled") return pdf(TITLED)
    if (url.pathname === "/pdf/sibling") return pdf(SIBLING)
    if (url.pathname === "/pdf/info") return pdf(INFO)
    if (url.pathname === "/pdf/template") return pdf(TEMPLATE)
    if (url.pathname === "/works/10.1093%2Fsf%2Fsoaa001") return Response.json({ message: WORK })
    if (url.pathname === "/works/10.1093%2Fsf%2Fbare")
      return Response.json({ message: { ...WORK, abstract: undefined } })
    // A real DOI for another work by the same author: the hijacked-DOI case of #42.
    if (url.pathname === "/works/10.1093%2Fsf%2Fother") return Response.json({ message: OTHER })
    if (url.pathname === "/works/10.1093%2Fsf%2Fdown") return new Response("down", { status: 503 })
    // A DOI DataCite registered (Zenodo's, arXiv's): Crossref does not know it.
    if (url.pathname === "/datacite/10.5281/zenodo.1")
      return Response.json({
        type: "report",
        title: "Union decline and wage inequality",
        author: [{ family: "Western", given: "Bruce" }],
        issued: { "date-parts": [[2011]] },
      })
    return new Response("not found", { status: 404 })
  },
})
const origin = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

function library(algorithm?: Canonical.Algorithm) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-library-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1", ...(algorithm === undefined ? {} : { algorithm }) })
  opened.push(store)
  return { directory, store }
}

const asked: string[] = []
beforeAll(() => asked.splice(0))

/** An agent's tool call. Only the local server may be fetched. */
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
  // Crossref is searched by a PDF's title only where a test asks for it (#159).
  titleSearch: false,
  allow: (url) => {
    asked.push(url.href)
    return url.origin === origin
  },
  ...overrides,
})

function file(directory: string, name: string, content: string | Uint8Array) {
  const at = path.join(directory, name)
  fs.writeFileSync(at, content)
  return at
}

describe("adding an own file", () => {
  test("commits the source, copy, text and receipt together, and reads the text back by address", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER) }, agent())
    expect(added.status).toBe("added")
    expect(lib.store.head()?.seq).toBe(1)
    const graph = lib.store.graph()
    const receipt = graph.get(added.receipt, "receipt")
    expect(receipt.body.written).toEqual([added.source, added.copy!, added.representation!].toSorted(Ref.compare))
    expect(receipt.body.step).toMatchObject({ kind: "tool", tool: "library.add", replay: "stored" })

    const outline = Find.outline(lib.store, added.source)
    expect(outline.sections.map((section) => section.heading)).toEqual(["Union decline", "References"])
    const passage = Find.read(lib.store, { address: `${outline.short}:1/p1/s2` })
    expect(passage.sentences[0].text).toBe("The rest comes from changes in the returns to education.")
    // The work's object id, or that id's random part, names the same work as its short address.
    const objectId = added.source.objectId
    for (const name of [objectId, objectId.slice(objectId.lastIndexOf("-") + 1), `source-${outline.short}`]) {
      expect(Find.outline(lib.store, name).short).toBe(outline.short)
      expect(Find.read(lib.store, { address: `${name}:1/p1/s2` }).sentences[0].text).toBe(passage.sentences[0].text)
    }
    expect(() => Find.outline(lib.store, "source-ffffffffffffffff")).toThrow("no work in the library is")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a read goes on through heading-only sections, such as an arXiv PDF's license line and side stamp", async () => {
    // The #56 live check: arXiv 1706.03762 extracts with section 1 a heading-only license line and the side stamp
    // "arXiv:1706.03762v7 [cs.CL] 2 Aug 2023" a heading-only section between the abstract and the introduction. Reading
    // the work by its short address came back empty, and a reader recorded the PDF as unreadable.
    const lib = library()
    const text = [
      "# Provided proper attribution is provided, the authors grant permission to reproduce the tables.",
      "",
      "# Abstract",
      "",
      "The dominant models are recurrent. We propose a simpler one.",
      "",
      "# arXiv:1706.03762v7 [cs.CL] 2 Aug 2023",
      "",
      "# 1 Introduction",
      "",
      "Recurrent models have been firmly established.",
    ].join("\n")
    const added = await Add.add(lib.store, { file: file(lib.directory, "arxiv.md", text) }, agent())
    const outline = Find.outline(lib.store, added.source)
    expect(outline.sections.map((section) => section.sentences)).toEqual([0, 2, 0, 1])
    const start = Find.read(lib.store, { address: outline.short })
    expect(start.sentences.map((sentence) => sentence.address)).toEqual(
      ["1/p0/s1", "2/p0/s1", "2/p1/s1", "2/p1/s2"].map((address) => `${outline.short}:${address}`),
    )
    expect(start.sentences.slice(-2).map((sentence) => sentence.text)).toEqual([
      "The dominant models are recurrent.",
      "We propose a simpler one.",
    ])
    // A read that stops at a section's end is not truncated, so the note says where the text goes on.
    expect(start.note).toBe("section 2 ends here; the next with text is section 3")
    const stamp = Find.read(lib.store, { address: `${outline.short}:3` })
    expect(stamp.sentences.map((sentence) => sentence.address)).toEqual(
      ["3/p0/s1", "4/p0/s1", "4/p1/s1"].map((address) => `${outline.short}:${address}`),
    )
    expect(stamp.note).toBe("this is the end of the work's text")
    // An address that names a paragraph is read where it points, even when nothing is there.
    const empty = Find.read(lib.store, { address: `${outline.short}:3/p1` })
    expect(empty.sentences).toEqual([])
    expect(empty.note).toBe("section 3 ends here; the next with text is section 4")
    expect(Find.read(lib.store, { address: `${outline.short}:9` }).note).toBe("the work has no section 9")
    const tail = await Add.add(
      lib.store,
      { file: file(lib.directory, "tail.md", "# One\n\nSome text.\n\n# arXiv:2401.00001v1 [cs.CL]") },
      agent(),
    )
    const last = Find.read(lib.store, { address: `${Find.outline(lib.store, tail.source).short}:2` })
    expect(last.sentences.map((sentence) => sentence.text)).toEqual(["arXiv:2401.00001v1 [cs.CL]"])
    expect(last.note).toBe("this is the end of the work's text")
    // A limit below one still reads a sentence.
    expect(Find.read(lib.store, { address: outline.short, limit: 0 }).sentences).toHaveLength(1)
  })

  test("every sentence's offsets quote the stored text, non-ASCII included", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER) }, agent())
    const graph = lib.store.graph()
    const located = Workspace.locate(lib.store, graph, Workspace.find(graph, added.source)!)!
    const bytes = Workspace.text(lib.store, located)
    const representationDigest = Canonical.blobDigest(bytes)
    const sentences = located.tree.nodes.filter((node) => node.kind === "sentence")
    expect(sentences[1].text).toContain("façade naïveté ✓")
    sentences.forEach((node) =>
      Fragment.verify({
        representationDigest,
        selector: { profile: "utf8-bytes@1", start: node.start, end: node.end, quote: node.text },
        bytes,
      }),
    )
  })

  test("grep takes Python-style inline flags and named groups, and explains a pattern it still cannot read", () => {
    expect(Find.pattern("(?i)Union", false).test("union")).toBe(true)
    expect(Find.pattern("(?is)a.b", false).flags).toBe("is")
    expect(Find.pattern("(?P<year>\\d{4})", true).exec("in 1998")?.groups?.year).toBe("1998")
    expect(Find.pattern("Union", false).test("union")).toBe(false)
    expect(() => Find.pattern("a(?x", true)).toThrow("is not a JavaScript regular expression")
    // Verbose mode would read spaces and comments differently: refused, never silently dropped.
    expect(() => Find.pattern("(?x) union \\s+ of  # phrase", true)).toThrow("verbose flag x")
    // An escaped "(" before "?P<" is literal text, not a named group.
    expect(Find.pattern("\\(?P<b>", false).source).toBe("\\(?P<b>")
    expect(Find.pattern("\\\\(?P<b>x)", false).source).toBe("\\\\(?<b>x)")
  })

  test("grep, search and cites find the same stored text", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER) }, agent())
    expect(Find.grep(lib.store, { pattern: "returns to education" }).hits.map((hit) => hit.address)).toEqual([
      `${Find.outline(lib.store, added.source).short}:1/p1/s2`,
    ])
    expect(Find.search(lib.store, { query: "union wage inequality" }).hits[0].text).toContain("a fifth")
    expect(Find.cites(lib.store, added.source).entries.map((entry) => entry.text)).toEqual([
      "Western, B. and Rosenfeld, J. (2011). Unions, norms, and the rise in US wage inequality.",
    ])
  })

  test("mentions finds a DOI only where the text prints it whole", async () => {
    const lib = library()
    const text = `${PAPER}\n\nSee https://doi.org/10.1000/Unions-2011. Also (doi:10.2000/abc).\n`
    await Add.add(lib.store, { file: file(lib.directory, "doi.md", text) }, agent())
    for (const doi of ["10.1000/unions-2011", "10.1000/UNIONS-2011", "10.2000/abc"])
      expect([doi, Find.mentions(lib.store, doi)]).toEqual([doi, true])
    // A prefix or a part of one is not the DOI, so it cannot be picked out of stored text a character at a time.
    for (const doi of ["10.1000/unions", "10.1000/u", "0.1000/unions-2011", "10.2000/ab", "10.9999/none"])
      expect([doi, Find.mentions(lib.store, doi)]).toEqual([doi, false])
  })

  test("identical bytes resolve to the source that already holds them", async () => {
    const lib = library()
    const first = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER) }, agent())
    const again = await Add.add(lib.store, { file: file(lib.directory, "copy.md", PAPER) }, agent())
    expect(again).toMatchObject({ status: "existing", source: first.source, copy: first.copy })
    expect(lib.store.graph().get(again.receipt, "receipt").body.written).toEqual([])
    expect(Workspace.entries(lib.store.graph())).toHaveLength(1)
  })

  test("a title proposed with bytes already held is recorded against the existing source", async () => {
    const lib = library()
    const first = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER) }, agent())
    const again = await Add.add(
      lib.store,
      { file: file(lib.directory, "copy.md", PAPER), title: "Union decline and inequality" },
      agent(),
    )
    expect(again.status).toBe("existing")
    const graph = lib.store.graph()
    expect(Tier.citation(graph, first.source, graph.lastSeq).title).toEqual({
      value: "Union decline and inequality",
      from: "agent",
    })
  })

  test("a file over the size limit is refused before it is read", async () => {
    const lib = library()
    const big = file(lib.directory, "big.txt", "x".repeat(4096))
    expect(Add.add(lib.store, { file: big }, agent({ maxBytes: 1024 }))).rejects.toThrow("the limit is 1024")
    expect(lib.store.head()).toBeUndefined()
  })

  test("a PDF's text is extracted, and read, grep and search say which page each passage is on", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.pdf", PDF_PAPER) }, agent())
    expect(added.status).toBe("added")
    expect(added.notes).toEqual([
      "6 running header, footer and page-number lines were left out",
      'the PDF came with no title, so "Union decline and wage inequality" was taken from the largest type on its first page',
    ])
    const representation = lib.store.graph().get(added.representation!, "representation")
    expect(representation.body.extractor).toEqual({ id: Pdf.ID, version: Pdf.VERSION })
    expect(representation.body.ocr).toBe(false)

    const outline = Find.outline(lib.store, added.source)
    expect(outline.sections.map((section) => section.heading)).toEqual([
      "Union decline and wage inequality",
      "1 Introduction",
      "References",
      "Appendix A",
    ])
    const read = Find.read(lib.store, { address: `${outline.short}:2/p2/s2` })
    expect(read.sentences[0]).toMatchObject({ text: "They point to trade instead, and to technology.", page: 1 })
    const grep = Find.grep(lib.store, { pattern: "returns to education" })
    expect(grep.hits.map((hit) => [hit.address, hit.page])).toEqual([[`${outline.short}:2/p1/s2`, 1]])
    const search = Find.search(lib.store, { query: "appendix" })
    expect(search.hits[0]).toMatchObject({ text: "Appendix text.", page: 3 })
    expect(Find.cites(lib.store, added.source).entries).toHaveLength(2)
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a PDF stored before its text could be read gets its text when it is added again", async () => {
    const lib = library()
    const at = file(lib.directory, "paper.pdf", PDF_PAPER)
    const failing = spyOn(Pdf, "blocks").mockRejectedValueOnce(new Error("pdf.js was not there yet"))
    const first = await Add.add(lib.store, { file: at }, agent())
    failing.mockRestore()
    expect(first.status).toBe("no-text")
    expect(first.notes[0]).toBe("the PDF could not be read: pdf.js was not there yet")

    const again = await Add.add(lib.store, { file: at }, agent())
    expect(again).toMatchObject({ status: "existing", copy: first.copy })
    // The same source, revised: its text is read now, so its title is too (#159).
    expect(again.source.objectId).toBe(first.source.objectId)
    expect(lib.store.graph().get(again.source, "source").body.fields.title?.value).toBe(
      "Union decline and wage inequality",
    )
    expect(again.representation).toBeDefined()
    expect(again.notes).toContain("their text had not been extracted, and now is")
    expect(Find.outline(lib.store, first.source).sections).toHaveLength(4)
    // A third add finds the text already there and writes nothing but its receipt.
    const third = await Add.add(lib.store, { file: at }, agent())
    expect(third.representation).toBeUndefined()
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a PDF that cannot be read is stored, and the missing extraction is said rather than silent", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.pdf", "%PDF-1.7 bytes") }, agent())
    expect(added.status).toBe("no-text")
    expect(added.representation).toBeUndefined()
    expect(added.notes[0]).toContain("PDF")
    expect(Find.outline(lib.store, added.source).note).toContain("no text")
  })
})

describe("a proposed title", () => {
  test("from an agent is the agent's metadata judgment, flagged where it is used", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "notes.txt", "Plain notes."), title: "Field notes" },
      agent(),
    )
    const graph = lib.store.graph()
    const judgment = graph.heads(graph.lastSeq).find((entry) => entry.revision.kind === "judgment")!.revision
    expect(judgment).toMatchObject({
      author: { voice: "agent", id: "reader" },
      body: { field: "title", value: "Field notes" },
    })
    expect(Tier.citation(graph, added.source, graph.lastSeq).title).toEqual({ value: "Field notes", from: "agent" })
    expect(Workspace.find(graph, added.source)?.title).toBe("Field notes")
  })

  test("from the researcher is a decision that names how it was confirmed", async () => {
    const lib = library()
    const researcher = agent({
      context: {
        run: "none",
        session: "none",
        message: "none",
        call: "none",
        initiator: { voice: "researcher", id: "me" },
      },
      attestation: { level: "tty", surface: "opencode research add" },
    })
    await Add.add(
      lib.store,
      { file: file(lib.directory, "notes.txt", "Plain notes."), title: "Field notes" },
      researcher,
    )
    const graph = lib.store.graph()
    const decision = graph.heads(graph.lastSeq).find((entry) => entry.revision.kind === "decision")!.revision
    expect(decision.body).toMatchObject({ type: "metadata", attestation: { level: "tty" } })
  })
})

describe("a SHA3-256 project (#110)", () => {
  test("adds files, PDFs, DOIs and a researcher's title with SHA3-256 throughout, and verifies", async () => {
    const lib = library("sha3-256")
    const researcher = agent({
      context: {
        run: "none",
        session: "none",
        message: "none",
        call: "none",
        initiator: { voice: "researcher", id: "me" },
      },
      attestation: { level: "tty", surface: "opencode research add" },
    })
    const added = await Add.add(lib.store, { file: file(lib.directory, "paper.md", PAPER), title: "Notes" }, researcher)
    expect(added.status).toBe("added")
    await Add.add(lib.store, { file: file(lib.directory, "paper.pdf", PDF_PAPER) }, agent())
    await Add.add(lib.store, { doi: "10.1093/sf/soaa001" }, agent())
    // The same bytes again resolve to the source that holds them, found by their SHA3-256 digest.
    const again = await Add.add(lib.store, { file: file(lib.directory, "copy.md", PAPER) }, agent())
    expect(again.source).toEqual(added.source)
    const graph = lib.store.graph()
    expect(Graph.algorithmOf(graph)).toBe("sha3-256")
    const digests = graph.entries.flatMap((entry) => [
      entry.revision.revisionId,
      ...ResearchRecord.digests(entry.revision),
    ])
    expect(digests.length).toBeGreaterThan(graph.entries.length)
    expect(digests.every((digest) => Canonical.algorithmOf(digest) === "sha3-256")).toBe(true)
    // Skill pins in receipts are SHA3-256 too.
    const pins = graph.entries.flatMap((entry) => (entry.revision.kind === "receipt" ? entry.revision.body.skills : []))
    expect(pins.every((pin) => pin.digest.startsWith("sha3-256:"))).toBe(true)
    const outline = Find.outline(lib.store, added.source)
    expect(Find.read(lib.store, { address: `${outline.short}:1/p1/s2` }).sentences[0].text).toBe(
      "The rest comes from changes in the returns to education.",
    )
    expect(lib.store.verify()).toMatchObject({ ok: true, problems: [] })
  })
})

describe("adding a web page", () => {
  test("cites the page from its own tags, each field measured from the stored copy", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { url: `${origin}/paper` }, agent())
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.type).toBe("article-journal")
    expect(source.body.identifiers).toEqual([
      { scheme: "doi", value: "10.1093/sf/soaa001" },
      { scheme: "url", value: `${origin}/paper` },
    ])
    const copy = lib.store.graph().get(added.copy!, "copy")
    expect(source.body.fields.title).toEqual({
      value: "Union decline and wage inequality",
      origin: { by: "file", copy: copy.body.blob },
    })
    expect(source.body.fields.author.value).toEqual([{ family: "Western", given: "Bruce" }])
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a page with no citation tags is a web page with its site as publisher", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { url: `${origin}/note` }, agent())
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.type).toBe("webpage")
    expect(source.body.fields.publisher.value).toBe("127.0.0.1")
  })

  test("a redirect is followed only after it too is allowed, and the copy names where it came from", async () => {
    const lib = library()
    asked.splice(0)
    const added = await Add.add(lib.store, { url: `${origin}/moved` }, agent())
    expect(asked.slice(0, 2)).toEqual([`${origin}/moved`, `${origin}/paper`])
    expect(lib.store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/paper`)
  })

  test("a redirect to a URL the caller refuses is refused, and nothing is written", async () => {
    const lib = library()
    const refused = await Add.add(lib.store, { url: `${origin}/away` }, agent()).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(Fetch.FetchError)
    expect((refused as Fetch.FetchError).code).toBe("refused")
    expect(lib.store.head()).toBeUndefined()
  })

  test("a redirect loop stops at the limit", async () => {
    const lib = library()
    const looped = await Add.add(lib.store, { url: `${origin}/loop` }, agent()).catch((error: unknown) => error)
    expect((looped as Fetch.FetchError).code).toBe("too-many-redirects")
  })

  test("a PDF's URL that redirects to an HTML page is refused, and nothing is written (#154)", async () => {
    const lib = library()
    const refused = await Add.add(lib.store, { url: `${origin}/papers/w18079.pdf` }, agent()).catch(
      (error: unknown) => error,
    )
    expect(refused).toBeInstanceOf(Fetch.FetchError)
    expect((refused as Fetch.FetchError).code).toBe("unwanted")
    expect((refused as Error).message).toContain(`redirected to ${origin}/maintenance.html, an HTML page`)
    expect((refused as Error).message).toContain("nothing was stored")
    expect(lib.store.head()).toBeUndefined()
  })

  test("a PDF's URL that answers with a page leading to no PDF, or with plain text, is refused", async () => {
    const lib = library()
    for (const name of ["soft-error", "text"]) {
      const refused = await Add.add(lib.store, { url: `${origin}/papers/${name}.pdf` }, agent()).catch(
        (error: unknown) => error,
      )
      expect((refused as Fetch.FetchError).code).toBe("unwanted")
      expect((refused as Error).message).toContain("promised a PDF but answered with")
    }
    expect(lib.store.head()).toBeUndefined()
  })

  test("a PDF's URL that redirects to a PDF, or serves a viewer leading to one, is added", async () => {
    const lib = library()
    const archived = await Add.add(lib.store, { url: `${origin}/papers/archived.pdf` }, agent())
    expect(archived.status).toBe("added")
    expect(lib.store.graph().get(archived.copy!, "copy").body.retrieved.from).toBe(
      `${origin}/papers/capture/archived.pdf`,
    )
    const other = library()
    const viewed = await Add.add(other.store, { url: `${origin}/papers/viewer.pdf` }, agent())
    expect(viewed.status).toBe("added")
    expect(other.store.graph().get(viewed.copy!, "copy").body.mediaType).toBe("application/pdf")
    // A redirect to a viewer on another path is followed too, not refused before the viewer is read.
    const third = library()
    const moved = await Add.add(third.store, { url: `${origin}/papers/moved-viewer.pdf` }, agent())
    expect(moved.status).toBe("added")
    expect(third.store.graph().get(moved.copy!, "copy").body.mediaType).toBe("application/pdf")
  })

  test("a body over the limit is refused without being kept", async () => {
    const lib = library()
    const big = await Add.add(lib.store, { url: `${origin}/big` }, agent({ maxBytes: 1024 })).catch(
      (error: unknown) => error,
    )
    expect((big as Fetch.FetchError).code).toBe("too-large")
    expect(lib.store.head()).toBeUndefined()
  })
})

describe("adding by DOI", () => {
  test("stores Crossref's answer, cites from it, and keeps the abstract as an abstract-only copy", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { doi: "10.1093/sf/soaa001" }, agent())
    expect(added.status).toBe("abstract-only")
    const graph = lib.store.graph()
    const title = graph.get(added.source, "source").body.fields.title
    expect(title.value).toBe("Union decline and wage inequality")
    expect(title.origin).toMatchObject({ by: "service", service: "crossref" })
    const response =
      title.origin.by === "service" ? lib.store.readBlob(title.origin.response as Canonical.Digest) : undefined
    expect(JSON.parse(new TextDecoder().decode(response))).toEqual({ message: WORK })
    expect(graph.get(added.copy!, "copy").body.content).toBe("abstract")
    expect(Find.outline(lib.store, added.source).note).toContain("abstract only")
    expect(Find.read(lib.store, { address: Find.outline(lib.store, added.source).short }).sentences[0].text).toBe(
      "Union decline explains about a fifth of the rise.",
    )
  })

  test("without an abstract it stores the citation and says what is missing", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { doi: "10.1093/sf/bare" }, agent())
    expect(added.status).toBe("metadata-only")
    expect(added.copy).toBeUndefined()
    expect(added.notes[0]).toContain("add a file or a URL")
    // Reading it says there is nothing to read, not that text is still to come.
    const short = Find.outline(lib.store, added.source).short
    expect(Find.outline(lib.store, added.source).note).toContain("metadata only")
    expect(() => Find.read(lib.store, { address: short })).toThrow(`${short} is held as metadata only`)
  })

  test("an unknown DOI is refused with the reason", async () => {
    const lib = library()
    expect(Add.add(lib.store, { doi: "10.9999/nope" }, agent())).rejects.toThrow(
      "neither Crossref nor DataCite knows the DOI 10.9999/nope",
    )
  })
})

describe("a DOI given with a copy (#55)", () => {
  const verdictOf = (lib: { store: Store.Store }, added: Add.Added) => {
    const artifact = lib.store.graph().get(added.doi!.artifact, "artifact")
    expect(artifact.body.transformation).toBe("library.doi-match@1")
    expect(artifact.body.inputs).toContainEqual(added.source)
    return JSON.parse(new TextDecoder().decode(lib.store.readBlob(artifact.body.output.digest as Canonical.Digest)))
  }

  test("a matching DOI cites from Crossref and is the source's DOI", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.pdf", PDF_PAPER), doi: "10.1093/sf/soaa001" },
      agent(),
    )
    expect(added.doi).toMatchObject({ verdict: "match", needsReview: false, fields: [] })
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.identifiers).toContainEqual({ scheme: "doi", value: "10.1093/sf/soaa001" })
    expect(source.body.fields.title.origin).toMatchObject({ by: "service", service: "crossref" })
    const verdict = verdictOf(lib, added)
    expect(verdict.fields.find((item: Match.Checked) => item.field === "title")).toMatchObject({
      result: "match",
      against: "text",
    })
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a real DOI for another work is flagged, its citation is not used, and the source is still added", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.pdf", PDF_PAPER), doi: "10.1093/sf/other" },
      agent(),
    )
    expect(added.status).toBe("added")
    expect(added.doi).toMatchObject({ verdict: "mismatch", needsReview: true, fields: ["title"] })
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.identifiers).toEqual([{ scheme: "doi-unverified", value: "10.1093/sf/other" }])
    // The title is the one read from the PDF itself (#159), never the DOI's.
    expect(source.body.fields.title).toMatchObject({
      value: "Union decline and wage inequality",
      origin: { by: "file" },
    })
    expect(added.notes.at(-1)).toContain("does not match the copy (title)")
    // The DOI's citation is kept in the verdict itself, so it can be checked again from the record alone.
    expect(verdictOf(lib, added).claimed.title).toBe("Unions and the welfare state in rich democracies")
    expect(Find.outline(lib.store, added.source).note).toContain("needs review")
    // A later add by that DOI is not answered from the flagged source.
    expect(Add.held(lib.store, { doi: "10.1093/sf/other" })).toBeUndefined()
    expect(lib.store.verify().ok).toBe(true)
  })

  test("an unknown DOI is kept as unverified, and the file's own metadata is cited", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.html", HTML), doi: "10.9999/nope" },
      agent(),
    )
    expect(added.doi).toMatchObject({ verdict: "unknown", needsReview: true })
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.identifiers).toContainEqual({ scheme: "doi-unverified", value: "10.9999/nope" })
    expect(source.body.identifiers).toContainEqual({ scheme: "doi", value: "10.1093/sf/soaa001" })
    expect(source.body.fields.title).toMatchObject({
      value: "Union decline and wage inequality",
      origin: { by: "file" },
    })
    expect(added.notes.at(-1)).toContain("neither Crossref nor DataCite knows")
  })

  test("a DOI DataCite registered is looked up there when Crossref does not know it", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.pdf", PDF_PAPER), doi: "10.5281/zenodo.1" },
      agent(),
    )
    expect(added.doi?.verdict).toBe("match")
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.fields.title.origin).toMatchObject({ by: "service", service: "datacite" })
  })

  test("a DOI-only add of a DOI DataCite registered takes its citation from DataCite (#149)", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { doi: "10.5281/zenodo.1" }, agent())
    expect(added.status).toBe("metadata-only")
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.identifiers).toEqual([{ scheme: "doi", value: "10.5281/zenodo.1" }])
    expect(source.body.fields.title.origin).toMatchObject({ by: "service", service: "datacite" })
    expect(added.notes[0]).toContain("DataCite supplied no abstract and no full text")
  })

  test("a registry that cannot be asked leaves the DOI unchecked, not unknown", async () => {
    const lib = library()
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.pdf", PDF_PAPER), doi: "10.1093/sf/down" },
      agent(),
    )
    expect(added.doi).toMatchObject({ verdict: "unchecked", needsReview: true })
    expect(lib.store.graph().get(added.source, "source").body.identifiers).toEqual([
      { scheme: "doi-unverified", value: "10.1093/sf/down" },
    ])
    expect(added.notes.at(-1)).toContain("Crossref could not be asked")
  })

  test("a DOI given with a URL is looked up, and checked against the page's own tags", async () => {
    const lib = library()
    const matching = await Add.add(lib.store, { url: `${origin}/paper`, doi: "10.1093/sf/soaa001" }, agent())
    expect(matching.doi?.verdict).toBe("match")
    expect(lib.store.graph().get(matching.source, "source").body.fields.title.origin).toMatchObject({
      service: "crossref",
    })
    const other = await Add.add(library().store, { url: `${origin}/paper`, doi: "10.1093/sf/other" }, agent())
    expect(other.doi).toMatchObject({ verdict: "mismatch", fields: ["title", "year", "DOI"] })
  })

  test("adding the same bytes with the right DOI confirms it and clears the flag, and a wrong DOI never demotes it", async () => {
    const lib = library()
    const at = file(lib.directory, "paper.pdf", PDF_PAPER)
    const first = await Add.add(lib.store, { file: at, doi: "10.1093/sf/other" }, agent())
    expect(Find.outline(lib.store, first.source).note).toContain("needs review")
    const fixed = await Add.add(lib.store, { file: at, doi: "10.1093/sf/soaa001" }, agent())
    expect(fixed.status).toBe("existing")
    expect(fixed.source.objectId).toBe(first.source.objectId)
    expect(fixed.doi?.verdict).toBe("match")
    const revised = lib.store.graph().get(fixed.source, "source")
    expect(revised.parent).toEqual(first.source)
    expect(revised.body.identifiers).toEqual([{ scheme: "doi", value: "10.1093/sf/soaa001" }])
    expect(revised.body.fields.title.origin).toMatchObject({ service: "crossref" })
    expect(Find.outline(lib.store, fixed.source).note).toBe("")
    const wrong = await Add.add(lib.store, { file: at, doi: "10.1093/sf/other" }, agent())
    expect(wrong.doi).toMatchObject({ verdict: "mismatch", needsReview: true })
    expect(wrong.source).toEqual(fixed.source)
    expect(wrong.notes.at(-1)).toContain("keeps its DOI 10.1093/sf/soaa001 and was not changed")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a title found only in the reference list does not confirm a DOI", async () => {
    const lib = library()
    const citing = [
      "# Bargaining coverage after 1980",
      "",
      "Coverage fell in most rich democracies.",
      "",
      "# References",
      "",
      "Western, B. (2011). Union decline and wage inequality. Social Forces. https://doi.org/10.1093/sf/soaa001",
    ].join("\n")
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "citing.md", citing), doi: "10.1093/sf/soaa001" },
      agent(),
    )
    expect(added.doi).toMatchObject({ verdict: "mismatch", fields: ["title"] })
  })

  test("a title hyphenated across a line still matches", async () => {
    const lib = library()
    const paper = "Union decline and wage in- equality\n\nUnion decline explains about a fifth of the rise."
    const added = await Add.add(
      lib.store,
      { file: file(lib.directory, "paper.txt", paper), doi: "10.1093/sf/soaa001" },
      agent(),
    )
    expect(added.doi?.verdict).toBe("match")
  })

  test("a URL already held is checked again when it comes with a DOI", async () => {
    const lib = library()
    await Add.add(lib.store, { url: `${origin}/paper` }, agent())
    const again = await Add.add(lib.store, { url: `${origin}/paper`, doi: "10.1093/sf/other" }, agent())
    expect(again.status).toBe("existing")
    expect(again.doi?.verdict).toBe("mismatch")
  })
})

describe("a PDF with no citation (#159)", () => {
  /** What library.pdf-title@1 recorded over the source. */
  const titleRead = (lib: ReturnType<typeof library>, added: Add.Added) => {
    const graph = lib.store.graph()
    const found = graph
      .ofKind("artifact")
      .map((entry) => entry.revision)
      .find(
        (revision) =>
          revision.kind === "artifact" &&
          revision.body.transformation === "library.pdf-title@1" &&
          revision.body.inputs.some((input) => input.objectId === added.source.objectId),
      )
    if (found?.kind !== "artifact") throw new Error("no title artifact")
    return JSON.parse(new TextDecoder().decode(lib.store.readBlob(found.body.output.digest as Canonical.Digest)))
  }

  test("a bare PDF URL gets the title its largest type gives, from the copy, with how it was read", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { url: `${origin}/pdf/titled` }, agent())
    expect(added.status).toBe("added")
    const graph = lib.store.graph()
    const source = graph.get(added.source, "source")
    const copy = graph.get(added.copy!, "copy")
    expect(source.body.fields.title).toEqual({
      value: "Union decline and wage inequality",
      origin: { by: "file", copy: copy.body.blob },
    })
    const read = titleRead(lib, added)
    expect(read).toMatchObject({ title: "Union decline and wage inequality", method: "layout" })
    expect(read.search).toBeUndefined()
    expect(added.notes).toContain(
      'the PDF came with no title, so "Union decline and wage inequality" was taken from the largest type on its first page',
    )
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a metadata title is taken when the text carries it, and a program's default never is", async () => {
    const lib = library()
    const info = await Add.add(lib.store, { url: `${origin}/pdf/info` }, agent())
    expect(titleRead(lib, info)).toMatchObject({ title: "Union decline and wage inequality", method: "info" })
    const template = await Add.add(lib.store, { url: `${origin}/pdf/template` }, agent())
    const read = titleRead(lib, template)
    expect(read).toMatchObject({ title: "Union decline and wage inequality", method: "layout" })
    expect(read.candidates[0]).toEqual({
      method: "info",
      value: "Microsoft Word - draft3_final.docx",
      outcome: "left: it is a file name",
    })
  })

  test("Crossref's record found by the title is used only when the copy carries its title, author and year", async () => {
    const lib = library()
    searched.splice(0)
    const added = await Add.add(lib.store, { url: `${origin}/pdf/titled` }, agent({ titleSearch: undefined }))
    expect(searched).toEqual(["Union decline and wage inequality"])
    const source = lib.store.graph().get(added.source, "source")
    // The sibling paper by the same author came first; its title is not in the copy, so the work's record is taken.
    expect(source.body.identifiers).toContainEqual({ scheme: "doi", value: "10.1093/sf/soaa001" })
    expect(source.body.fields.title).toMatchObject({ origin: { by: "service", service: "crossref" } })
    expect(source.body.fields["container-title"]).toMatchObject({ value: "Social Forces" })
    expect(added.doi).toMatchObject({ doi: "10.1093/sf/soaa001", verdict: "match", needsReview: false })
    const read = titleRead(lib, added)
    expect(read.search).toMatchObject({ query: "Union decline and wage inequality", taken: "10.1093/sf/soaa001" })
    expect(read.search.tried.map((each: { doi: string }) => each.doi)).toEqual([
      "10.1093/sf/other",
      "10.1093/sf/soaa001",
    ])
    expect(read.search.tried[0].verdict).not.toBe("match")
    expect(lib.store.verify().ok).toBe(true)
  })

  test("with no record the copy carries, the title read from the PDF stands and no DOI is stored", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { url: `${origin}/pdf/sibling` }, agent({ titleSearch: undefined }))
    const source = lib.store.graph().get(added.source, "source")
    expect(source.body.identifiers.filter((each) => each.scheme !== "url")).toEqual([])
    expect(source.body.fields.title).toMatchObject({
      value: "Bargaining power in postwar labour markets",
      origin: { by: "file" },
    })
    expect(added.doi).toBeUndefined()
    expect(added.notes).toContain(
      "Crossref names no record whose title, author and year the copy carries, so the title read from the PDF stands",
    )
  })

  test("a PDF held from before titles were read gets one on its next add, as a new revision of the same source", async () => {
    const lib = library()
    // Held without a title, as every source added before #159 is: the add that stored it read none.
    const before = await Add.add(lib.store, { url: `${origin}/pdf/titled` }, agent())
    const graph = lib.store.graph()
    const bare = graph.get(before.source, "source")
    const { title: _, ...untitled } = bare.body.fields
    const stripped = ResearchRecord.create(
      {
        projectId: lib.store.projectId,
        kind: "source",
        schema: "source@1",
        objectId: bare.objectId,
        parent: ResearchRecord.refOf(bare),
        author: { voice: "program", id: "research@2.3.0" },
        context: agent().context,
        body: { ...bare.body, fields: untitled },
      },
      lib.store.algorithm,
    )
    Receipt.commit(
      lib.store,
      agent(),
      Receipt.now(agent()),
      {
        tool: "test.strip-title",
        version: "1",
        replay: "stored",
        input: {},
        output: {},
        schema: { input: "test.strip-title-input@1", output: "test.strip-title-output@1" },
      },
      [stripped],
    )
    searched.splice(0)
    const again = await Add.add(lib.store, { url: `${origin}/pdf/titled` }, agent({ titleSearch: undefined }))
    expect(again.status).toBe("existing")
    // The same object, revised: a list or a claim that names the source by id still names it.
    expect(again.source.objectId).toBe(before.source.objectId)
    expect(again.source.revisionId).not.toBe(stripped.revisionId)
    const head = lib.store.graph().get(again.source, "source")
    expect(head.body.fields.title).toMatchObject({ origin: { by: "service", service: "crossref" } })
    expect(head.body.identifiers).toContainEqual({ scheme: "doi", value: "10.1093/sf/soaa001" })
    expect(again.doi).toMatchObject({ verdict: "match" })
    expect(searched).toEqual(["Union decline and wage inequality"])
    // A source that has a title is left alone on later adds.
    const third = await Add.add(lib.store, { url: `${origin}/pdf/titled` }, agent({ titleSearch: undefined }))
    expect(third.source).toEqual(again.source)
    expect(searched).toHaveLength(1)
    expect(lib.store.verify().ok).toBe(true)
  })

  test("a DOI given with the PDF is never searched for, and a page's own title is kept", async () => {
    const lib = library()
    searched.splice(0)
    await Add.add(
      lib.store,
      { url: `${origin}/pdf/titled`, doi: "10.1093/sf/soaa001" },
      agent({ titleSearch: undefined }),
    )
    const page = await Add.add(lib.store, { url: `${origin}/paper` }, agent({ titleSearch: undefined }))
    expect(searched).toEqual([])
    expect(lib.store.graph().get(page.source, "source").body.fields.title?.value).toBe(
      "Union decline and wage inequality",
    )
    // Only a PDF with no title from a page or a registry is read for one.
    expect(() => titleRead(lib, page)).toThrow("no title artifact")
  })
})

describe("short addresses", () => {
  test("two works keep separate addresses, and adding one never changes another's", async () => {
    const lib = library()
    const first = await Add.add(lib.store, { file: file(lib.directory, "a.md", PAPER) }, agent())
    const before = Find.outline(lib.store, first.source).short
    await Add.add(lib.store, { file: file(lib.directory, "b.txt", "Another work entirely.") }, agent())
    const shorts = Workspace.entries(lib.store.graph()).map((entry) => entry.short)
    expect(new Set(shorts).size).toBe(2)
    expect(Find.outline(lib.store, first.source).short).toBe(before)
    expect(Workspace.parseAddress(`${before}:1/p1/s2`)).toEqual({
      short: before,
      section: 1,
      paragraph: 1,
      sentence: 2,
    })
    expect(ResearchRecord.refOf(Workspace.find(lib.store.graph(), before)!.source)).toEqual(first.source)
  })
})

describe("the library's entries", () => {
  test("are kept across commits that leave the library alone, and worked out again when a work is added", async () => {
    const lib = library()
    await Add.add(lib.store, { file: file(lib.directory, "a.md", PAPER) }, agent())
    const first = Workspace.entries(lib.store.graph())
    const tool = {
      tool: "library.search",
      version: "1",
      replay: "stored" as const,
      input: { query: "union" },
      output: { hits: [] },
      schema: { input: "library.search-input@1", output: "library.search-output@1" },
    }
    Receipt.commit(lib.store, agent(), Receipt.now(agent()), tool, [])
    const after = lib.store.graph()
    expect(Workspace.entries(after)).toBe(first)
    await Add.add(lib.store, { file: file(lib.directory, "b.txt", "Another work entirely.") }, agent())
    const grown = lib.store.graph()
    const entries = Workspace.entries(grown)
    expect(entries).not.toBe(first)
    // The same entries a graph built from scratch gives.
    const fresh = Workspace.entries(Graph.make(grown.projectId, grown.entries))
    const view = (list: readonly Workspace.Entry[]) =>
      list.map((entry) => ({ short: entry.short, title: entry.title, source: entry.source.revisionId }))
    expect(view(entries)).toEqual(view(fresh))
    expect(entries).toHaveLength(2)
  })
})

describe("searching a warmed library", () => {
  test("finds a work added after the warm-up, ranks as a cold search does, and counts every grep match", async () => {
    const lib = library()
    await Add.add(lib.store, { file: file(lib.directory, "a.md", PAPER) }, agent())
    Workspace.clearCache()
    const cold = Find.search(lib.store, { query: "union wage inequality" })
    await Find.warm(lib.store)
    expect(Find.search(lib.store, { query: "union wage inequality" })).toEqual(cold)

    await Add.add(
      lib.store,
      { file: file(lib.directory, "b.md", "# Later\n\nUnion density fell. Union decline followed.\n") },
      agent(),
    )
    const shorts = Find.search(lib.store, { query: "union" }).hits.map((hit) => hit.short)
    expect(new Set(shorts).size).toBe(2)
    const grep = Find.grep(lib.store, { pattern: "union", limit: 1 })
    expect({ hits: grep.hits.length, truncated: grep.truncated }).toEqual({ hits: 1, truncated: true })
    expect(Find.grep(lib.store, { pattern: "union", limit: 200 }).hits.length).toBe(5)
  })
})
