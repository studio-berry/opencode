import { afterEach, describe, expect, test } from "bun:test"
import { Pinned } from "../src/pinned.js"

const PROXIES = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
]
const saved = Object.fromEntries(PROXIES.map((name) => [name, process.env[name]]))
const network = { ...Pinned.network }
const LOCAL = (address: string) => address.startsWith("127.") || address === "::1" || address.startsWith("10.")
const guard: Pinned.Guard = { refuse: LOCAL }

function noProxy() {
  for (const name of PROXIES) delete process.env[name]
}

afterEach(() => {
  Object.assign(Pinned.network, network)
  for (const name of PROXIES)
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
})

describe("Pinned", () => {
  test("leaves fetches alone outside run", () => {
    expect(Pinned.current()).toBeUndefined()
  })

  test("connects to the address it checked, with the URL's host name in the Host header", async () => {
    noProxy()
    using server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) =>
        Response.json(
          { host: request.headers.get("host"), method: request.method, accept: request.headers.get("accept") },
          { headers: { "x-paper": "one", "set-cookie": "a=1" } },
        ),
    })
    const lookups: string[] = []
    Pinned.network.lookup = async (hostname) => (lookups.push(hostname), ["127.0.0.1"])
    // Only this test's server is allowed to be local.
    const response = await Pinned.run({ refuse: () => false }, async () =>
      Pinned.current()!(`http://papers.test:${server.port}/paper`, { headers: { accept: "application/json" } }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("x-paper")).toBe("one")
    expect(await response.json()).toEqual({
      host: `papers.test:${server.port}`,
      method: "GET",
      accept: "application/json",
    })
    expect(lookups).toEqual(["papers.test"])
  })

  test("refuses a name when any address it resolves to is refused, before connecting", async () => {
    noProxy()
    const connected: string[] = []
    Pinned.network.lookup = async () => ["93.184.216.34", "127.0.0.1"]
    Pinned.network.connect = async (_url, _init, address) => (connected.push(address), new Response("ok"))
    const error = await Pinned.run(guard, async () => Pinned.current()!("https://papers.example/x")).catch((e) => e)
    expect(error).toBeInstanceOf(Pinned.PinnedError)
    expect(String(error)).toContain("127.0.0.1")
    expect(connected).toEqual([])
  })

  test("refuses a name that does not resolve, and a literal local address without resolving it", async () => {
    noProxy()
    const lookups: string[] = []
    Pinned.network.lookup = async (hostname) => (lookups.push(hostname), [])
    Pinned.network.connect = async () => new Response("ok")
    for (const href of ["https://nowhere.example/x", "http://127.0.0.1:8080/admin", "http://[::1]/admin"]) {
      const error = await Pinned.run(guard, async () => Pinned.current()!(href)).catch((e) => e)
      expect(error).toBeInstanceOf(Pinned.PinnedError)
    }
    expect(lookups).toEqual(["nowhere.example"])
  })

  test("never resolves again, so a name that rebinds to a local address after the check is not reached", async () => {
    noProxy()
    const answers = [["93.184.216.34"], ["127.0.0.1"]]
    let lookups = 0
    Pinned.network.lookup = async () => answers[Math.min(lookups++, 1)]!
    const connected: string[] = []
    Pinned.network.connect = async (_url, _init, address) => (connected.push(address), new Response("ok"))
    const response = await Pinned.run(guard, async () => Pinned.current()!("https://papers.rebind.example/x"))
    expect(await response.text()).toBe("ok")
    expect(lookups).toBe(1)
    expect(connected).toEqual(["93.184.216.34"])
    // A second fetch checks again, and now refuses.
    const error = await Pinned.run(guard, async () => Pinned.current()!("https://papers.rebind.example/y")).catch(
      (e) => e,
    )
    expect(error).toBeInstanceOf(Pinned.PinnedError)
    expect(connected).toEqual(["93.184.216.34"])
  })

  test("tries the next checked address when one does not connect", async () => {
    noProxy()
    Pinned.network.lookup = async () => ["2001:db8::1", "93.184.216.34"]
    const tried: string[] = []
    Pinned.network.connect = async (_url, _init, address) => {
      tried.push(address)
      if (address === "2001:db8::1") throw new Error("ENETUNREACH")
      return new Response("ok")
    }
    const response = await Pinned.run(guard, async () => Pinned.current()!("https://papers.example/x"))
    expect(await response.text()).toBe("ok")
    expect(tried).toEqual(["2001:db8::1", "93.184.216.34"])
  })

  test("steps aside where a proxy resolves names", async () => {
    noProxy()
    process.env.HTTPS_PROXY = "http://proxy.example:3128"
    expect(await Pinned.run(guard, async () => Pinned.current())).toBeUndefined()
    expect(await Pinned.run(guard, async () => Pinned.current(new URL("https://papers.example/x")))).toBeUndefined()
    expect(Pinned.rebindingOff()).toBe(true)
  })

  test("still pins a host NO_PROXY sends direct, and refuses one that rebinds to a local address", async () => {
    noProxy()
    process.env.HTTPS_PROXY = "http://proxy.example:3128"
    process.env.NO_PROXY = "localhost, .papers.example,repo.example:8443"
    const answers = [["93.184.216.34"], ["127.0.0.1"]]
    let lookups = 0
    Pinned.network.lookup = async () => answers[Math.min(lookups++, 1)]!
    const connected: string[] = []
    Pinned.network.connect = async (_url, _init, address) => (connected.push(address), new Response("ok"))
    const response = await Pinned.run(guard, async () =>
      Pinned.current(new URL("https://www.papers.example/x"))!("https://www.papers.example/x"),
    )
    expect(await response.text()).toBe("ok")
    expect(connected).toEqual(["93.184.216.34"])
    const error = await Pinned.run(guard, async () =>
      Pinned.current(new URL("https://papers.example/y"))!("https://papers.example/y"),
    ).catch((e) => e)
    expect(error).toBeInstanceOf(Pinned.PinnedError)
    expect(connected).toEqual(["93.184.216.34"])
    // Some hosts still go through the proxy, so the run says rebinding protection is off for them.
    expect(Pinned.rebindingOff()).toBe(true)
    process.env.NO_PROXY = "*"
    expect(Pinned.rebindingOff()).toBe(false)
  })

  test("reads NO_PROXY as curl does: hosts, domains, ports and IPv6", () => {
    noProxy()
    process.env.HTTPS_PROXY = "http://proxy.example:3128"
    process.env.no_proxy = "example.org, *.arxiv.org ,repo.example:8443,[::1]:80, 10.0.0.5"
    const direct = (href: string) => Pinned.bypassed(new URL(href))
    expect(direct("https://example.org/a")).toBe(true)
    expect(direct("https://papers.example.org/a")).toBe(true)
    expect(direct("https://notexample.org/a")).toBe(false)
    expect(direct("https://export.arxiv.org/a")).toBe(true)
    expect(direct("https://arxiv.org/a")).toBe(true)
    expect(direct("https://repo.example:8443/a")).toBe(true)
    expect(direct("https://repo.example/a")).toBe(false)
    expect(direct("http://[::1]/a")).toBe(true)
    expect(direct("http://10.0.0.5/a")).toBe(true)
    expect(direct("http://110.0.0.5/a")).toBe(false)
    expect(Pinned.viaProxy(new URL("https://api.crossref.org/works"))).toBe(true)
    delete process.env.HTTPS_PROXY
    expect(Pinned.viaProxy(new URL("https://api.crossref.org/works"))).toBe(false)
    expect(Pinned.rebindingOff()).toBe(false)
  })
})
