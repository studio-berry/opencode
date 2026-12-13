import { randomBytes } from "node:crypto"
import { isIP } from "node:net"

/**
 * What a library fetch the program worked out carries in its permission request's metadata: an index's API, a DOI's
 * resolution, the PDF a landing page links to, a redirect, never a URL a model typed. An unattended run allows these
 * (unattended.ts). The token is made fresh in each process, so neither a model nor a plugin that did not import it can
 * claim the gate.
 */
export const GATE = { gate: `library:${randomBytes(12).toString("hex")}` } as const

/**
 * A host that names this machine or a private network: loopback, link-local (cloud metadata), private ranges, unique
 * local IPv6, and names that resolve only locally. Names are not resolved, so a public name that resolves to a private
 * address is not caught here.
 */
export function local(href: string): boolean {
  const host = hostnameOf(href)
  if (host === undefined) return true
  if (host === "" || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true
  if (host.endsWith(".internal") || (!host.includes(".") && isIP(host) === 0)) return true
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number) as [number, number]
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    )
  }
  if (isIP(host) === 6) {
    // An IPv4-mapped or -compatible address, or NAT64's, which URL writes in hex: ::ffff:7f00:1 is 127.0.0.1.
    const embedded = host.match(/^(?:::ffff:|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (embedded) {
      const [high, low] = [parseInt(embedded[1]!, 16), parseInt(embedded[2]!, 16)]
      return local(`http://${high >> 8}.${high & 255}.${low >> 8}.${low & 255}/`)
    }
    return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host)
  }
  return false
}

/** A URL's host name, lower case, without brackets or a trailing dot; undefined when it is no URL. */
export function hostnameOf(href: string) {
  try {
    return new URL(href).hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, "")
      .replace(/\.$/, "")
  } catch {
    return undefined
  }
}
