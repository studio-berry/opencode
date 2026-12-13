export * as Render from "./render.js"

/**
 * Renders a page that only shows its content after JavaScript runs, so its citation tags and PDF links can be read.
 * The browser runs inside the library: what it renders is stored and searched like any other copy, and never goes
 * to the model whole.
 */

export interface Rendered {
  /** The URL the page ended on. */
  readonly url: URL
  readonly html: string
}

/**
 * Renders `url` and answers its HTML after scripts ran. Every request the page makes, its own and each script's,
 * image's or frame's, is asked of `allow` first and aborted when refused.
 */
export type Renderer = (url: URL, allow: (url: URL) => boolean | Promise<boolean>) => Promise<Rendered>

export class RenderError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RenderError"
  }
}

/** Requests a rendered page has no use for. Skipping them keeps a render fast and quiet. */
const SKIPPED = new Set(["image", "media", "font", "stylesheet"])

const TIMEOUT_MS = 30_000

/** How long the shared browser stays open after its last render, so a run of renders starts it once. */
export const IDLE_MS = 60_000

/**
 * A headless Chromium driven by playwright-core. It uses a Chromium playwright installed, else the system's Chrome
 * or Edge; with none of them it refuses, and the page is stored as it was served. One browser is shared by every
 * render in the process, each in a context of its own, and closed once it has been idle `IDLE_MS`.
 */
export const chromium: Renderer = async (url, allow) => {
  if (!(await allow(url))) throw new RenderError(`rendering ${url.href} is not allowed`)
  const browser = await shared.acquire()
  try {
    const context = await browser.newContext({ userAgent: "opencode-research/1 (rendering)", javaScriptEnabled: true })
    try {
      const page = await context.newPage()
      await page.route("**/*", async (route) => {
        const request = route.request()
        if (SKIPPED.has(request.resourceType())) return route.abort()
        const target = new URL(request.url())
        if (target.protocol !== "http:" && target.protocol !== "https:") return route.abort()
        return (await Promise.resolve(allow(target)).catch(() => false)) ? route.continue() : route.abort()
      })
      const response = await page.goto(url.href, { waitUntil: "networkidle", timeout: TIMEOUT_MS })
      if (response !== null && !response.ok())
        throw new RenderError(`rendering ${url.href} returned ${response.status()}`)
      return { url: new URL(page.url()), html: await page.content() }
    } finally {
      await context.close().catch(() => undefined)
    }
  } finally {
    shared.release()
  }
}

type Browser = Awaited<ReturnType<Chromium["launch"]>>

const shared = (() => {
  let browser: Promise<Browser> | undefined
  let using = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    acquire: async () => {
      using += 1
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      const current = browser
      if (current !== undefined) {
        const open = await current.then(
          (each) => (each.isConnected() ? each : undefined),
          () => undefined,
        )
        if (open !== undefined) return open
      }
      // A specifier the bundler can't see: the SDK bundles core, and playwright-core's optional chromium-bidi breaks it.
      const started = (import(PLAYWRIGHT) as Promise<typeof import("playwright-core")>)
        .catch(() => {
          throw new RenderError("playwright-core is not installed, so pages that need JavaScript cannot be rendered")
        })
        .then(({ chromium }) => launch(chromium))
      browser = started
      return started.catch((error: unknown) => {
        if (browser === started) browser = undefined
        using -= 1
        throw error
      })
    },
    release: () => {
      using = Math.max(0, using - 1)
      if (using > 0 || browser === undefined) return
      const closing = browser
      timer = setTimeout(() => {
        if (using > 0 || browser !== closing) return
        browser = undefined
        void closing.then((each) => each.close()).catch(() => undefined)
      }, IDLE_MS)
      // An idle browser never keeps the process alive.
      timer.unref?.()
    },
  }
})()

const PLAYWRIGHT: string = "playwright-core"

type Chromium = typeof import("playwright-core").chromium

async function launch(chromium: Chromium) {
  const tried: string[] = []
  for (const channel of [undefined, "chrome", "msedge"] as const) {
    try {
      return await chromium.launch({ headless: true, ...(channel === undefined ? {} : { channel }) })
    } catch (error) {
      tried.push(
        `${channel ?? "playwright's chromium"}: ${error instanceof Error ? error.message.split("\n")[0] : error}`,
      )
    }
  }
  throw new RenderError(`no browser could be started to render the page (${tried.join("; ")})`)
}

/**
 * Whether a served page is likely an empty shell its scripts fill in: almost no visible text, or a notice that
 * JavaScript is needed.
 */
export function needsScripts(html: string) {
  if (/<noscript\b[^>]*>[\s\S]*?(enable|requires?|turn on)[\s\S]*?javascript/i.test(html)) return true
  const visible = html
    .replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
  return visible.length < 400
}
