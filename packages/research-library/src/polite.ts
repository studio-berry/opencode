export * as Polite from "./polite.js"

/**
 * How the library behaves as a guest on other people's servers: it reads each site's robots.txt before fetching
 * from it, and it leaves a gap between requests to the same host. One `Polite` is shared by every add in a process,
 * so the gap holds across calls, not only within one.
 */

/** The name robots.txt rules are matched against. The fetch's user-agent header starts with it. */
export const AGENT = "opencode-research"
/** The gap between two requests to one host when its robots.txt names none. */
export const GAP_MS = 1_000
/**
 * The longest `Crawl-delay` waited for. A site that asks for more is not fetched at all: waiting less than it asks
 * would not honour it, and waiting longer would hold the call past any agent's patience.
 */
export const MAX_GAP_MS = 60_000
/** How long a site's robots.txt is trusted before it is read again. */
export const TTL_MS = 60 * 60 * 1_000
/** How long a robots.txt that could not be read keeps the site closed before it is asked again. */
export const UNREACHABLE_TTL_MS = 60 * 1_000

export interface Rules {
  readonly allow: readonly string[]
  readonly disallow: readonly string[]
  readonly delayMs?: number
}

export type Admitted = { readonly ok: true } | { readonly ok: false; readonly reason: string }

export interface Polite {
  /**
   * Resolves when `url` may be fetched now: its robots.txt allows it and the host's gap has passed. Answers why not
   * when robots.txt disallows it or asks for a longer gap than `MAX_GAP_MS`.
   */
  readonly admit: (url: URL) => Promise<Admitted>
}

export interface Options {
  /**
   * Reads a site's robots.txt, or answers undefined when there is none (then all is allowed). Throws when the site
   * could not be asked or failed to answer (a 5xx or a network error): RFC 9309 then reads it as disallowing all.
   */
  readonly robots: (origin: string) => Promise<string | undefined>
  readonly gapMs?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

export function make(options: Options): Polite {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const rules = new Map<string, { readonly rules: Promise<Rules | "unreachable">; readonly at: number }>()
  // The next moment each host may be asked, claimed before waiting so concurrent requests queue behind each other.
  const next = new Map<string, number>()
  const rulesOf = (origin: string) => {
    const cached = rules.get(origin)
    if (cached !== undefined && now() - cached.at < TTL_MS) return cached.rules
    const read: Promise<Rules | "unreachable"> = options.robots(origin).then(
      (text) => (text === undefined ? { allow: [], disallow: [] } : parse(text, AGENT)),
      () => {
        // Asked again sooner than a robots.txt that was read: the outage may be brief.
        rules.set(origin, { rules: read, at: now() - TTL_MS + UNREACHABLE_TTL_MS })
        return "unreachable" as const
      },
    )
    rules.set(origin, { rules: read, at: now() })
    return read
  }
  return {
    admit: async (url) => {
      const found = await rulesOf(url.origin)
      if (found === "unreachable")
        return {
          ok: false,
          reason: `${url.origin}/robots.txt could not be read, so ${url.href} is not fetched until it can be`,
        }
      if (!allows(found, url.pathname + url.search))
        return { ok: false, reason: `${url.origin}/robots.txt asks that ${url.href} not be fetched` }
      const gap = found.delayMs ?? options.gapMs ?? GAP_MS
      if (gap > MAX_GAP_MS)
        return {
          ok: false,
          reason: `${url.origin}/robots.txt asks for ${gap / 1_000} s between requests, more than the ${MAX_GAP_MS / 1_000} s the library waits`,
        }
      const at = Math.max(now(), next.get(url.host) ?? 0)
      next.set(url.host, at + gap)
      if (at > now()) await sleep(at - now())
      return { ok: true }
    },
  }
}

/** Never refuses and never waits: for tests and for a caller that has its own rules. */
export const none: Polite = { admit: async () => ({ ok: true }) }

/**
 * The rules robots.txt gives `agent`: the group naming it, else the `*` group. Group lines are matched on the
 * product token, case-insensitively, as RFC 9309 says.
 */
export function parse(text: string, agent: string): Rules {
  type Group = { agents: string[]; allow: string[]; disallow: string[]; delayMs?: number }
  const groups: Group[] = []
  let current: Group | undefined
  let inAgents = false
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim()
    const colon = line.indexOf(":")
    if (colon < 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    if (key === "user-agent") {
      if (!inAgents || current === undefined) {
        current = { agents: [], allow: [], disallow: [] }
        groups.push(current)
      }
      current.agents.push(value.toLowerCase())
      inAgents = true
      continue
    }
    inAgents = false
    if (current === undefined) continue
    if (key === "allow" && value !== "") current.allow.push(value)
    if (key === "disallow" && value !== "") current.disallow.push(value)
    if (key === "crawl-delay") {
      const seconds = Number(value)
      if (Number.isFinite(seconds) && seconds >= 0) current.delayMs = seconds * 1_000
    }
  }
  const name = agent.toLowerCase()
  const named = groups.filter((group) => group.agents.some((each) => each !== "*" && name.startsWith(each)))
  const chosen = named.length > 0 ? named : groups.filter((group) => group.agents.includes("*"))
  const delays = chosen.flatMap((group) => (group.delayMs === undefined ? [] : [group.delayMs]))
  return {
    allow: chosen.flatMap((group) => group.allow),
    disallow: chosen.flatMap((group) => group.disallow),
    ...(delays.length === 0 ? {} : { delayMs: Math.max(...delays) }),
  }
}

/** The longest matching rule wins; on a tie, allow wins. `/robots.txt` itself is always allowed. */
export function allows(rules: Rules, path: string): boolean {
  if (path === "/robots.txt") return true
  const longest = (patterns: readonly string[]) =>
    patterns.reduce((best, pattern) => (matches(pattern, path) ? Math.max(best, pattern.length) : best), -1)
  const allowed = longest(rules.allow)
  const disallowed = longest(rules.disallow)
  return disallowed < 0 || allowed >= disallowed
}

function matches(pattern: string, path: string) {
  const anchored = pattern.endsWith("$")
  const body = anchored ? pattern.slice(0, -1) : pattern
  const source = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(decodeSafely(path))
}

function decodeSafely(path: string) {
  try {
    return decodeURI(path)
  } catch {
    return path
  }
}

/**
 * The library's guest rules for the open web: each site's robots.txt is read from the site itself, once an hour, and
 * only after the page it guards was allowed, so reading it reaches no host the caller had not already allowed.
 */
export function web(fetchImpl?: typeof fetch): Polite {
  return make({
    robots: async (origin) => {
      const { Fetch } = await import("./fetch.js")
      const fetched = await Fetch.get(`${origin}/robots.txt`, {
        allow: (url) => url.host === new URL(origin).host,
        maxBytes: 512 * 1024,
        maxRedirects: 2,
        timeoutMs: 10_000,
        ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
      }).catch((error: unknown) => {
        // RFC 9309: a server error or a request that failed outright means the rules are unreachable, and all is
        // disallowed. A 4xx, or a robots.txt this fetch will not follow (another host, too many redirects, too
        // large), means there are none to read: all is allowed.
        if (!(error instanceof Fetch.FetchError)) throw error
        if (error.code === "status" && (error.status === undefined || error.status >= 500)) throw error
        return undefined
      })
      if (fetched === undefined || !fetched.mediaType.startsWith("text/")) return undefined
      return new TextDecoder().decode(fetched.bytes)
    },
  })
}

/** One set of guest rules per process, so the gap between requests to a host holds across adds. */
export const shared: Polite = web()
