export * as Pinned from "./pinned.js"

import { AsyncLocalStorage } from "node:async_hooks"
import dns from "node:dns/promises"
import http from "node:http"
import https from "node:https"
import { isIP, type LookupFunction } from "node:net"
import { Readable } from "node:stream"

/**
 * Fetches that connect only to the address they checked. Inside `run`, every `Fetch.get` resolves the host itself,
 * refuses it when any address it resolves to is one `refuse` names (this machine, a private network), and then connects
 * to an address it checked (the first that answers), never resolving again. So a name that answers with a public address for the check
 * and a private one for the connection (DNS rebinding) never reaches the private one.
 *
 * The connection is made with node:http(s), which ignores proxy settings. Where a proxy is set (`HTTPS_PROXY`,
 * `HTTP_PROXY`, `ALL_PROXY`), the proxy resolves names, so a fetch to a host the proxy serves is left to the ordinary
 * `fetch` and the caller's own check before the request is all there is (`rebindingOff`). A host `NO_PROXY` names goes
 * direct, so it is pinned as without a proxy.
 */

export interface Guard {
  /** True for an address that must not be reached. */
  readonly refuse: (address: string) => boolean
}

export class PinnedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PinnedError"
  }
}

/** How fetches resolve and connect: replaced in tests, which have no network. */
export const network = {
  lookup: async (hostname: string): Promise<readonly string[]> =>
    (await dns.lookup(hostname, { all: true, verbatim: true })).map((item) => item.address),
  /** Sends `init` to `url`'s host at `address`, with `url`'s own host name in the Host header and for TLS. */
  connect: (url: URL, init: RequestInit | undefined, address: string): Promise<Response> =>
    new Promise((resolve, reject) => {
      const family = isIP(address) === 6 ? 6 : 4
      const request = (url.protocol === "https:" ? https : http).request(
        url,
        {
          method: init?.method ?? "GET",
          // Bodies are read as sent, so ask for them uncompressed unless the caller asked otherwise.
          headers: { "accept-encoding": "identity", ...Object.fromEntries(new Headers(init?.headers).entries()) },
          signal: init?.signal ?? undefined,
          // The one address that was checked, whatever the name resolves to now.
          lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) =>
            options?.all
              ? callback(null, [{ address, family }])
              : callback(null, address, family)) as unknown as LookupFunction,
        },
        (response) => {
          const headers = new Headers()
          for (const [name, value] of Object.entries(response.headers))
            if (value !== undefined) for (const each of [value].flat()) headers.append(name, each)
          const status = response.statusCode ?? 502
          if (status < 200 || status > 599) {
            response.destroy()
            return reject(new PinnedError(`${url.host} answered with status ${status}`))
          }
          const body = status === 204 || status === 304 ? null : (Readable.toWeb(response) as unknown as ReadableStream)
          resolve(new Response(body, { status, statusText: response.statusMessage, headers }))
        },
      )
      request.on("error", reject)
      request.end()
    }),
}

const guarded = new AsyncLocalStorage<Guard>()

const env = (...names: string[]) => names.map((name) => process.env[name] ?? "").find((value) => value.trim() !== "")

/** True when a proxy variable is set, so hosts `NO_PROXY` does not name go through the proxy. */
export const proxied = () =>
  env("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy") !== undefined

/**
 * True when `NO_PROXY` (or `no_proxy`) sends `url` direct: `*`, the host itself, or a domain it is in (`example.org`,
 * `.example.org` and `*.example.org` all name `papers.example.org`), optionally with the URL's port. A CIDR range is not
 * read, so an address in one is treated as proxied: it goes unpinned, as every host did before.
 */
export function bypassed(url: URL) {
  // Bun reads a nonempty lowercase `no_proxy` first, so routing and this check follow the same list.
  const list = env("no_proxy", "NO_PROXY")
  if (list === undefined) return false
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase()
  const port = url.port || (url.protocol === "https:" ? "443" : "80")
  return entries(list).some((entry) => {
    if (entry === "*") return true
    const { name, port: wanted } = split(entry)
    if (wanted !== undefined && wanted !== port) return false
    const domain = name.replace(/^\*?\./, "").replace(/\.$/, "")
    return host === domain || (isIP(host) === 0 && host.endsWith(`.${domain}`))
  })
}

const entries = (list: string) =>
  list
    .split(/[\s,]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "")

/** A `NO_PROXY` entry's host and port: `host`, `host:443`, `[::1]:443` or a bare IPv6 address. */
function split(entry: string): { readonly name: string; readonly port?: string } {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry)
  if (bracketed) return { name: bracketed[1]!, port: bracketed[2] }
  if (isIP(entry) === 6) return { name: entry }
  const at = entry.lastIndexOf(":")
  return at > 0 && /^\d+$/.test(entry.slice(at + 1))
    ? { name: entry.slice(0, at), port: entry.slice(at + 1) }
    : { name: entry }
}

/** True when a fetch to `url` goes through a proxy, which resolves its name: pinning cannot protect it. */
export const viaProxy = (url: URL) => proxied() && !bypassed(url)

/**
 * True when some fetches skip pinning in this process: a proxy is set and `NO_PROXY` does not send every host direct.
 * An unattended run says so, since DNS rebinding protection is then the proxy's to give.
 */
export const rebindingOff = () => proxied() && !entries(env("no_proxy", "NO_PROXY") ?? "").includes("*")

/** Runs `work` with its fetches pinned to the addresses they checked. */
export function run<T>(guard: Guard, work: () => Promise<T>): Promise<T> {
  return guarded.run(guard, work)
}

/**
 * The fetch `Fetch.get` uses inside `run` for `url`; undefined outside it, and for a URL that goes through a proxy. Called
 * without a URL behind a proxy, it is undefined too, since it cannot tell which hosts go direct.
 */
export function current(url?: URL): typeof fetch | undefined {
  const guard = guarded.getStore()
  if (guard === undefined) return undefined
  if (url === undefined ? proxied() : viaProxy(url)) return undefined
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const hostname = url.hostname.replace(/^\[|\]$/g, "")
    const addresses = isIP(hostname) !== 0 ? [hostname] : await resolve(hostname, init?.signal ?? undefined)
    if (addresses.length === 0) throw new PinnedError(`${url.host} does not resolve`)
    const refused = addresses.find(guard.refuse)
    if (refused !== undefined) throw new PinnedError(`${url.host} resolves to ${refused}, which this run may not reach`)
    // Each checked address in turn, as a browser would when one family is unreachable; never one that was not checked.
    let last: unknown
    for (const address of addresses) {
      try {
        return await network.connect(url, init, address)
      } catch (error) {
        if (init?.signal?.aborted || error instanceof PinnedError) throw error
        last = error
      }
    }
    throw last
  }) as typeof fetch
}

/** How long a name may take to resolve. */
export const LOOKUP_MS = 10_000

/** `network.lookup`, given up after `LOOKUP_MS` or when `signal` aborts. */
function resolve(hostname: string, signal: AbortSignal | undefined) {
  return new Promise<readonly string[]>((done, fail) => {
    const stop = (error: unknown) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", aborted)
      fail(error)
    }
    const aborted = () => stop(signal?.reason ?? new Error("aborted"))
    const timer = setTimeout(() => stop(new PinnedError(`${hostname} did not resolve in time`)), LOOKUP_MS)
    if (signal?.aborted) return aborted()
    signal?.addEventListener("abort", aborted, { once: true })
    network.lookup(hostname).then((addresses) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", aborted)
      done(addresses)
    }, stop)
  })
}
