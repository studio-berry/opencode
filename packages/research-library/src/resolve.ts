export * as Resolve from "./resolve.js"

/**
 * Where a paper's full text is, read from the pages papers are published on. A landing page names its PDF in its
 * citation tags on most journal platforms (OJS, Highwire, Atypon, Silverchair), arXiv, bioRxiv and most institutional
 * repositories (DSpace, EPrints); where a page does not, the platform's own URL pattern or API is used.
 */

export interface Candidate {
  readonly url: URL
  /** How the URL was found, for the add's notes. */
  readonly how: string
}

/** The most candidates tried for one work, so a page full of PDF links cannot turn one add into a crawl. */
export const MAX_CANDIDATES = 4

/** The PDFs a landing page points to, best first: its citation tags, then its links, then its platform's pattern. */
export function candidates(html: string, base: URL): Candidate[] {
  const found: Candidate[] = []
  const push = (href: string | undefined, how: string) => {
    if (href === undefined || href.trim() === "") return
    const url = absolute(href, base)
    if (url === undefined || found.some((each) => each.url.href === url.href)) return
    found.push({ url, how })
  }
  for (const tag of metaTags(html, ["citation_pdf_url", "eprints.document_url", "bepress_citation_pdf_url"]))
    push(tag, "the page's citation_pdf_url tag")
  for (const link of tags(html, "link")) {
    const rel = attribute(link, "rel")?.toLowerCase() ?? ""
    if (/\balternate\b/.test(rel) && attribute(link, "type")?.toLowerCase() === "application/pdf")
      push(attribute(link, "href"), "the page's PDF alternate link")
  }
  for (const pattern of platform(base)) push(pattern.url.href, pattern.how)
  const scholarly = describesWork(html)
  for (const anchor of anchors(html)) {
    // OJS lists each galley as a link to its viewer; the viewer's download URL is the PDF itself.
    const galley = /\/article\/view\/([^/?#]+)\/([^/?#]+)/.exec(anchor.href)
    if (galley !== null && /\bpdf\b/i.test(anchor.text + " " + anchor.className)) {
      push(anchor.href.replace("/article/view/", "/article/download/"), "the page's PDF galley link")
      continue
    }
    // A link that says it is the PDF is taken on any page. A bare link to a `.pdf` file is taken only on a page that
    // describes a work in its tags: elsewhere (an encyclopedia article, a blog post) it is a reference or an
    // attachment, not the page's own full text.
    if (/^\s*(download\s+)?(full[\s-]?text\s+)?pdf\b/i.test(anchor.text)) push(anchor.href, "a PDF link on the page")
    else if (scholarly && /\.pdf(\?|#|$)/i.test(anchor.href)) push(anchor.href, "a PDF link on the page")
  }
  return found.slice(0, MAX_CANDIDATES)
}

/** The PDF a platform serves for a page, known from its URL alone. */
export function platform(url: URL): Candidate[] {
  const host = url.hostname.replace(/^www\./, "")
  if (host === "arxiv.org" || host === "export.arxiv.org") {
    const id = /^\/(?:abs|html)\/(.+?)\/?$/.exec(url.pathname)?.[1]
    if (id !== undefined)
      return [{ url: new URL(`https://arxiv.org/pdf/${id}`), how: "arXiv's PDF for the abstract page" }]
  }
  if (host === "biorxiv.org" || host === "medrxiv.org") {
    const path = /^(\/content\/10\.1101\/[^?#]+?)(\.full|\.abstract)?\/?$/.exec(url.pathname)?.[1]
    if (path !== undefined)
      return [{ url: new URL(`https://www.${host}${path}.full.pdf`), how: `${host}'s full-text PDF for the page` }]
  }
  // An OJS article viewer: /index.php/{journal}/article/view/{article}/{galley}.
  const galley = /^(.*\/article)\/view\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname)
  if (galley !== null)
    return [
      { url: new URL(`${galley[1]}/download/${galley[2]}/${galley[3]}`, url), how: "the OJS galley's download URL" },
    ]
  return []
}

/** A preprint server's page whose PDF and DOI are known from its URL alone, so the page itself need not be fetched. */
export interface Direct {
  readonly pdf: URL
  readonly doi: string
  /** The arXiv identifier, without its version, when the page is arXiv's. */
  readonly arxiv?: string
}

/** The PDF and DOI of an arXiv, bioRxiv or medRxiv page, from its URL. */
export function direct(url: URL): Direct | undefined {
  const host = url.hostname.replace(/^www\./, "")
  if (host === "arxiv.org" || host === "export.arxiv.org") {
    const id = /^\/(?:abs|html|pdf)\/(.+?)(?:\.pdf)?\/?$/.exec(url.pathname)?.[1]
    if (id === undefined) return undefined
    const bare = id.replace(/v\d+$/, "")
    return { pdf: new URL(`https://arxiv.org/pdf/${id}`), doi: `10.48550/arXiv.${bare}`, arxiv: bare }
  }
  if (host === "biorxiv.org" || host === "medrxiv.org") {
    const path = /^\/content\/(10\.1101\/[^?#]+?)(\.full(?:\.pdf)?|\.abstract)?\/?$/.exec(url.pathname)?.[1]
    if (path === undefined) return undefined
    return {
      pdf: new URL(`https://www.${host}/content/${path}.full.pdf`),
      doi: path.replace(/v\d+$/, ""),
    }
  }
  return undefined
}

/** The DOI a URL names: a doi.org link, or a preprint server's page. */
export function doiOf(url: URL): string | undefined {
  if (/^(dx\.)?doi\.org$/.test(url.hostname)) return decodeURIComponent(url.pathname.slice(1)) || undefined
  return direct(url)?.doi
}

/** The archive.org item a URL names, for its metadata API. */
export function archiveItem(url: URL): string | undefined {
  if (url.hostname.replace(/^www\./, "") !== "archive.org") return undefined
  return /^\/(?:details|download|stream)\/([^/?#]+)/.exec(url.pathname)?.[1]
}

/**
 * The PDF of an archive.org item, from its metadata API's file list: the OCRed "Text PDF" when the scan has one,
 * else an original PDF.
 */
export function archivePdf(item: string, metadata: string): Candidate | undefined {
  const parsed = safeJson(metadata) as { files?: { name?: string; format?: string; source?: string }[] } | undefined
  const files = (parsed?.files ?? []).filter((file) => typeof file.name === "string" && /\.pdf$/i.test(file.name))
  const best =
    files.find((file) => file.format === "Text PDF") ?? files.find((file) => file.source === "original") ?? files.at(0)
  if (best?.name === undefined) return undefined
  const path = best.name.split("/").map(encodeURIComponent).join("/")
  return {
    url: new URL(`https://archive.org/download/${encodeURIComponent(item)}/${path}`),
    how: best.format === "Text PDF" ? "archive.org's OCRed PDF of the scan" : "the PDF in the archive.org item",
  }
}

export const OPENALEX = "https://api.openalex.org/works/"

/** OpenAlex's open-access copies of a work: its best PDF first, then any other location's PDF, then landing pages. */
export function openAlexLocations(response: string): Candidate[] {
  type Location = { pdf_url?: string | null; landing_page_url?: string | null; is_oa?: boolean }
  const work = safeJson(response) as
    | { best_oa_location?: Location | null; locations?: Location[]; open_access?: { oa_url?: string | null } }
    | undefined
  if (work === undefined) return []
  const found: Candidate[] = []
  const push = (href: string | null | undefined, how: string) => {
    if (typeof href !== "string") return
    const url = absolute(href)
    if (url !== undefined && !found.some((each) => each.url.href === url.href)) found.push({ url, how })
  }
  push(work.best_oa_location?.pdf_url, "OpenAlex's best open-access PDF")
  for (const location of work.locations ?? [])
    if (location.is_oa) push(location.pdf_url, "an open-access PDF OpenAlex lists")
  push(work.open_access?.oa_url, "OpenAlex's open-access URL")
  push(work.best_oa_location?.landing_page_url, "OpenAlex's best open-access page")
  return found.slice(0, MAX_CANDIDATES)
}

/**
 * Whether a URL promises a PDF: its path ends in `.pdf`. Such a URL answered with anything else (a maintenance page, a
 * sign-in page, a soft error page) has not given the work, however the answer reads (#154).
 */
export function promisesPdf(url: URL) {
  return /\.pdf$/i.test(url.pathname)
}

/** Whether `bytes` are a PDF, whatever the server called them. */
export function isPdf(bytes: Uint8Array) {
  // A PDF's header is within its first 1024 bytes.
  return new TextDecoder("latin1").decode(bytes.subarray(0, 1024)).includes("%PDF-")
}

function absolute(href: string, base?: URL) {
  try {
    const url = new URL(decodeEntities(href.trim()), base)
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether a page describes a scholarly work in its tags (Highwire `citation_`, Dublin Core, PRISM, EPrints, bepress),
 * as the landing pages of journals and repositories do.
 */
function describesWork(html: string) {
  return tags(html, "meta").some((tag) =>
    /^(?:citation_|dc\.|dcterms\.|prism\.|eprints\.|bepress_citation_)/i.test(
      attribute(tag, "name") ?? attribute(tag, "property") ?? "",
    ),
  )
}

function metaTags(html: string, names: readonly string[]) {
  return tags(html, "meta").flatMap((tag) => {
    const name = (attribute(tag, "name") ?? attribute(tag, "property"))?.toLowerCase()
    const content = attribute(tag, "content")
    return name !== undefined && names.includes(name) && content !== undefined ? [content] : []
  })
}

function tags(html: string, name: string) {
  return [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, "gi"))].map((match) => match[0])
}

function anchors(html: string) {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].flatMap((match) => {
    const href = attribute(match[1]!, "href")
    if (href === undefined) return []
    return [
      {
        href,
        className: attribute(match[1]!, "class") ?? "",
        text: match[2]!
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .trim(),
      },
    ]
  })
}

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag)
  return match ? (match[2] ?? match[3] ?? match[4]) : undefined
}

/**
 * The ampersand entities an `href` may hold, decoded in one pass: `&amp;#38;` is the text `&#38;`, never `&`, so a
 * second pass over the first one's output would decode one level too many.
 */
function decodeEntities(value: string) {
  return value.replace(/&(?:amp|#0*38|#x0*26);/gi, "&")
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
