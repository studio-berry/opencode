export * as Fetch from "./fetch.js"

import { Pinned } from "./pinned.js"
import type { Polite } from "./polite.js"

export interface Options {
  /** Asked before every request, the first and each redirect, so a redirect cannot reach a URL the caller would refuse. */
  readonly allow: (url: URL) => boolean | Promise<boolean>
  readonly fetch?: typeof fetch
  /** The most bytes a body may have. A longer one is cancelled and refused, never buffered whole. */
  readonly maxBytes?: number
  readonly maxRedirects?: number
  readonly timeoutMs?: number
  /** Asked after `allow` before every request, redirects included: robots.txt and the gap between requests to a host. */
  readonly polite?: Polite.Polite
  /**
   * Looks at the first bytes of the body (up to `PEEK_BYTES`) and the declared media type, and answers whether the
   * rest is wanted. An unwanted body is cancelled there, so a large file that is not what was sought is never pulled.
   */
  readonly accept?: (mediaType: string, head: Uint8Array) => boolean
  /** OpenAlex's API key; `OPENALEX_API_KEY` when absent. Without one OpenAlex allows $0.10 of requests a day. */
  readonly openalexKey?: string
  /** Semantic Scholar's API key; `S2_API_KEY` (or `SEMANTIC_SCHOLAR_API_KEY`) when absent. Without one it shares an unkeyed pool. */
  readonly semanticScholarKey?: string
  /**
   * How many times a 429 or 503 is asked again, each after the wait the server names or, when it names none, a
   * doubling wait with jitter. 1 by default; a scholarly API, which rate-limits by design, is given `API_RETRIES`.
   * The waits together never pass `MAX_RETRY_MS`.
   */
  readonly retries?: number
}

/** The retries a call to a rate-limited scholarly API gets (Crossref, Semantic Scholar). */
export const API_RETRIES = 3

export interface Fetched {
  /** The URL that answered, after redirects. */
  readonly url: URL
  readonly mediaType: string
  readonly bytes: Uint8Array
}

export class FetchError extends Error {
  constructor(
    readonly code: "refused" | "robots" | "unwanted" | "too-large" | "too-many-redirects" | "status" | "scheme",
    message: string,
    /** The HTTP status, for a `status` error. */
    readonly status?: number,
  ) {
    super(message)
    this.name = "FetchError"
  }
}

export const MAX_BYTES = 50 * 1024 * 1024
export const MAX_REDIRECTS = 5
export const PEEK_BYTES = 1024
/** The longest `Retry-After` waited for once, on a 429 or 503. A server asking for longer is answered with its error. */
export const MAX_RETRY_MS = 30_000

/** GETs `url`, following at most `maxRedirects` redirects itself so each hop is asked for, and caps the body. */
export async function get(url: string | URL, options: Options): Promise<Fetched> {
  const retries = options.retries ?? 1
  const follow = async (current: URL, hops: number, attempt = 0, waited = 0): Promise<Fetched> => {
    if (current.protocol !== "http:" && current.protocol !== "https:")
      throw new FetchError("scheme", `only http and https URLs are fetched, not ${current.protocol}`)
    if (!(await options.allow(current))) throw new FetchError("refused", `fetching ${current.href} is not allowed`)
    const admitted = await options.polite?.admit(current)
    if (admitted !== undefined && !admitted.ok) throw new FetchError("robots", admitted.reason)
    // The time limit runs from when the request is sent, not from while it waited its turn at the host.
    const signal = AbortSignal.timeout(options.timeoutMs ?? 20_000)
    // Inside `Pinned.run`, the request goes only to the address checked for it, unless a proxy serves its host.
    const response = await (Pinned.current(current) ?? options.fetch ?? fetch)(
      keyed(current, options.openalexKey ?? process.env.OPENALEX_API_KEY),
      {
        redirect: "manual",
        signal,
        headers: {
          "user-agent": "opencode-research/1",
          ...headerKey(
            current,
            options.semanticScholarKey ?? process.env.S2_API_KEY ?? process.env.SEMANTIC_SCHOLAR_API_KEY,
          ),
        },
      },
    )
    // A server that is busy or rate-limiting is asked again, after the wait it names, while the waits fit the cap.
    if ((response.status === 429 || response.status === 503) && attempt < retries) {
      const wait = retryAfter(response.headers.get("retry-after"), attempt)
      if (wait !== undefined && waited + wait <= MAX_RETRY_MS) {
        await response.body?.cancel()
        await new Promise((resolve) => setTimeout(resolve, wait))
        return follow(current, hops, attempt + 1, waited + wait)
      }
    }
    const location = response.headers.get("location")
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel()
      if (hops >= (options.maxRedirects ?? MAX_REDIRECTS))
        throw new FetchError(
          "too-many-redirects",
          `${url} redirected more than ${options.maxRedirects ?? MAX_REDIRECTS} times`,
        )
      // A redirect may echo the query it was sent, key and all: the key is taken off before the URL is kept anywhere.
      return follow(unkeyed(new URL(location, current)), hops + 1)
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new FetchError("status", `fetching ${current.href} returned ${response.status}`, response.status)
    }
    const mediaType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
    const accept = options.accept === undefined ? undefined : (head: Uint8Array) => options.accept!(mediaType, head)
    return { url: current, mediaType, bytes: await capped(response, options.maxBytes ?? MAX_BYTES, current, accept) }
  }
  return follow(new URL(url), 0)
}

/**
 * The URL sent for `url`: an OpenAlex request carries the API key, if there is one. Only the sent request has it: rules,
 * robots, errors and the returned `url` see the URL without it, so the key never reaches a receipt or an export.
 */
function keyed(url: URL, key: string | undefined) {
  if (key === undefined || key.trim() === "" || url.hostname !== "api.openalex.org") return url
  const sent = new URL(url)
  sent.searchParams.set("api_key", key.trim())
  return sent
}

/**
 * The header a Semantic Scholar request carries its API key in, if there is one. A header, never the URL, so the key
 * never reaches a rule, a receipt or an export; and only to api.semanticscholar.org, so no redirect elsewhere sees it.
 */
function headerKey(url: URL, key: string | undefined): Record<string, string> {
  if (key === undefined || key.trim() === "" || url.hostname !== "api.semanticscholar.org") return {}
  return { "x-api-key": key.trim() }
}

/** `url` without an `api_key`, so a key a server echoed in a redirect never reaches a rule, an error or a receipt. */
function unkeyed(url: URL) {
  if (!url.searchParams.has("api_key")) return url
  const clean = new URL(url)
  clean.searchParams.delete("api_key")
  return clean
}

/**
 * A `Retry-After` header in milliseconds: seconds, or an HTTP date. Absent, 2 s doubling with each attempt, with up to
 * a quarter more at random, so processes refused together do not all ask again at the same moment.
 */
function retryAfter(header: string | null, attempt: number) {
  if (header === null) return Math.round(2_000 * 2 ** attempt * (1 + Math.random() / 4))
  const seconds = Number(header)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now())
}

async function capped(
  response: Response,
  maxBytes: number,
  url: URL,
  accept: ((head: Uint8Array) => boolean) | undefined,
) {
  const declared = Number(response.headers.get("content-length"))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel()
    throw new FetchError("too-large", `${url.href} is ${declared} bytes; the limit is ${maxBytes}`)
  }
  if (response.body === null) return new Uint8Array()
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  let peeked = accept === undefined
  const refuse = async () => {
    await reader.cancel()
    throw new FetchError("unwanted", `${url.href} is not what was looked for, so the rest of it was not fetched`)
  }
  // A server may send more than it declared, so the limit is enforced on what arrives.
  let total = 0
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    total += read.value.length
    if (total > maxBytes) {
      await reader.cancel()
      throw new FetchError("too-large", `${url.href} sent more than ${maxBytes} bytes`)
    }
    chunks.push(read.value)
    if (!peeked && total >= PEEK_BYTES) {
      peeked = true
      if (!accept!(Buffer.concat(chunks).subarray(0, PEEK_BYTES))) await refuse()
    }
  }
  if (!peeked && !accept!(Buffer.concat(chunks))) await refuse()
  // A copy of its own: Buffer.concat may hand back a view into a shared pool, which pdf.js cannot read.
  return new Uint8Array(Buffer.concat(chunks))
}
