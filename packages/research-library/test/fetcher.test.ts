import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Extract } from "../src/extract.js"
import { Fetch } from "../src/fetch.js"
import { Metadata } from "../src/metadata.js"
import type { Ocr } from "../src/ocr.js"
import { Polite } from "../src/polite.js"
import { Render } from "../src/render.js"
import { Resolve } from "../src/resolve.js"
import { makePdf, PAPER as PDF } from "./fixture/pdf.js"

/** A scan: a page with no text layer. */
const SCAN = makePdf([[]])

/** Page 1 of `PDF` as a scanned image with no text layer (see ocr.test.ts). */
const IMAGE_SCAN = new Uint8Array(fs.readFileSync(path.join(import.meta.dir, "fixture", "paper-scan.pdf")))

/** A PDF of another work, as a landing page or shadow source sometimes serves for a DOI. */
const WRONG = makePdf([
  [
    { size: 18, x: 72, y: 700, text: "Collective bargaining and the welfare state" },
    { size: 11, x: 72, y: 660, text: "Bargaining coverage fell in most rich democracies after 1980." },
  ],
])

setDefaultTimeout(30_000)

const TAGS = [
  '<meta name="citation_title" content="Union decline and wage inequality">',
  '<meta name="citation_author" content="Western, Bruce">',
  '<meta name="citation_doi" content="10.1093/sf/soaa001">',
].join("")

const WORK = {
  title: ["Union decline and wage inequality"],
  author: [{ family: "Western", given: "Bruce" }],
  DOI: "10.1093/sf/soaa001",
  type: "journal-article",
  abstract: "<jats:p>Union decline explains about a fifth of the rise.</jats:p>",
}

const hits: string[] = []
let busy = 0

// A local server plays the journal platforms, OpenAlex and Crossref, so every hop goes through real HTTP.
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request): Response {
    const url = new URL(request.url)
    hits.push(url.pathname)
    const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } })
    const pdf = (type = "application/pdf") =>
      new Response(new Blob([new Uint8Array(PDF)]), { headers: { "content-type": type } })
    const long = "<p>" + "An abstract that is long enough to read as a real page. ".repeat(12) + "</p>"
    switch (url.pathname) {
      case "/landing":
        return html(
          `<html><head>${TAGS}<meta name="citation_pdf_url" content="/files/paper.pdf"></head><body>${long}</body></html>`,
        )
      case "/files/paper.pdf":
        return pdf()
      case "/octet.pdf":
        return pdf("application/octet-stream")
      case "/ojs/index.php/j/article/view/5":
        return html(
          `<html><head>${TAGS}</head><body>${long}<a class="obj_galley_link pdf" href="/ojs/index.php/j/article/view/5/7">PDF</a></body></html>`,
        )
      case "/ojs/index.php/j/article/download/5/7":
        return pdf()
      case "/viewer":
        return html(
          `<html><head>${TAGS}<meta name="citation_pdf_url" content="/viewer/frame"></head><body>${long}</body></html>`,
        )
      case "/viewer/frame":
        return html(`<html><body><a href="/viewer/real.pdf">Download PDF</a></body></html>`)
      case "/viewer/real.pdf":
        return pdf()
      case "/closed":
        return html(`<html><head>${TAGS}</head><body>${long}</body></html>`)
      case "/shell":
        return html(
          `<html><head><title>Loading</title></head><body><div id="app"></div><noscript>Please enable JavaScript.</noscript></body></html>`,
        )
      case "/private/paper":
        return html(`<html><head>${TAGS}</head><body>${long}</body></html>`)
      case "/robots.txt":
        return new Response("User-agent: *\nDisallow: /private/\nCrawl-delay: 2\n", {
          headers: { "content-type": "text/plain" },
        })
      case "/works/10.1093%2Fsf%2Fsoaa001":
        return Response.json({ message: WORK })
      case "/openalex/doi:10.1093%2Fsf%2Fsoaa001":
        return Response.json({
          best_oa_location: { pdf_url: `${origin}/oa/paper.pdf`, landing_page_url: `${origin}/landing`, is_oa: true },
          locations: [],
        })
      case "/oa/paper.pdf":
        return pdf()
      case "/works/10.1093%2Fsf%2Fwrongpdf":
        return Response.json({ message: { ...WORK, DOI: "10.1093/sf/wrongpdf" } })
      case "/openalex/doi:10.1093%2Fsf%2Fwrongpdf":
        return Response.json({
          best_oa_location: { pdf_url: `${origin}/oa/wrong.pdf`, is_oa: true },
          locations: [{ pdf_url: `${origin}/oa/paper.pdf`, is_oa: true }],
        })
      case "/works/10.1093%2Fsf%2Fscan":
        return Response.json({ message: { ...WORK, DOI: "10.1093/sf/scan" } })
      case "/openalex/doi:10.1093%2Fsf%2Fscan":
        return Response.json({ best_oa_location: { pdf_url: `${origin}/oa/scan.pdf`, is_oa: true }, locations: [] })
      case "/works/10.1093%2Fsf%2Focr":
        return Response.json({ message: { ...WORK, DOI: "10.1093/sf/ocr" } })
      case "/openalex/doi:10.1093%2Fsf%2Focr":
        return Response.json({
          best_oa_location: { pdf_url: `${origin}/oa/image-scan.pdf`, is_oa: true },
          locations: [],
        })
      case "/oa/image-scan.pdf":
        return new Response(new Blob([IMAGE_SCAN]), { headers: { "content-type": "application/pdf" } })
      case "/oa/scan.pdf":
        return new Response(new Blob([new Uint8Array(SCAN)]), { headers: { "content-type": "application/pdf" } })
      case "/oa/wrong.pdf":
        return new Response(new Blob([new Uint8Array(WRONG)]), { headers: { "content-type": "application/pdf" } })
      case "/busy":
        busy += 1
        return busy === 1
          ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } })
          : html("<html><body><p>ok</p></body></html>")
      case "/big.zip":
        return new Response(new Uint8Array(4 * 1024 * 1024), { headers: { "content-type": "application/zip" } })
    }
    return new Response("not found", { status: 404 })
  },
})
const origin: string = `http://127.0.0.1:${server.port}`
afterAll(() => server.stop(true))

const made: string[] = []
const opened: { close(): void }[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
  hits.splice(0)
})

function library() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-fetcher-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  return store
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
  polite: Polite.none,
  render: false,
  // Whether Tesseract is installed must not change what a test sees; OCR has its own tests.
  ocr: false,
  allow: (url) => url.origin === origin,
  ...overrides,
})

describe("finding the PDF behind a landing page", () => {
  test("follows citation_pdf_url, stores the PDF, and cites from the page's own tags", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/landing` }, agent())
    expect(added.status).toBe("added")
    const graph = store.graph()
    const copy = graph.get(added.copy!, "copy")
    expect(copy.body.mediaType).toBe(Extract.PDF_MIME)
    expect(copy.body.retrieved.from).toBe(`${origin}/files/paper.pdf`)
    const source = graph.get(added.source, "source")
    expect(source.body.type).toBe("document")
    expect(source.body.identifiers).toEqual([
      { scheme: "doi", value: "10.1093/sf/soaa001" },
      { scheme: "url", value: `${origin}/landing` },
    ])
    // The title was measured on the landing page, whose bytes are stored as the answer it came from.
    const title = source.body.fields.title
    expect(title.value).toBe("Union decline and wage inequality")
    expect(title.origin).toMatchObject({ by: "service", service: "landing-page" })
    const page = title.origin.by === "service" ? store.readBlob(title.origin.response as Canonical.Digest) : undefined
    expect(new TextDecoder().decode(page)).toContain("citation_pdf_url")
    expect(added.notes.join("\n")).toContain("citation_pdf_url")
    expect(store.verify().ok).toBe(true)
  })

  test("an OJS article page leads through its PDF galley to the galley's download", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/ojs/index.php/j/article/view/5` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(
      `${origin}/ojs/index.php/j/article/download/5/7`,
    )
  })

  test("a viewer page between the landing page and the PDF is looked through", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/viewer` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/viewer/real.pdf`)
  })

  test("a PDF the server does not call one is still read as a PDF", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/octet.pdf` }, agent())
    expect(added.status).toBe("added")
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.PDF_MIME)
  })

  test("a page with no PDF of its own gets OpenAlex's open-access copy for its DOI", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/closed` }, agent())
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/oa/paper.pdf`)
    expect(added.notes.join("\n")).toContain("OpenAlex's best open-access PDF")
  })

  test("a page with no PDF anywhere is stored itself, and says so", async () => {
    const store = library()
    const added = await Add.add(store, { url: `${origin}/closed` }, agent({ openalex: `${origin}/nothing/` }))
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
    expect(added.notes.at(-1)).toContain("the page itself is stored")
  })

  test("a page that needs JavaScript is rendered, and the PDF the rendered page names is fetched", async () => {
    const store = library()
    const rendered: string[] = []
    const render: Render.Renderer = async (url, allow) => {
      expect(await allow(url)).toBe(true)
      rendered.push(url.href)
      return { url, html: `<html><head>${TAGS}<meta name="citation_pdf_url" content="/files/paper.pdf"></head></html>` }
    }
    const added = await Add.add(store, { url: `${origin}/shell` }, agent({ render }))
    expect(rendered).toEqual([`${origin}/shell`])
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/files/paper.pdf`)
    expect(added.notes.join("\n")).toContain("rendered with JavaScript")
  })

  test("a render that fails leaves the page as served, with the reason", async () => {
    const store = library()
    const render: Render.Renderer = async () => {
      throw new Render.RenderError("no browser")
    }
    const added = await Add.add(store, { url: `${origin}/shell` }, agent({ render }))
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
    expect(added.notes.join("\n")).toContain("could not be rendered: no browser")
  })

  test("a candidate the caller refuses is never fetched", async () => {
    const store = library()
    const added = await Add.add(
      store,
      { url: `${origin}/landing` },
      agent({ allow: (url) => url.origin === origin && !url.pathname.endsWith(".pdf") }),
    )
    expect(hits).not.toContain("/files/paper.pdf")
    expect(store.graph().get(added.copy!, "copy").body.mediaType).toBe(Extract.HTML_MIME)
  })
})

describe("adding by DOI", () => {
  test("stores the open-access PDF OpenAlex names, and cites from Crossref", async () => {
    const store = library()
    const added = await Add.add(store, { doi: "10.1093/sf/soaa001" }, agent())
    expect(added.status).toBe("added")
    const graph = store.graph()
    const copy = graph.get(added.copy!, "copy")
    expect(copy.body.content).toBe("full-text")
    expect(copy.body.retrieved.from).toBe(`${origin}/oa/paper.pdf`)
    expect(graph.get(added.source, "source").body.fields.title.origin).toMatchObject({ service: "crossref" })
    expect(added.doi).toMatchObject({ verdict: "match", needsReview: false })
  })

  test("an OCR-read scan is checked against the DOI by its text; a misread title does not turn it away", async () => {
    const reading = (title: string): Ocr.Engine => ({
      id: "stub",
      version: "1",
      language: "eng",
      read: async () => [
        { text: title, box: [150, 160, 800, 200], baseline: 195, size: 36 },
        { text: "Western and Rosenfeld", box: [150, 260, 600, 290], baseline: 285, size: 24 },
      ],
    })
    const read = await Add.add(library(), { doi: "10.1093/sf/ocr" }, agent({ ocr: reading(WORK.title[0]!) }))
    expect(read.status).toBe("added")
    expect(read.doi).toMatchObject({ verdict: "match", needsReview: false })
    // Misread past recognition, it is judged as a scan without text was: kept, and unchecked.
    const misread = await Add.add(
      library(),
      { doi: "10.1093/sf/ocr" },
      agent({ ocr: reading("Unlon dccline amd wagc incqnality") }),
    )
    expect(misread.status).toBe("added")
    expect(misread.doi).toMatchObject({ verdict: "unchecked", needsReview: true })
  })

  test("a scanned open-access PDF is kept, and the verdict says it could not be checked (#55)", async () => {
    const store = library()
    const added = await Add.add(store, { doi: "10.1093/sf/scan" }, agent())
    expect(added.status).toBe("no-text")
    expect(added.doi).toMatchObject({ verdict: "unchecked", needsReview: true })
    expect(store.graph().get(added.source, "source").body.identifiers).toEqual([
      { scheme: "doi", value: "10.1093/sf/scan" },
    ])
  })

  test("an open-access PDF of another work is turned away, and the next one is tried (#55)", async () => {
    const store = library()
    const added = await Add.add(store, { doi: "10.1093/sf/wrongpdf" }, agent())
    expect(added.status).toBe("added")
    expect(store.graph().get(added.copy!, "copy").body.retrieved.from).toBe(`${origin}/oa/paper.pdf`)
    expect(added.notes.some((note) => note.includes("/oa/wrong.pdf") && note.includes("turned away"))).toBe(true)
    expect(store.graph().get(added.source, "source").body.identifiers).toEqual([
      { scheme: "doi", value: "10.1093/sf/wrongpdf" },
    ])
  })
})

describe("robots.txt and the gap between requests", () => {
  test("a path robots.txt disallows is refused, and nothing is written", async () => {
    const store = library()
    const polite = Polite.web()
    const refused = await Add.add(store, { url: `${origin}/private/paper` }, agent({ polite })).catch(
      (error: unknown) => error,
    )
    expect((refused as Fetch.FetchError).code).toBe("robots")
    expect(store.head()).toBeUndefined()
    expect(hits).toEqual(["/robots.txt"])
  })

  test("requests to one host wait for its Crawl-delay; robots.txt is read once", async () => {
    let clock = 0
    const slept: number[] = []
    let reads = 0
    const polite = Polite.make({
      robots: async () => {
        reads++
        return "User-agent: *\nCrawl-delay: 2\n"
      },
      now: () => clock,
      sleep: async (ms) => {
        slept.push(ms)
        clock += ms
      },
    })
    const url = new URL("https://example.org/a")
    expect((await polite.admit(url)).ok).toBe(true)
    expect((await polite.admit(url)).ok).toBe(true)
    expect((await polite.admit(new URL("https://other.example/a"))).ok).toBe(true)
    expect(slept).toEqual([2_000])
    expect(reads).toBe(2)
  })

  test("a robots.txt that could not be read closes the site until it is asked again", async () => {
    let clock = 0
    let fail = true
    const polite = Polite.make({
      robots: async () => {
        if (fail) throw new Error("503")
        return undefined
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
    })
    const url = new URL("https://example.org/a")
    expect((await polite.admit(url)).ok).toBe(false)
    fail = false
    expect((await polite.admit(url)).ok).toBe(false)
    clock += Polite.UNREACHABLE_TTL_MS
    expect((await polite.admit(url)).ok).toBe(true)
  })

  test("rules follow RFC 9309: the named group wins, the longest match wins, allow wins a tie", () => {
    const rules = Polite.parse(
      [
        "User-agent: *",
        "Disallow: /",
        "",
        "User-agent: opencode-research",
        "User-agent: other-bot",
        "Disallow: /papers/",
        "Allow: /papers/open/",
        "Disallow: /*.cgi$",
      ].join("\n"),
      Polite.AGENT,
    )
    expect(Polite.allows(rules, "/")).toBe(true)
    expect(Polite.allows(rules, "/papers/x")).toBe(false)
    expect(Polite.allows(rules, "/papers/open/x")).toBe(true)
    expect(Polite.allows(rules, "/search.cgi")).toBe(false)
    expect(Polite.allows(rules, "/search.cgi?q=1")).toBe(true)
    expect(Polite.allows(Polite.parse("User-agent: *\nDisallow: /\n", Polite.AGENT), "/robots.txt")).toBe(true)
  })
})

describe("platforms known by their URLs", () => {
  test("arXiv, bioRxiv and OJS viewers map to their PDFs", () => {
    const of = (url: string) => Resolve.platform(new URL(url)).map((each) => each.url.href)
    expect(of("https://arxiv.org/abs/2401.01234v2")).toEqual(["https://arxiv.org/pdf/2401.01234v2"])
    expect(of("https://arxiv.org/abs/hep-th/9901001")).toEqual(["https://arxiv.org/pdf/hep-th/9901001"])
    expect(of("https://www.biorxiv.org/content/10.1101/2024.01.02.123456v1")).toEqual([
      "https://www.biorxiv.org/content/10.1101/2024.01.02.123456v1.full.pdf",
    ])
    expect(of("https://journal.example/index.php/igj/article/view/4251/3120")).toEqual([
      "https://journal.example/index.php/igj/article/download/4251/3120",
    ])
    expect(of("https://example.org/paper")).toEqual([])
  })

  test("an archive.org item gives its OCRed PDF before an original", () => {
    expect(Resolve.archiveItem(new URL("https://archive.org/details/bls_320/page/n5"))).toBe("bls_320")
    const metadata = JSON.stringify({
      files: [
        { name: "bls 320.pdf", source: "original", format: "Image Container PDF" },
        { name: "bls_320_text.pdf", source: "derivative", format: "Text PDF" },
        { name: "bls_320.djvu", source: "derivative", format: "DjVu" },
      ],
    })
    expect(Resolve.archivePdf("bls_320", metadata)?.url.href).toBe(
      "https://archive.org/download/bls_320/bls_320_text.pdf",
    )
    expect(
      Resolve.archivePdf("x", JSON.stringify({ files: [{ name: "a b.pdf", source: "original" }] }))?.url.href,
    ).toBe("https://archive.org/download/x/a%20b.pdf")
  })

  test("a page names its PDF in its tags first, then its links, and at most four are tried", () => {
    const links = Array.from({ length: 6 }, (_, index) => `<a href="/s${index}.pdf">supplement</a>`).join("")
    const html = `<head><meta name="citation_pdf_url" content="https://x.example/main.pdf?a=1&amp;b=2"><link rel="alternate" type="application/pdf" href="/alt.pdf"></head>${links}`
    const found = Resolve.candidates(html, new URL("https://x.example/article"))
    expect(found.map((each) => each.url.href)).toEqual([
      "https://x.example/main.pdf?a=1&b=2",
      "https://x.example/alt.pdf",
      "https://x.example/s0.pdf",
      "https://x.example/s1.pdf",
    ])
  })

  test("a tag's ampersand entities are decoded once, never twice", () => {
    const found = (content: string) =>
      Resolve.candidates(
        `<head><meta name="citation_pdf_url" content="${content}"></head>`,
        new URL("https://x.example/article"),
      ).map((each) => each.url.href)
    for (const amp of ["&amp;", "&#38;", "&#038;", "&#x26;", "&#X26;"])
      expect(found(`https://x.example/a.pdf?a=1${amp}b=2`)).toEqual(["https://x.example/a.pdf?a=1&b=2"])
    // `&amp;#38;` is the text `&#38;`: its `#` starts the fragment. Decoding it again read it as `&` (CodeQL alert 112).
    expect(found("https://x.example/a.pdf?a=1&amp;#38;b=2")).toEqual(["https://x.example/a.pdf?a=1&#38;b=2"])
  })

  test("a page that describes no work keeps its own text: its links to .pdf files are references, not its full text", () => {
    const base = new URL("https://wiki.example/wiki/OCR")
    const article = `<head><title>OCR</title></head><body><p>Text.</p><a href="https://charts.example/U2440.pdf">Unicode chart</a></body>`
    expect(Resolve.candidates(article, base)).toEqual([])
    // A link that says it is the PDF still counts, as on a repository's viewer page.
    expect(Resolve.candidates(`<a href="/real.pdf">Download PDF</a>`, base).map((each) => each.url.href)).toEqual([
      "https://wiki.example/real.pdf",
    ])
    // A landing page's bare .pdf links still count.
    const landing = `<head><meta name="dc.title" content="A paper"></head><a href="/files/paper.pdf">paper</a>`
    expect(Resolve.candidates(landing, base).map((each) => each.url.href)).toEqual([
      "https://wiki.example/files/paper.pdf",
    ])
  })

  test("a served page that is an empty shell is told from a real one", () => {
    expect(Render.needsScripts('<body><div id="root"></div></body>')).toBe(true)
    expect(
      Render.needsScripts("<body><noscript>This site requires JavaScript.</noscript>" + "<p>x</p>".repeat(200)),
    ).toBe(true)
    expect(Render.needsScripts("<body>" + "<p>Real text of an article page.</p>".repeat(30) + "</body>")).toBe(false)
  })
})

describe("not fetching what is not needed", () => {
  test("a work the library holds by its URL or DOI is answered without fetching it again", async () => {
    const store = library()
    const first = await Add.add(store, { url: `${origin}/landing` }, agent())
    hits.splice(0)
    const again = await Add.add(store, { url: `${origin}/landing` }, agent())
    expect(again.status).toBe("existing")
    expect(again.source).toEqual(first.source)
    expect(hits).toEqual([])
    const byDoi = await Add.add(store, { doi: "10.1093/SF/soaa001" }, agent())
    expect(byDoi.status).toBe("existing")
    expect(hits).toEqual([])
    expect(store.verify().ok).toBe(true)
  })

  test("a work held only as an abstract is fetched again, since a full text may be had", async () => {
    const store = library()
    await Add.add(store, { doi: "10.1093/sf/soaa001" }, agent({ openalex: `${origin}/nothing/` }))
    const again = await Add.add(store, { doi: "10.1093/sf/soaa001" }, agent())
    expect(again.status).toBe("added")
  })

  test("a 429 is asked again once, after the wait the server names", async () => {
    const fetched = await Fetch.get(`${origin}/busy`, { allow: () => true })
    expect(new TextDecoder().decode(fetched.bytes)).toContain("ok")
    expect(hits.filter((hit) => hit === "/busy")).toHaveLength(2)
  })

  test("a candidate that is not a PDF is cancelled after its first bytes", async () => {
    const fetched = await Fetch.get(`${origin}/big.zip`, {
      allow: () => true,
      accept: (_, head) => Resolve.isPdf(head),
    }).catch((error: unknown) => error)
    expect((fetched as Fetch.FetchError).code).toBe("unwanted")
  })

  test("a site asking for more than a minute between requests is not fetched", async () => {
    const polite = Polite.make({ robots: async () => "User-agent: *\nCrawl-delay: 120\n" })
    const admitted = await polite.admit(new URL("https://slow.example/a"))
    expect(admitted.ok).toBe(false)
    expect(admitted.ok ? "" : admitted.reason).toContain("120 s")
  })
})

describe("adding several works", () => {
  test("each is added with its own receipt, in order, and one failing does not stop the rest", async () => {
    const store = library()
    const outcomes = await Add.addMany(
      store,
      [{ url: `${origin}/landing` }, { url: `${origin}/missing` }, { url: `${origin}/ojs/index.php/j/article/view/5` }],
      agent({ key: "call-1" }),
    )
    expect(outcomes.map((each) => each.ok)).toEqual([true, false, true])
    const [first, , third] = outcomes
    if (!first!.ok || !third!.ok) throw new Error("unreachable")
    expect(first!.receipt).not.toEqual(third!.receipt)
    expect(third!.seq).toBeGreaterThan(first!.seq)
    expect(outcomes[1]).toMatchObject({ ok: false, error: expect.stringContaining("404") })
    expect(store.verify().ok).toBe(true)
  })

  test("the same work twice in one batch is fetched once and added once", async () => {
    const store = library()
    const outcomes = await Add.addMany(store, [{ url: `${origin}/landing` }, { url: `${origin}/landing` }], agent())
    const statuses = outcomes.map((each) => (each.ok ? each.status : each.error))
    expect(statuses).toEqual(["added", "existing"])
  })
})

describe("preprint servers", () => {
  test("arXiv and bioRxiv pages name their PDF and DOI, so the page need not be read", () => {
    expect(Resolve.direct(new URL("https://arxiv.org/abs/1706.03762v7"))).toEqual({
      pdf: new URL("https://arxiv.org/pdf/1706.03762v7"),
      doi: "10.48550/arXiv.1706.03762",
      arxiv: "1706.03762",
    })
    expect(Resolve.direct(new URL("https://www.medrxiv.org/content/10.1101/2020.03.02.20029975v2.full"))).toEqual({
      pdf: new URL("https://www.medrxiv.org/content/10.1101/2020.03.02.20029975v2.full.pdf"),
      doi: "10.1101/2020.03.02.20029975",
    })
    expect(Resolve.doiOf(new URL("https://doi.org/10.1093/sf/soaa001"))).toBe("10.1093/sf/soaa001")
    expect(Resolve.direct(new URL("https://example.org/abs/1"))).toBeUndefined()
  })

  test("DataCite's CSL answer is read as the citation, and a page's given-first author names are split", () => {
    const found = Metadata.csl(
      JSON.stringify({
        type: "article",
        title: "Attention Is All\n You Need",
        author: [{ family: "Vaswani", given: "Ashish" }, { literal: "Ludwig van der Berg" }],
        issued: { "date-parts": [[2017]] },
        publisher: "arXiv",
        DOI: "10.48550/ARXIV.1706.03762",
      }),
    )
    expect(found?.type).toBe("article")
    expect(found?.fields.title).toBe("Attention Is All You Need")
    expect(found?.fields.author).toEqual([
      { family: "Vaswani", given: "Ashish" },
      { family: "van der Berg", given: "Ludwig" },
    ])
    expect(found?.fields.issued).toEqual({ "date-parts": [[2017]] })
    expect(Metadata.csl('{"type":"article"}')).toBeUndefined()
    expect(Metadata.page('<meta name="citation_author" content="Franklin L. Nobrega">').authors).toEqual([
      { family: "Nobrega", given: "Franklin L." },
    ])
  })
})

describe("OpenAlex API key", () => {
  // A stand-in fetch records the URL each request was sent to; no request leaves the process.
  const recording = () => {
    const sent: string[] = []
    const fetch = (async (input: URL | RequestInfo) => {
      sent.push(String(input))
      return new Response('{"results":[]}', { headers: { "content-type": "application/json" } })
    }) as typeof globalThis.fetch
    return { sent, fetch }
  }

  test("an OpenAlex request is sent with the key, and the key is nowhere in what the caller sees", async () => {
    const seen: string[] = []
    const stub = recording()
    const fetched = await Fetch.get("https://api.openalex.org/works?search=sleep", {
      allow: (url) => (seen.push(url.href), true),
      fetch: stub.fetch,
      openalexKey: "k-123",
    })
    expect(stub.sent).toEqual(["https://api.openalex.org/works?search=sleep&api_key=k-123"])
    expect(fetched.url.href).toBe("https://api.openalex.org/works?search=sleep")
    expect(seen).toEqual(["https://api.openalex.org/works?search=sleep"])
  })

  test("a redirect that echoes the key back does not put it in the URL the caller sees", async () => {
    const seen: string[] = []
    const sent: string[] = []
    const fetch = (async (input: URL | RequestInfo) => {
      sent.push(String(input))
      if (sent.length === 1)
        return new Response(null, { status: 301, headers: { location: "/works/W1?api_key=k-123" } })
      return new Response('{"id":"W1"}', { headers: { "content-type": "application/json" } })
    }) as typeof globalThis.fetch
    const fetched = await Fetch.get("https://api.openalex.org/works/doi:10.1/x", {
      allow: (url) => (seen.push(url.href), true),
      fetch,
      openalexKey: "k-123",
    })
    expect(sent[1]).toBe("https://api.openalex.org/works/W1?api_key=k-123")
    expect(fetched.url.href).toBe("https://api.openalex.org/works/W1")
    expect(seen.join(" ")).not.toContain("k-123")
  })

  test("no key, a blank key, or another host leaves the URL as it is", async () => {
    const stub = recording()
    const allow = () => true
    await Fetch.get("https://api.openalex.org/works/doi:10.1/x", { allow, fetch: stub.fetch, openalexKey: " " })
    await Fetch.get("https://api.crossref.org/works/10.1/x", { allow, fetch: stub.fetch, openalexKey: "k-123" })
    expect(stub.sent).toEqual(["https://api.openalex.org/works/doi:10.1/x", "https://api.crossref.org/works/10.1/x"])
  })
})
