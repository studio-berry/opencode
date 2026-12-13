/// <reference path="./pdfjs-worker.d.ts" />
/// <reference path="./ocr-assets.d.ts" />
export * as Pdf from "./pdf.js"

import { readFile } from "node:fs/promises"
import jbig2Wasm from "pdfjs-dist/wasm/jbig2.wasm" with { type: "file" }
import openjpegWasm from "pdfjs-dist/wasm/openjpeg.wasm" with { type: "file" }
import type { Block, Placed } from "./extract.js"
import { Ocr } from "./ocr.js"

/**
 * The PDF extractor's id and version as a representation records them. The version names pdf.js too, because a
 * different pdf.js can lay the same bytes out as different text.
 */
export const ID = "research-pdf"
export const PDFJS = "6.4.299"
export const VERSION = `4+pdfjs-${PDFJS}`

export interface Extracted {
  readonly blocks: Block[]
  readonly pages: number
  /** Lines dropped as running headers, footers or page numbers. */
  readonly dropped: number
  /** Pages with no text layer whose text OCR made, and the engine that made it. Absent when OCR did not run. */
  readonly ocr?: { readonly engine: string; readonly pages: readonly number[] }
  /** Pages with no text layer that were not read: there was no OCR engine, or it failed on them. */
  readonly unread?: readonly number[]
  /** Set when OCR was asked for and pages needed it, but no engine could be started. */
  readonly noEngine?: true
}

export interface Options {
  /**
   * Reads the pages that have no text layer: an engine, or a way to start one, called only when the PDF has such a
   * page. Without one, such a page yields no text.
   */
  readonly ocr?: Ocr.Engine | (() => Promise<Ocr.Engine | undefined>)
  /**
   * Reads every page that carries a scan with `ocr`, its text layer or not, and keeps the text layer only where a page
   * has no scan. For measuring OCR on scans that already have a text layer; adding a work never sets it.
   */
  readonly forceOcr?: boolean
}

/** How an OCR engine is named in an extractor version: `tesseract-5.4.0-eng`. */
export function engineName(engine: Ocr.Engine) {
  return `${engine.id}-${engine.version}-${engine.language}`
}

type Box = [number, number, number, number]

interface Line {
  text: string
  readonly page: number
  readonly size: number
  box: Box
  /** Read by OCR from the page's scan, not taken from a text layer. */
  readonly ocr?: true
}

/** A page's lines, and its height and bottom edge in the units of the lines' boxes (the bottom need not be y = 0). */
interface Page {
  lines: Line[]
  readonly height: number
  readonly bottom: number
}

interface TextItem {
  readonly str: string
  readonly transform: readonly number[]
  readonly width: number
  readonly height: number
  readonly hasEOL: boolean
}

/**
 * Reads the text layer of a PDF into blocks, each run of which keeps the page and box it was printed in. A page
 * without a text layer (a scan) is read by `options.ocr` when one is given: its scanned image goes to the engine, and
 * each line the engine reads keeps its box, mapped from the image's pixels to the page, so a quote of it resolves to
 * an address as a text layer's does. Without an engine such a page yields no text.
 *
 * GUESS: reading order is the content stream's order, which is right for most born-digital papers (LaTeX, Word) and
 * wrong for some two-column layouts and for tables. A one-column page whose stream jumps back up the page is the
 * exception: it is read top to bottom (see `ordered`).
 */
export async function blocks(bytes: Uint8Array, options: Options = {}): Promise<Extracted> {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  // pdf.js runs its worker in-process ("fake worker") by importing `./pdf.worker.mjs` next to itself, which is not
  // there once the CLI is bundled. Handing it the worker module first works bundled and unbundled alike.
  globalThis.pdfjsWorker ??= await import("pdfjs-dist/legacy/build/pdf.worker.mjs")
  // pdf.js takes ownership of the buffer it is given, so it reads a copy. `new Uint8Array` also turns a Node Buffer
  // (what Bun reads files and responses into) into the plain Uint8Array pdf.js insists on; `Buffer.slice` would not.
  const task = getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
  const pages: Page[] = []
  // Pages with no text layer (or, forced, every page): each one's slot, to fill if OCR reads a scan on it.
  const textless = new Map<number, Page>()
  // Each text page's items and drawn glyphs, kept until every page is read: how wide a font's glyphs print is
  // measured over the whole document (see `advances`).
  const texts: { slot: Page; number: number; raw: TextItem[]; drawn: Drawn }[] = []
  let count: number
  try {
    const document = await task.promise
    count = document.numPages
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number)
      const content = await page.getTextContent()
      const raw = content.items as TextItem[]
      const [, y0, , y1] = page.view
      const height = Math.abs(y1 - y0) || 792
      const bottom = Math.min(y0, y1)
      const text = raw.some((item) => item.str.trim() !== "")
      const slot: Page = { lines: [], height, bottom }
      if (text) texts.push({ slot, number, raw, drawn: await spacesOf(page, OPS) })
      pages.push(slot)
      if (!text || (options.forceOcr && options.ocr !== undefined)) textless.set(number, slot)
      page.cleanup()
    }
  } finally {
    await task.destroy()
  }
  // A document draws its ligatures the overdrawn way when most of its ligature glyphs end their run before a run that
  // starts with a space. Where only some do, a word may simply end in a ligature ("staff") before a new run's space.
  const all = texts.reduce((sum, { drawn }) => sum + drawn.ligatures.all, 0)
  const over = texts.reduce((sum, { drawn }) => sum + drawn.ligatures.over, 0)
  const drawn = (page: Drawn) =>
    all >= 2 && over >= all * 0.8 ? page : { ...page, text: page.text.replaceAll(OVERDRAWN, " ") }
  const scale = advances(texts.flatMap(({ raw, drawn: page }) => respace(raw, drawn(page)).samples))
  for (const { slot, number, raw, drawn: page } of texts)
    slot.lines.push(...ordered(linesOf(respace(raw, drawn(page), scale).items, number)))
  const engine =
    typeof options.ocr === "function" && textless.size > 0
      ? await options.ocr().catch(() => undefined)
      : typeof options.ocr === "function"
        ? undefined
        : options.ocr
  const { read, scanned } =
    engine === undefined
      ? { read: [], scanned: [...textless.keys()] }
      : // OCR never costs the text layer: if the second opening fails as a whole, every textless page is unread.
        await ocr(bytes, textless, engine).catch(() => ({
          read: [] as number[],
          scanned: [...textless].filter(([, slot]) => slot.lines.length === 0).map(([number]) => number),
        }))
  const unread = scanned.filter((number) => !read.includes(number))
  const kept = dropRunning(pages)
  return {
    blocks: group(kept.lines),
    pages: count,
    dropped: kept.dropped,
    ...(read.length === 0 || engine === undefined
      ? {}
      : { ocr: { engine: engineName(engine), pages: read.toSorted((a, b) => a - b) } }),
    ...(unread.length === 0 ? {} : { unread }),
    ...(unread.length > 0 && engine === undefined && options.ocr !== undefined ? { noEngine: true as const } : {}),
  }
}

/**
 * The title a PDF's metadata gives: its Info dictionary's `Title` and its XMP packet's `dc:title`, each as written.
 * Either may be a program's default or a stale template's, so it is a candidate to check, never the title itself.
 */
export async function metadata(bytes: Uint8Array): Promise<{ readonly info?: string; readonly xmp?: string }> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  globalThis.pdfjsWorker ??= await import("pdfjs-dist/legacy/build/pdf.worker.mjs")
  const task = getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
  try {
    const document = await task.promise
    const found = await document.getMetadata()
    const info = (found.info as { Title?: unknown } | undefined)?.Title
    const xmp = found.metadata?.get("dc:title")
    return {
      ...(typeof info === "string" && info.trim() !== "" ? { info } : {}),
      ...(typeof xmp === "string" && xmp.trim() !== "" ? { xmp } : {}),
    }
  } finally {
    await task.destroy()
  }
}

/**
 * Reads the scans on the given pages with the engine, a few pages at once, and puts each page's lines in its slot.
 * `scanned` is the pages that carry a scan (or one that cannot be read whole); `read` those the engine read.
 *
 * The scans are decoded in a second opening of the document, with the image decoders pdf.js keeps in WebAssembly
 * (JBIG2 and CCITT fax, which most black-and-white scans use, and JPEG 2000), handed over from this package's own
 * files so that a bundled binary carries them. The text pass goes without them: it never needs an image's pixels, and
 * pdf.js remembers a decoder that failed to start until its first document is gone.
 */
async function ocr(bytes: Uint8Array, textless: ReadonlyMap<number, Page>, engine: Ocr.Engine) {
  const read: number[] = []
  const scanned: number[] = []
  if (textless.size === 0) return { read, scanned }
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  const task = getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
    isOffscreenCanvasSupported: false,
    BinaryDataFactory: Decoders,
  })
  // OCR runs a few pages at once while later pages are opened; each page's lines land in its own slot.
  const running = new Set<Promise<void>>()
  try {
    const document = await task.promise
    for (const [number, slot] of textless) {
      // A page whose images pdf.js cannot open is left unread; the pages after it are still read.
      const images = await document
        .getPage(number)
        .then(
          async (page) => {
            try {
              return await scans(page, OPS)
            } finally {
              page.cleanup()
            }
          },
          () => "unreadable" as const,
        )
        .catch(() => "unreadable" as const)
      if (images === "unreadable") {
        if (slot.lines.length === 0) scanned.push(number)
        continue
      }
      // A blank page, or (forced) a page whose text layer is all there is.
      if (images.length === 0) continue
      scanned.push(number)
      const job = recognise(engine, images, number).then(
        (lines) => {
          slot.lines = ordered(lines)
          read.push(number)
        },
        () => undefined,
      )
      running.add(job)
      void job.finally(() => running.delete(job))
      if (running.size >= Ocr.PARALLEL) await Promise.race(running)
    }
    await Promise.all(running)
  } finally {
    await task.destroy()
  }
  return { read, scanned }
}

/** Hands pdf.js its WebAssembly image decoders from this package's files (see `ocr`). */
class Decoders {
  async fetch(input: { kind: string; filename: string }) {
    const path = { "jbig2.wasm": jbig2Wasm, "openjpeg.wasm": openjpegWasm }[input.filename]
    if (input.kind !== "wasmUrl" || path === undefined) throw new Error(`no ${input.kind} file ${input.filename}`)
    return new Uint8Array(await readFile(path))
  }
}

/** A PDF transformation matrix, `[a b c d e f]`. */
type Matrix = readonly [number, number, number, number, number, number]

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0]

function multiply(m: Matrix, n: Matrix): Matrix {
  // `m` applied in the space `n` sets up: cm's operand times the current matrix.
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ]
}

/** A scanned image on a page, as greyscale, and the matrix that maps its unit square onto the page. */
interface Scan {
  readonly image: Ocr.Image
  readonly matrix: Matrix
}

/** The least share of a page its images must cover together to be read as a scan of it, not a logo or a rule. */
const SCAN_SHARE = 0.1
/** Images smaller than this share of the page are left out: ornaments, initials, a seal. */
const PIECE_SHARE = 0.01
/** The most images of one page that are read. A page tiled from more is not half read: it is left unread. */
const MAX_SCANS = 16

/**
 * The images a page paints, with where each sits, when together they cover a tenth of it or more: a scan, or a scan
 * cut into strips. `unreadable` when the page is a scan that cannot be read whole: tiled from more than `MAX_SCANS`
 * images, or with an image whose pixels pdf.js did not hand over. The current matrix is followed through `save`,
 * `restore`, `transform` and form XObjects, which is all pdf.js leaves of the content stream's geometry.
 *
 * GUESS: strips are read one by one, so a line that a strip's edge cuts through is misread or lost.
 */
async function scans(
  page: {
    readonly view: readonly number[]
    getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }>
    readonly objs: Objects
    readonly commonObjs: Objects
  },
  OPS: Record<string, number>,
): Promise<Scan[] | "unreadable"> {
  const list = await page.getOperatorList()
  const [x0 = 0, y0 = 0, x1 = 612, y1 = 792] = page.view
  const area = Math.abs((x1 - x0) * (y1 - y0)) || 612 * 792
  const stack: Matrix[] = []
  let matrix = IDENTITY
  const placed: { image: unknown; mask: boolean; matrix: Matrix; share: number }[] = []
  for (let index = 0; index < list.fnArray.length; index++) {
    const op = list.fnArray[index]
    const args = list.argsArray[index] ?? []
    if (op === OPS.save) stack.push(matrix)
    else if (op === OPS.restore) matrix = stack.pop() ?? IDENTITY
    else if (op === OPS.transform) matrix = multiply(args as unknown as Matrix, matrix)
    else if (op === OPS.paintFormXObjectBegin) {
      stack.push(matrix)
      // The form's own matrix, which pdf.js may hand over as a typed array.
      const form = args[0] as ArrayLike<number> | null | undefined
      if (form?.length === 6) matrix = multiply(Array.from(form) as unknown as Matrix, matrix)
    } else if (op === OPS.paintFormXObjectEnd) matrix = stack.pop() ?? IDENTITY
    else if (op === OPS.paintImageXObject || op === OPS.paintInlineImageXObject || op === OPS.paintImageMaskXObject) {
      // The unit square's area on the page is the determinant of the matrix.
      const share = Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) / area
      if (share >= PIECE_SHARE) placed.push({ image: args[0], mask: op === OPS.paintImageMaskXObject, matrix, share })
    }
  }
  if (placed.reduce((sum, each) => sum + each.share, 0) < SCAN_SHARE) return []
  if (placed.length > MAX_SCANS) return "unreadable"
  const found: Scan[] = []
  for (const each of placed) {
    // An image XObject, and a mask's data, are held by id in the page's objects; an inline image is in the operator.
    const held = typeof each.image === "string" ? await objectOf(page, each.image) : each.image
    const data = isPixels(held) ? held : undefined
    const masked =
      data === undefined && held !== null && typeof held === "object" && "data" in held && typeof held.data === "string"
        ? await objectOf(page, held.data)
        : undefined
    const pixels = data ?? (isPixels(masked) ? masked : undefined)
    if (pixels === undefined) return "unreadable"
    // Pixels an inch up the image, from the height it is printed at.
    const [, , c, d] = each.matrix
    const inches = Math.hypot(c, d) / 72
    const dpi = inches > 0 ? pixels.height / inches : undefined
    const image = Ocr.grey(each.mask ? { ...pixels, kind: 1 } : pixels)
    found.push({ image: Ocr.shrink(dpi === undefined ? image : { ...image, dpi }), matrix: each.matrix })
  }
  return found
}

interface Objects {
  get(id: string, callback: (value: unknown) => void): void
}

/** An object pdf.js holds by id: the page's own, or, for an image used on many pages (`g_`), the document's. */
function objectOf(page: { readonly objs: Objects; readonly commonObjs: Objects }, id: string) {
  return new Promise<unknown>((resolve) => (id.startsWith("g_") ? page.commonObjs : page.objs).get(id, resolve))
}

function isPixels(value: unknown): value is Parameters<typeof Ocr.grey>[0] {
  if (value === null || typeof value !== "object") return false
  const { width, height, data } = value as { width?: unknown; height?: unknown; data?: unknown }
  return (
    typeof width === "number" &&
    typeof height === "number" &&
    (data instanceof Uint8Array || data instanceof Uint8ClampedArray) &&
    width > 0 &&
    height > 0
  )
}

/**
 * Reads a page's scans and places each line on the page: its box mapped from the image's pixels (origin top left,
 * y down) through the image's matrix to PDF user space, with its bottom on the line's baseline and its height its
 * type size, as a text layer's lines are measured.
 */
async function recognise(engine: Ocr.Engine, images: readonly Scan[], page: number): Promise<Line[]> {
  const lines: Line[] = []
  for (const { image, matrix } of images) {
    const [a, b, c, d, e, f] = matrix
    const at = (x: number, y: number) => {
      const u = x / image.width
      const v = 1 - y / image.height
      return [a * u + c * v + e, b * u + d * v + f] as const
    }
    // Points per pixel up the image.
    const scale = Math.hypot(c, d) / image.height
    for (const line of await engine.read(image)) {
      const [left, top, right] = line.box
      const corners = [at(left, top), at(right, top), at(left, line.baseline), at(right, line.baseline)]
      const xs = corners.map(([x]) => x)
      const base = Math.min(at(left, line.baseline)[1], at(right, line.baseline)[1])
      const size = round(line.size * scale)
      lines.push({
        text: requote(line.text),
        page,
        size,
        box: [round(Math.min(...xs)), round(base), round(Math.max(...xs)), round(base + size)],
        ocr: true,
      })
    }
  }
  return lines
}

/**
 * Tesseract reads a printed opening double quote as cent signs (`¢¢ the organic`, `1¢¢ Darwin's`, `¢ the`). A lone
 * cent sign after a figure is a price (`10¢ per bushel`) and is kept.
 */
export function requote(text: string) {
  return text.replace(/(?:¢[¢‘’']|(?<!\d)¢)(?=\s?["“‘]?\p{L})/gu, "“")
}

/** A placeholder in the drawn text for a glyph with no readable Unicode (see `Mark`). */
const MARK = "\uE000"
/** A placeholder in the drawn text for a space glyph drawn straight after a ligature, over it (see `spacesOf`). */
const OVERDRAWN = "\uE001"

/**
 * TeX's OT1 text encoding puts its ligatures at codes 11 to 15. A Type 3 bitmap font from old dvips names each glyph by
 * its code alone (`/#0C`), so pdf.js decodes the glyph to the control character with that code, and to a gap where
 * that character is whitespace: "di erent", "We nd", "e\u000Ecient".
 */
const OT1_LIGATURES: Readonly<Record<number, string>> = { 11: "ff", 12: "fi", 13: "fl", 14: "ffi", 15: "ffl" }
const UNREADABLE = "\uFFFD"

/**
 * A drawn glyph whose Unicode is a C0 control character: what it reads as, its advance in glyph units, and its font.
 * `text` is the ligature's letters when the font uses OT1's ligature codes as ligatures, and U+FFFD otherwise (a math
 * font's minus, a dot, a Greek letter): marked as unreadable, never stored raw.
 */
interface Mark {
  readonly text: string
  readonly width: number
  readonly font: string
}

interface Drawn {
  /** The page's characters, with `MARK` for each glyph in `marks` and `OVERDRAWN` for each such space. */
  readonly text: string
  readonly marks: readonly Mark[]
  /** Each character's glyph advance in glyph units (on its glyph's first character) and font, when they line up. */
  readonly widths?: readonly number[]
  readonly fonts?: readonly string[]
  /** The page's ligature glyphs, and how many of them end their run before a run that starts with a space. */
  readonly ligatures: { readonly all: number; readonly over: number }
}

/**
 * The page's characters in content-stream order with the spaces the PDF itself draws, read from the operator list,
 * which keeps space glyphs that the text content drops. Some OCR layers (JSTOR's, for one) end every word with a space
 * glyph and then place the next word a little left of where that space ends; pdf.js reads the overlap as kerning and
 * drops the space, so `of these problems` comes out `of theseproblems`. Only spaces the PDF draws are put back.
 *
 * Two kinds of glyph are not taken as they decode. A glyph that decodes to a C0 control character becomes a `Mark`
 * (see `OT1_LIGATURES`). A space glyph that starts a text run straight after a run that ended with a ligature glyph is
 * `OVERDRAWN`: some typesetters end a run at every ligature, move back over it and draw a space before the rest of the
 * word ("fi ndings", "Th e"), so that space is not a word gap. Whether the document draws that way is decided over all
 * its pages (see `blocks`); where it does not, such a space counts as any other.
 */
async function spacesOf(
  page: { getOperatorList(): Promise<{ fnArray: number[]; argsArray: unknown[][] }> },
  OPS: Record<string, number>,
): Promise<Drawn> {
  const list = await page.getOperatorList()
  type Glyph = { readonly unicode: string; readonly width: number; readonly space: boolean }
  const runs: { readonly font: string; readonly glyphs: Glyph[] }[] = []
  let font = ""
  for (let index = 0; index < list.fnArray.length; index++) {
    if (list.fnArray[index] === OPS.setFont) font = String(list.argsArray[index]?.[0] ?? "")
    if (list.fnArray[index] !== OPS.showText) continue
    const glyphs: Glyph[] = []
    for (const glyph of (list.argsArray[index]?.[0] ?? []) as unknown[]) {
      if (glyph === null || typeof glyph !== "object") continue
      const { unicode, isSpace, width } = glyph as { unicode?: string; isSpace?: boolean; width?: number }
      glyphs.push({ unicode: unicode ?? "", width: typeof width === "number" ? width : 0, space: isSpace === true })
    }
    runs.push({ font, glyphs })
  }
  const ligatures = ot1Fonts(runs)
  const marks: Mark[] = []
  const widths: number[] = []
  const fonts: string[] = []
  let text = ""
  const put = (chars: string, width: number, of: string) => {
    text += chars
    for (const [index] of [...chars].entries()) {
      widths.push(index === 0 ? width : 0)
      fonts.push(of)
    }
  }
  runs.forEach((run, at) => {
    run.glyphs.forEach((glyph, index) => {
      if (/^[\u0000-\u001f]$/.test(glyph.unicode) && !glyph.space && glyph.width > 0) {
        const letters = ligatures.has(run.font) ? OT1_LIGATURES[glyph.unicode.charCodeAt(0)] : undefined
        marks.push({ text: letters ?? UNREADABLE, width: glyph.width, font: run.font })
        put(MARK, glyph.width, run.font)
        return
      }
      if (glyph.space || /^\s+$/.test(glyph.unicode)) {
        const before = index === 0 ? runs[at - 1]?.glyphs.at(-1) : undefined
        put(before !== undefined && isLigature(before.unicode) ? OVERDRAWN : " ", glyph.width, run.font)
        return
      }
      put(glyph.unicode, glyph.width, run.font)
    })
  })
  // Text content applies compatibility normalization (ligatures); match it. Widths stay only if no character merged
  // with a neighbour.
  const normalized = text.normalize("NFKC")
  const each = [...text].map((char) => char.normalize("NFKC")).join("")
  const counts = overdraws(runs)
  if (normalized !== each) return { text: normalized, marks, ligatures: counts }
  const spread = { widths: [] as number[], fonts: [] as string[] }
  ;[...text].forEach((char, index) => {
    ;[...char.normalize("NFKC")].forEach((_, part) => {
      spread.widths.push(part === 0 ? widths[index]! : 0)
      spread.fonts.push(fonts[index]!)
    })
  })
  return { text: normalized, marks, ligatures: counts, ...spread }
}

/** The page's ligature glyphs, and how many end their run before a run that starts with a space. */
function overdraws(
  runs: readonly { readonly glyphs: readonly { readonly unicode: string; readonly space: boolean }[] }[],
) {
  let all = 0
  let over = 0
  runs.forEach((run, at) =>
    run.glyphs.forEach((glyph, index) => {
      if (!isLigature(glyph.unicode)) return
      all += 1
      const next = runs[at + 1]?.glyphs[0]
      if (index === run.glyphs.length - 1 && next !== undefined && (next.space || /^\s+$/.test(next.unicode))) over += 1
    }),
  )
  return { all, over }
}

/** A glyph that prints two or more letters: a Unicode ligature (U+FB00 to U+FB06) or a font's own "Th". */
function isLigature(unicode: string) {
  return /^[\uFB00-\uFB06]$/.test(unicode) || /^\p{L}{2,3}$/u.test(unicode)
}

/**
 * The fonts that use OT1's codes 11 to 15 as ligatures. A math italic font has Greek letters at the same codes, so a
 * font counts only when most of its glyphs there sit next to a lower-case letter of the same font, as a ligature
 * inside a word does ("di_erent", "_rms") and a Greek letter in a formula seldom does.
 */
function ot1Fonts(
  runs: readonly { readonly font: string; readonly glyphs: readonly { readonly unicode: string }[] }[],
) {
  const seen = new Map<string, { inWords: number; all: number }>()
  for (const run of runs)
    run.glyphs.forEach((glyph, index) => {
      const code = glyph.unicode.length === 1 ? glyph.unicode.charCodeAt(0) : -1
      if (OT1_LIGATURES[code] === undefined) return
      const count = seen.get(run.font) ?? { inWords: 0, all: 0 }
      const lower = (other: { readonly unicode: string } | undefined) => /^[a-z]$/.test(other?.unicode ?? "")
      count.all += 1
      if (lower(run.glyphs[index - 1]) || lower(run.glyphs[index + 1])) count.inWords += 1
      seen.set(run.font, count)
    })
  return new Set([...seen].filter(([, count]) => count.inWords >= count.all * 0.8).map(([font]) => font))
}

/** One item's printed width against its glyphs' advances in glyph units, at its font size. */
interface Sample {
  readonly font: string
  readonly ratio: number
}

/**
 * Each font's page units per glyph unit, per point of font size: the median over the document of what its one-word
 * items print at. A font with no such item has no entry, and a gap at its marks is read as holding no word gap.
 */
function advances(samples: readonly Sample[]): ReadonlyMap<string, number> {
  const by = new Map<string, number[]>()
  for (const sample of samples) by.set(sample.font, [...(by.get(sample.font) ?? []), sample.ratio])
  return new Map([...by].map(([font, ratios]) => [font, median(ratios)]))
}

/** Wider than this, in ems, a gap holds a word gap besides its marks. TeX never shrinks a word gap below 0.22 em. */
const WORD_GAP = 0.12

/**
 * Puts back the spaces the text content lost, by walking its characters alongside the operator list's. Both come from
 * the same content stream in the same order, so a space between two characters in the operator list belongs between
 * them in the item too. If the two stop agreeing, the page is left as pdf.js read it.
 *
 * It also puts each mark's text where its glyph was. A control character the text content kept is replaced where it
 * stands. One it read as whitespace left a gap. Inside an item the gap was narrow enough for pdf.js to keep the item
 * whole, so it holds the mark alone, and the space pdf.js read there goes. Between items the gap is measured: the
 * mark's text joins the item after it, which is moved left over the mark's advance (`scale` gives it in page units),
 * so no space is read where a ligature was. When the gap is wider than that advance by a word gap, a space stays:
 * after the first mark that ends in "ff", which ends words ("staff") and seldom starts them, or else before the marks. A space
 * the text content put where the operator list has an `OVERDRAWN` space is taken out. On a page left as pdf.js read
 * it, a control character it kept is still marked as unreadable.
 *
 * Without `scale` it also returns what each item's words print at, for `advances`.
 */
function respace(
  items: readonly TextItem[],
  drawn: Drawn,
  scale?: ReadonlyMap<string, number>,
): { items: TextItem[]; samples: Sample[] } {
  const glyphs = [...drawn.text]
  const samples: Sample[] = []
  // Left as pdf.js read it, but for control characters, which are marked as unreadable rather than stored raw.
  const unchanged = () => ({
    items: items.map((item) => ({ ...item, str: item.str.replace(/[\u0000-\u0008\u000e-\u001f]/g, UNREADABLE) })),
    samples: [],
  })
  let at = 0
  let mark = 0
  const out: TextItem[] = []
  /** The index in `out` of the last item with text. */
  let last: number | undefined
  for (const item of items) {
    let str = ""
    let shift = 0
    let units = 0
    let letters = 0
    let font: string | undefined
    for (const [index, char] of [...item.str].entries()) {
      if (/\s/.test(char)) {
        // A space the text content read where the PDF drew a space over a ligature.
        if (glyphs[at] === OVERDRAWN) {
          at++
          continue
        }
        str += char
        continue
      }
      let spaced = false
      const pending: Mark[] = []
      while (at < glyphs.length && glyphs[at] !== char) {
        const glyph = glyphs[at]!
        if (glyph === MARK) {
          const found = drawn.marks[mark++]
          if (found === undefined) return unchanged()
          pending.push(found)
          // A control character the text content kept stands where its glyph does.
          if (/[\u0000-\u001f]/.test(char)) break
        } else if (glyph !== OVERDRAWN && !/\s/.test(glyph)) return unchanged()
        else if (glyph === " ") spaced = true
        at++
      }
      if (at >= glyphs.length) return unchanged()
      if (/[\u0000-\u001f]/.test(char)) {
        if (glyphs[at] !== MARK || pending.length !== 1) return unchanged()
        str += pending[0]!.text
        at++
        continue
      }
      if (pending.length > 0) {
        const text = pending.map((found) => found.text).join("")
        const size = sizeOf(item)
        const before = last === undefined ? undefined : out[last]!
        const ratio = scale?.get(pending[0]!.font)
        const advance = ratio === undefined ? 0 : ratio * size * width(pending)
        if (index > 0) {
          // Inside the item: the mark alone filled the gap.
          str = str.trimEnd()
          str += text
        } else if (before === undefined || !sameLine(before, item)) str += text
        else {
          const gap = (item.transform[4] ?? 0) - ((before.transform[4] ?? 0) + before.width)
          const word = ratio !== undefined && gap - advance > WORD_GAP * size
          if (!word) {
            // The marks fill the gap: no space before them, and the item starts where the gap does.
            while (out.length > last! + 1) out.pop()
            shift = Math.max(gap, 0)
            str += text
          } else {
            // The word gap goes after the first mark that ends in "ff", or else before the marks.
            const split = pending.findIndex((found) => found.text.endsWith("ff")) + 1
            const ending = pending.slice(0, split)
            const starting = pending.slice(split)
            const advanceOf = (marks: readonly Mark[]) => (advance * width(marks)) / width(pending)
            if (ending.length > 0)
              out[last!] = {
                ...before,
                str: before.str + ending.map((found) => found.text).join(""),
                width: before.width + advanceOf(ending),
              }
            shift = advanceOf(starting)
            str += starting.map((found) => found.text).join("")
          }
        }
      }
      if (spaced && !str.endsWith(" ")) str += " "
      str += char
      if (drawn.widths !== undefined && /\p{L}/u.test(char)) {
        units += drawn.widths[at]!
        letters += 1
        font ??= drawn.fonts![at]
      }
      at++
    }
    // Only an item of one word measures its font: a gap inside an item adds width that no glyph accounts for.
    if (
      scale === undefined &&
      letters >= 2 &&
      units > 0 &&
      font !== undefined &&
      item.width > 0 &&
      !/\s/.test(item.str)
    )
      samples.push({ font, ratio: item.width / (units * sizeOf(item)) })
    out.push(
      shift === 0
        ? { ...item, str }
        : {
            ...item,
            str,
            transform: item.transform.map((value, position) => (position === 4 ? value - shift : value)),
            width: item.width + shift,
          },
    )
    if (str.trim() !== "") last = out.length - 1
  }
  return { items: out, samples }
}

/** The marks' advance in glyph units. */
function width(marks: readonly Mark[]) {
  return marks.reduce((sum, found) => sum + found.width, 0)
}

function sizeOf(item: TextItem) {
  return Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0) || item.height
}

/** Whether two items share a baseline, as `linesOf` would join them. */
function sameLine(a: TextItem, b: TextItem) {
  return Math.abs((a.transform[5] ?? 0) - (b.transform[5] ?? 0)) < Math.max(sizeOf(a), sizeOf(b)) * 0.5
}

/** Items that share a baseline join into a line; a gap wider than a fifth of the font size becomes a space. */
function linesOf(items: readonly TextItem[], page: number): Line[] {
  const lines: Line[] = []
  let current: Line | undefined
  let endX = 0
  let broken = false
  for (const item of items) {
    const size = Math.hypot(item.transform[2] ?? 0, item.transform[3] ?? 0) || item.height
    const x = item.transform[4] ?? 0
    const y = item.transform[5] ?? 0
    if (item.str.trim() === "") {
      if (item.str.length > 0 && current !== undefined && !current.text.endsWith(" ")) current.text += " "
      if (item.hasEOL) broken = true
      continue
    }
    // Rounded to a hundredth of a point, so every verifier writes the same number in canonical JSON.
    const box: Box = [round(x), round(y), round(x + item.width), round(y + size)]
    const sameLine =
      current !== undefined && !broken && Math.abs(y - current.box[1]) < Math.max(current.size, size) * 0.5
    if (!sameLine) {
      if (current !== undefined) lines.push(current)
      current = { text: item.str, page, size, box }
    } else {
      const gap = x - endX
      if (gap > size * 0.2 && !current!.text.endsWith(" ") && !item.str.startsWith(" ")) current!.text += " "
      current!.text += item.str
      current!.box = [
        Math.min(current!.box[0], box[0]),
        Math.min(current!.box[1], box[1]),
        Math.max(current!.box[2], box[2]),
        Math.max(current!.box[3], box[3]),
      ]
    }
    endX = x + item.width
    broken = item.hasEOL
  }
  if (current !== undefined) lines.push(current)
  return lines.flatMap((line) => {
    const text = line.text.replace(/\s+/g, " ").trim()
    return text === "" ? [] : [{ ...line, text }]
  })
}

/**
 * Puts a one-column page back into reading order when its content stream is not in it. Some word processors draw the
 * rest of a line, or a whole passage, after text that sits lower on the page, so the stream runs down the page, jumps
 * back up and runs down again. A page is only touched when it shows such a jump (a line a line's height or more
 * above the one before it, in the same column) and no two long lines sit side by side; then its lines are read top to
 * bottom, and left to right within a row. A page in two or more columns is left in stream order.
 */
function ordered(lines: Line[]): Line[] {
  const shared = (a: Line, b: Line) => Math.min(a.box[2], b.box[2]) - Math.max(a.box[0], b.box[0])
  const jumps = lines.some((line, index) => {
    const before = lines[index - 1]
    return (
      before !== undefined &&
      line.text.length > 15 &&
      before.text.length > 15 &&
      line.box[1] >= before.box[1] + Math.max(line.size, before.size) &&
      shared(line, before) > 0
    )
  })
  if (!jumps) return lines
  const long = lines.filter((line) => line.text.length >= 30)
  if (long.length < 2) return lines
  // One column: no two long lines sit side by side.
  if (long.some((line) => long.some((other) => shared(line, other) <= 0))) return lines
  const rows: Line[][] = []
  for (const line of lines.toSorted((a, b) => b.box[1] - a.box[1])) {
    const row = rows.at(-1)
    if (row !== undefined && row[0]!.box[1] - line.box[1] < Math.min(row[0]!.size, line.size) * 0.4) row.push(line)
    else rows.push([line])
  }
  return rows.flatMap((row) => row.toSorted((a, b) => a.box[0] - b.box[0]))
}

/**
 * Drops page furniture: bare page numbers, running heads and feet, and labels printed in the same place page after
 * page. Three tests, any of which drops a line:
 *
 * - A line is at an edge when it is in the top eighth (12%) of its page, or in the bottom eighth and among the page's
 *   three lowest lines, so footnotes in the bottom margin are not candidates. An edge line is a running head when its
 *   first two words of four or more letters (or, lacking any, its letters) recur at an edge of at least three pages and
 *   a quarter of all pages. Keying on long words ignores page numbers, volume numbers and OCR misreadings of them
 *   (`XXI1`, `4II`), and a quarter rather than a half catches journals that alternate a left head and a right head.
 * - A line at the top edge is also a running head when its letters nearly match a top line at the same height on two
 *   or more of the dozen pages around it. That catches heads an OCR layer spells differently on every page (`SLA VE LABOR`,
 *   `SOMEF RECENT AD VA.NCES`), and heads that run for one section of a long document only.
 * - A line at the top edge that carries the page's number, counting up with the numbers on the pages around it, is a
 *   running head whatever its words.
 * - Anywhere on the page, a short line printed with the same text at the same spot on at least three pages and a
 *   quarter of all pages is a label (a section name in the margin, a watermark), not prose.
 *
 * GUESS: a short heading that repeats at the top of a quarter of the pages would be dropped too, as would a table
 * caption that repeats, nearly letter for letter, at the same height on three neighbouring pages.
 */
function dropRunning(pages: readonly Page[]) {
  const edges = new Map<Line, "top" | "bottom">()
  for (const page of pages) {
    for (const line of page.lines) if (line.box[1] - page.bottom > page.height * 0.88) edges.set(line, "top")
    const lowest = page.lines.toSorted((a, b) => a.box[1] - b.box[1]).slice(0, 3)
    for (const line of lowest) if (line.box[1] - page.bottom < page.height * 0.12) edges.set(line, "bottom")
  }
  const shape = (text: string) => {
    const words = text.toLowerCase().match(/\p{L}{4,}/gu) ?? []
    return words.length > 0 ? words.slice(0, 2).join(" ") : text.toLowerCase().replace(/[^\p{L}]+/gu, "") || "#"
  }
  const seen = new Map<string, Line[]>()
  for (const line of edges.keys()) seen.set(shape(line.text), [...(seen.get(shape(line.text)) ?? []), line])
  const enough = (on: number) => pages.length >= 3 && on >= 3 && on >= pages.length / 4
  const tall = (line: Line) => pages[line.page - 1]?.height ?? 792
  // Counted at the line's own height only: a paragraph's first line can open with the running head's words
  // (`Philosophical practice stands out`), but it sits a line or more below the head.
  // At the foot, a page's last footnote sits at the same height on every page, and short notes repeat their words
  // (`24 Agamben, Homo Sacer, 71`). A running foot differs from one page to the next in its page number at most, so
  // there the lines must also agree in every number but one, and that one must count up with the pages; and it takes
  // two pages in five, not one in four.
  const numbers = (text: string) => text.match(/\d+/g) ?? []
  const counts = (line: Line, other: Line) => {
    const mine = numbers(line.text)
    const theirs = numbers(other.text)
    if (mine.length !== theirs.length) return false
    const differ = mine.flatMap((number, at) => (number === theirs[at] ? [] : [Number(theirs[at]) - Number(number)]))
    return differ.length === 0 || (differ.length === 1 && differ[0] === other.page - line.page)
  }
  const running = (line: Line) => {
    const foot = edges.get(line) === "bottom"
    const on = new Set(
      (seen.get(shape(line.text)) ?? [])
        .filter((other) => Math.abs(other.box[1] - line.box[1]) <= tall(line) * 0.02)
        .filter((other) => !foot || counts(line, other))
        .map((other) => other.page),
    ).size
    return enough(on) && (!foot || on >= pages.length * 0.4)
  }

  // A top line that carries its page's number, counting up with the pages around it, is a running head whatever its
  // words: `32 THE BUREAU`, `APPENDIXES. 33`, `36 THE BUREAU`.
  const numbered = new Map<number, { line: Line; numbers: number[] }[]>()
  for (const [line, side] of edges) {
    if (side !== "top" || line.text.length > 80) continue
    const numbers = [/^(\d{1,4})\b/.exec(line.text)?.[1], /\b(\d{1,4})$/.exec(line.text)?.[1]].flatMap((found) =>
      found === undefined ? [] : [Number(found)],
    )
    if (numbers.length > 0) numbered.set(line.page, [...(numbered.get(line.page) ?? []), { line, numbers }])
  }
  const paged = (line: Line) => {
    const mine = numbered.get(line.page)?.find((head) => head.line === line)
    if (mine === undefined) return false
    return mine.numbers.some((number) => {
      let on = 0
      for (let other = line.page - NEIGHBOURS; other <= line.page + NEIGHBOURS; other++) {
        if (other === line.page) continue
        const fits = numbered
          .get(other)
          ?.some((head) => head.numbers.some((theirs) => theirs - number === other - line.page))
        if (fits) on += 1
      }
      return on >= 2
    })
  }

  // Edge lines by page, as letters only, for the neighbouring-page test.
  const letters = (text: string) => text.toLowerCase().replace(/[^\p{L}]+/gu, "")
  const heads = new Map<number, { line: Line; side: "top" | "bottom"; key: string }[]>()
  for (const [line, side] of edges) {
    const key = letters(line.text)
    if (key.length < 6 || key.length > 100) continue
    heads.set(line.page, [...(heads.get(line.page) ?? []), { line, side, key }])
  }
  const echoed = (line: Line) => {
    const mine = heads.get(line.page)?.find((head) => head.line === line)
    // Only at the top: the last line of a page's footnotes sits at the same height on every page too, and short
    // notes repeat (`Ibid., 34.`).
    if (mine === undefined || mine.side !== "top") return false
    const near = tall(line) * 0.03
    let on = 0
    for (let other = line.page - NEIGHBOURS; other <= line.page + NEIGHBOURS; other++) {
      if (other === line.page) continue
      const match = heads
        .get(other)
        ?.some(
          (head) =>
            head.side === mine.side && Math.abs(head.line.box[1] - line.box[1]) <= near && alike(head.key, mine.key),
        )
      if (match) on += 1
      if (on >= 2) return true
      // A short article shows each of its alternating heads only twice: the very same words at the very same place
      // on one other page are enough.
      const twin = heads.get(other)?.some(
        (head) =>
          head.side === mine.side &&
          head.key === mine.key &&
          // The very same words: letters alone would let `Research Question 1` stand for `Research Question 2`.
          head.line.text.replace(/\s+/g, " ").toLowerCase() === line.text.replace(/\s+/g, " ").toLowerCase() &&
          mine.key.length >= 12 &&
          Math.abs(head.line.box[1] - line.box[1]) <= 1 &&
          Math.abs(head.line.box[0] - line.box[0]) <= 1 &&
          Math.abs(head.line.box[2] - line.box[2]) <= 1,
      )
      if (twin) return true
    }
    return false
  }

  // The same short text at the same spot, anywhere on the page.
  const spot = (line: Line) => `${Math.round(line.box[0] / 4)}:${Math.round(line.box[1] / 4)}:${line.text}`
  const placed = new Map<string, Set<number>>()
  for (const page of pages)
    for (const line of page.lines)
      if (line.text.length <= 80) placed.set(spot(line), (placed.get(spot(line)) ?? new Set()).add(line.page))
  const label = (line: Line) => line.text.length <= 80 && enough(placed.get(spot(line))?.size ?? 0)

  const furniture = new Set<Line>()
  for (const page of pages)
    for (const line of page.lines)
      if (
        (edges.has(line) &&
          (/^(?:page\s+)?[0-9ivxlc]+$/i.test(line.text) || running(line) || echoed(line) || paged(line))) ||
        label(line)
      )
        furniture.add(line)
  // A line at the foot with kept text right above it is the last line of that text (a footnote), not a running foot,
  // which stands apart. Read top to bottom, so the lines of a running foot of several lines are judged in turn.
  for (const page of pages)
    for (const line of page.lines.toSorted((a, b) => b.box[1] - a.box[1])) {
      if (!furniture.has(line) || edges.get(line) !== "bottom" || label(line) || /^[0-9ivxlc]+$/i.test(line.text))
        continue
      const above = page.lines.some(
        (other) =>
          !furniture.has(other) &&
          other.box[1] > line.box[1] &&
          other.box[1] - line.box[1] <= Math.max(line.size, other.size) * 1.6 &&
          other.box[0] < line.box[2] &&
          line.box[0] < other.box[2],
      )
      if (above) furniture.delete(line)
    }
  const lines = pages.flatMap((page) => page.lines.filter((line) => !furniture.has(line)))
  return { lines, dropped: furniture.size }
}

/** How many pages either side a running head is looked for. */
const NEIGHBOURS = 6

/** Whether two strings of letters are the same but for a few characters: at most three in ten differ. */
function alike(a: string, b: string) {
  const longer = Math.max(a.length, b.length)
  const allowed = Math.floor(longer * 0.3)
  if (Math.abs(a.length - b.length) > allowed) return false
  if (a === b) return true
  // Edit distance, one row at a time.
  let row = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    let least = i
    for (let j = 1; j <= b.length; j++) {
      const cost = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      next.push(cost)
      if (cost < least) least = cost
    }
    if (least > allowed) return false
    row = next
  }
  return row[b.length]! <= allowed
}

const NAMED_SECTION =
  /^(?:(?:\d+(?:\.\d+)*|[IVX]+|[A-Z])\.?\s+)?(abstract|introduction|background|related work|preliminaries|methods?|materials and methods|methodology|data|experiments?|results|results and discussion|discussion|limitations|conclusions?|acknowledge?ments?|references|bibliography|works cited|literature cited|appendix(?:\s+[A-Z0-9]{1,3}(?:[:.]\s.*)?)?)$/i
const NUMBERED_HEADING = /^((?:\d+\.)*\d+)\.?\s+[A-Z][^.!?]{0,100}$/
const REFERENCES = /^(references|bibliography|works cited|literature cited)$/i
const REFERENCE_START = /^(?:\[\d+\]|\d+\.\s)/

/**
 * Lines become blocks. A line is a heading when its font is clearly larger than the body's, or when it names a usual
 * section of a paper. A paragraph ends at a wide vertical gap, or after a short line that ends a sentence. Inside a
 * reference list, a line that starts `[n]` or `n.` starts a new entry.
 *
 * Footnotes are set aside and come out as their own blocks after the paragraph that was open when they were met, so a
 * sentence that runs onto the next page reads straight on instead of having that page's notes in its middle.
 *
 * GUESS: a word hyphenated across a line break is joined without its hyphen when the next line starts in lower case,
 * unless the document writes the hyphenated form elsewhere (`counter-history`), or both halves are words the document
 * uses and the joined form is not (`five-year`). Before a capital or a digit the hyphen is kept (`post-Marxist`,
 * `1977-1978`). The quote is then of the word as the document spells it, not of the glyphs as printed.
 */
function group(lines: readonly Line[]): Block[] {
  if (lines.length === 0) return []
  const body = bodySize(lines)
  const leading = median(
    lines.flatMap((line, index) => {
      const next = lines[index + 1]
      if (next === undefined || next.page !== line.page || Math.abs(next.size - body) > 0.5) return []
      const gap = line.box[1] - next.box[1]
      return gap > 0 ? [gap] : []
    }),
  )
  const notes = footnotes(lines, body, leading)
  const words = vocabulary(lines)

  const blocks: Block[] = []
  const paragraph = builder(words)
  const note = builder(words)
  let deferred: Line[] = []
  let references = false
  const flush = (last = false) => {
    const done = paragraph.take()
    if (done !== undefined) blocks.push({ kind: "paragraph", ...done })
    // At the end, a note still held open from an earlier flush comes out too.
    if (deferred.length === 0 && !last) return
    // Hold the notes while the text before them is mid-sentence (a quotation set off on the next page, say).
    if (!last && done !== undefined && !SENTENCE_END.test(done.text)) return
    for (const line of deferred) {
      if (FOOTNOTE_START.test(line.text)) {
        const finished = note.take()
        if (finished !== undefined) blocks.push({ kind: "paragraph", ...finished })
      }
      note.append(line)
    }
    deferred = []
    // A note that stops mid-sentence at the foot of its page goes on at the foot of the next: keep it open for that.
    if (!last && !SENTENCE_END.test(note.text())) return
    const finished = note.take()
    if (finished !== undefined) blocks.push({ kind: "paragraph", ...finished })
  }

  let previous: Line | undefined
  let before: Line | undefined
  for (const line of lines) {
    // A footnote call drawn after its line lands on a line of its own (`38`, `39 40`); it would split the sentence.
    if (line.size < body * 0.8 && /^[\d\s,*†‡]+$/.test(line.text)) continue
    if (notes.has(line)) {
      deferred.push(line)
      continue
    }
    const large = line.size >= body * 1.15 && line.text.length <= 160
    const named = NAMED_SECTION.exec(line.text)
    const numbered = line.size >= body - 0.5 && NUMBERED_HEADING.test(line.text) && !references
    if (large || named !== null || numbered) {
      flush()
      const depth = /^((?:\d+\.)*\d+)/.exec(line.text)?.[1]?.split(".").length
      // Consecutive heading lines of one size are one heading wrapped over lines.
      const last = blocks.at(-1)
      if (
        last?.kind === "heading" &&
        previous !== undefined &&
        previous.size === line.size &&
        large &&
        depth === undefined
      ) {
        blocks.pop()
        const heading = builder(words)
        heading.restore(last.text, [...(last.layout ?? [])])
        heading.append(line)
        blocks.push({ kind: "heading", ...heading.take()!, level: last.level })
      } else {
        blocks.push({
          kind: "heading",
          text: line.text,
          level: depth ?? 1,
          layout: [{ start: 0, end: line.text.length, page: line.page, box: line.box }],
        })
      }
      references = REFERENCES.test((named?.[1] ?? line.text).trim())
      before = undefined
      previous = line
      continue
    }
    if (previous !== undefined && !paragraph.empty() && breaks(before, previous, line, { leading, body, references }))
      flush()
    paragraph.append(line)
    before = previous
    previous = line
  }
  flush(true)
  return blocks
}

const SENTENCE_END = /[.!?]["'”’)\]]*\d*$/

/**
 * The body text's font size: the largest size that carries at least a quarter of the characters. In a paper heavy with
 * notes, the notes' smaller size can carry more characters than the body's, so the plain median would be the notes'.
 */
function bodySize(lines: readonly Line[]) {
  const chars = new Map<number, number>()
  let total = 0
  for (const line of lines) {
    const size = Math.round(line.size * 2) / 2
    chars.set(size, (chars.get(size) ?? 0) + line.text.length)
    total += line.text.length
  }
  const common = [...chars].filter(([, count]) => count >= total / 4).map(([size]) => size)
  if (common.length === 0)
    return median(lines.flatMap((line) => Array<number>(Math.min(line.text.length, 200)).fill(line.size)))
  const size = Math.max(...common)
  // The representative size of that bucket, so lines compare against what pdf.js measured, not the rounded value.
  return median(lines.filter((line) => Math.round(line.size * 2) / 2 === size).map((line) => line.size))
}

/** A footnote starts with its number (or a mark), possibly run into the first word: `12 Ibid.`, `12Ibid.`, `* See`. */
const FOOTNOTE_START = /^(?:\d{1,3}|[*†‡§¹²³⁴⁵⁶⁷⁸⁹⁰]+)(?=[\s\p{L}("“‘'])/u
/**
 * The same, allowing the marks OCR makes of a superscript number or sign (`I`, `l`, `'`, `°`), and a lettered note
 * (`a Journal of`), each before a capital or an opening quote.
 */
const OCR_FOOTNOTE_START =
  /^(?:\d{1,3}|[*†‡§¹²³⁴⁵⁶⁷⁸⁹⁰]+|[Il'’°]\s?(?=["“‘\s]*\p{Lu})|[a-e]\s(?=\p{Lu}))(?=[\s\p{L}("“‘'])/u
/**
 * Our own OCR reads a superscript note number as a stray mark as well: `! New York`, `® Bul. 195`, `YE. A. Ross` (a
 * superscript 1 before an initial). Only a line Tesseract read is tested for these.
 */
const READ_FOOTNOTE_START = /^(?:[!®©¢°*]\s?(?=["“‘]?[\p{Lu}\d])|Y(?=\p{Lu}\.))/u

const startsNote = (line: Line) =>
  OCR_FOOTNOTE_START.test(line.text) || (line.ocr === true && READ_FOOTNOTE_START.test(line.text))

/**
 * The lines that are footnotes. On each page, the candidates are the lines set smaller than the body that sit below
 * the lowest line of body text in their column. In each column they are taken from the first that starts like a note;
 * small lines above that one are a block quote that ends the page, and stay body text. The one exception is when the
 * last note of the page before stops mid-sentence: then those lines are the rest of that note and are taken too, so a
 * note that runs over the page break stays out of the body on both pages.
 *
 * Small lines directly above the first note, at the notes' own spacing, are taken as the end of the last page's note
 * as well, which covers a note that ends its page on a full stop and still goes on.
 *
 * GUESS: notes are smaller than the body by more than half a point and come below all body text; endnotes, and notes
 * set at body size, are read as body text. A note that goes on overleaf after a full stop, with no new note under
 * it, is read as body text there.
 */
function footnotes(lines: readonly Line[], body: number, leading: number) {
  const notes = new Set<Line>()
  const byPage = new Map<number, Line[]>()
  for (const line of lines) byPage.set(line.page, [...(byPage.get(line.page) ?? []), line])
  const overlaps = (a: Line, b: Line) => a.box[0] < b.box[2] && b.box[0] < a.box[2]
  // The page whose last note stopped mid-sentence, if the page just read had one.
  let open: number | undefined
  // The last page that had notes.
  let before: number | undefined
  for (const [number, page] of [...byPage].toSorted((a, b) => a[0] - b[0])) {
    const continued = open === number - 1
    open = undefined
    // An OCR layer's type sizes drift from page to page; a page with nothing at the document's body size is measured
    // against its own.
    const sized = (size: number) => page.filter((line) => Math.abs(line.size - size) <= 0.5 && line.text.length >= 20)
    const local = sized(body).length > 0 ? body : bodySize(page)
    const text = sized(local)
    if (text.length === 0) continue
    // Below every line of body text in its own column: in two columns, notes sit under one column only.
    const zone = page
      .filter(
        (line) =>
          line.size < local - 0.5 && !text.some((other) => other.box[1] < line.box[1] - 1 && overlaps(other, line)),
      )
      .filter((line) => text.some((other) => other.box[1] > line.box[1] && overlaps(other, line)))
      .toSorted((a, b) => b.box[1] - a.box[1] || a.box[0] - b.box[0])
    // Candidates that overlap sideways share a column. A short line (the last of a note, a stray footnote call) must
    // not split the lines under it into a column of their own, so a line joins every column it overlaps.
    let columns: Line[][] = []
    for (const line of zone) {
      const joins = columns.filter((lines) => lines.some((other) => overlaps(other, line)))
      columns = [...columns.filter((lines) => !joins.includes(lines)), [...joins.flat(), line]]
    }
    for (const column of columns) column.sort((a, b) => b.box[1] - a.box[1] || a.box[0] - b.box[0])
    columns.sort((a, b) => Math.min(...a.map((line) => line.box[0])) - Math.min(...b.map((line) => line.box[0])))
    let last: Line | undefined
    for (const [index, column] of columns.entries()) {
      // A note's first line can measure as body size (OCR type sizes are rough). The line right above the candidates,
      // spaced like them and tighter than body text, and starting like a note, is that first line.
      const top = column[0]!
      const pitch = column.length > 1 ? top.box[1] - column[1]!.box[1] : 0
      const above = page
        .filter((line) => !zone.includes(line) && line.box[1] > top.box[1] && overlaps(line, top))
        .toSorted((a, b) => a.box[1] - b.box[1])[0]
      if (
        above !== undefined &&
        pitch > 0 &&
        leading > 0 &&
        above.box[1] - top.box[1] <= pitch * 1.25 &&
        above.box[1] - top.box[1] < leading * 0.8 &&
        startsNote(above)
      )
        column.unshift(above)
      // The first note is the first line that starts like one. Further down than the top, that needs a second sign,
      // or a quoted list's `705 in good standing` would pass: the line before ends a sentence, or a gap wider than
      // the spacing of the lines after it sets it apart.
      const first = column.findIndex((line, at) => {
        if (!startsNote(line)) return false
        const before = column[at - 1]
        const after = column[at + 1]
        if (before === undefined || SENTENCE_END.test(before.text)) return true
        return after !== undefined && before.box[1] - line.box[1] > (line.box[1] - after.box[1]) * 1.3
      })
      // Small lines right above the first note, spaced like the notes with no gap between, are the end of a note
      // from the page before; a block quote stands off from the notes by a gap. Where that note stopped
      // mid-sentence, a column with no new note in it is its end too, from the last gap down.
      let from = first
      if (index === 0 && (continued || (first > 0 && before === number - 1))) {
        const step = (at: number) => column[at - 1]!.box[1] - column[at]!.box[1]
        const pitch = median(column.slice(1).map((_, at) => step(at + 1)))
        if (first < 0) from = column.length - 1
        else if (first > 0 && step(first) <= pitch * (continued ? 2.2 : 1.3)) from = first - 1
        while (from > 0 && from !== first && pitch > 0 && step(from) <= pitch * 1.3) from -= 1
        if (column.length === 1) from = first < 0 ? 0 : first
      }
      if (from < 0) continue
      for (const line of column.slice(from)) {
        notes.add(line)
        last = line
      }
    }
    if (last !== undefined) before = number
    if (last !== undefined && !SENTENCE_END.test(last.text)) open = number
  }
  return notes
}

/**
 * The words the document uses away from line ends, lower-cased, so a line-end hyphen can be resolved the way the
 * document itself spells the word: `counter-history` if it writes that elsewhere, `computation` if it writes that.
 *
 * Also whether the document breaks words at line ends at all. Many are set without hyphenation (a word processor's
 * default), and in those every line-end hyphen belongs to its word (`deep-seated`). Hyphenated text ends a line in a
 * hyphen often (one line in eight to one in four in the papers measured), unhyphenated text rarely (under one in
 * forty), so the document breaks words when at least one line in twenty ends in a hyphen before a lower-case letter.
 * Below that it still does if more of those hyphens join into words it uses elsewhere than stand in compounds it
 * uses elsewhere (an OCR layer that kept only a few of its line-end hyphens).
 */
function vocabulary(lines: readonly Line[]) {
  const words = new Set<string>()
  lines.forEach((line, index) => {
    const found = line.text.toLowerCase().match(/[\p{L}\p{N}]+(?:[-\u2010][\p{L}\p{N}]+)*/gu) ?? []
    const from = index > 0 && HYPHEN_END.test(lines[index - 1]!.text) ? 1 : 0
    const to = HYPHEN_END.test(line.text) ? found.length - 1 : found.length
    for (const word of found.slice(from, to)) {
      words.add(word.replace(/\u2010/g, "-"))
      for (const part of word.split(/[-\u2010]/)) words.add(part)
    }
  })
  let ends = 0
  let joined = 0
  let compound = 0
  lines.forEach((line, index) => {
    const next = lines[index + 1]
    if (next === undefined || !HYPHEN_END.test(line.text) || !/^\p{Ll}/u.test(next.text)) return
    ends += 1
    const [left, right] = halves(line.text, next.text)
    if (words.has(left + right)) joined += 1
    else if (words.has(`${left}-${right}`)) compound += 1
  })
  const hyphenates = ends * 20 >= lines.length || joined > compound
  return { words, hyphenates }
}

type Vocabulary = ReturnType<typeof vocabulary>

/** The word parts either side of a line-end hyphen, lower-cased. */
function halves(text: string, next: string): [string, string] {
  return [
    (/([\p{L}\p{N}]+)[-\u2010\u00AD]$/u.exec(text)?.[1] ?? "").toLowerCase(),
    (/^[\p{L}\p{N}]+/u.exec(next)?.[0] ?? "").toLowerCase(),
  ]
}

const HYPHEN_END = /[\p{L}\p{N}][-\u2010\u00AD]$/u

/** Joins lines into one block's text, resolving a hyphen at the end of a line. */
function builder(words: Vocabulary) {
  let text = ""
  let layout: Placed[] = []
  return {
    empty: () => text === "",
    text: () => text,
    restore(from: string, placed: Placed[]) {
      text = from
      layout = placed
    },
    take() {
      if (text === "") return undefined
      const done = { text, layout }
      text = ""
      layout = []
      return done
    },
    append(line: Line) {
      if (text === "") {
        text = line.text
        layout = [{ start: 0, end: line.text.length, page: line.page, box: line.box }]
        return
      }
      if (HYPHEN_END.test(text)) {
        const join = joinAt(text, line.text, words)
        if (join === "drop") {
          text = text.slice(0, -1)
          // The dropped hyphen was the last character of the line before; its placement ends one sooner.
          const end = layout.at(-1)
          if (end !== undefined && end.end > text.length) layout[layout.length - 1] = { ...end, end: text.length }
        } else if (join === "space") text += " "
        else if (text.endsWith("\u2010")) text = text.slice(0, -1) + "-"
      } else text += " "
      const start = text.length
      text += line.text
      layout.push({ start, end: text.length, page: line.page, box: line.box })
    },
  }
}

const TENS = /^(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)$/
const UNITS =
  /^(?:one|two|three|four|five|six|seven|eight|nine|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth)$/

/** How a line ending `left-` joins the next line: drop the hyphen, keep it with no space, or keep a space. */
function joinAt(text: string, next: string, { words, hyphenates }: Vocabulary): "drop" | "keep" | "space" {
  if (text.endsWith("\u00AD")) return "drop"
  if (/^[\p{Lu}\p{N}]/u.test(next)) return "keep"
  if (!/^\p{Ll}/u.test(next)) return "space"
  const [left, right] = halves(text, next)
  const joined = left + right
  // A compound wrapped at its first hyphen (`state-` + `of-the-art`) is looked up whole.
  const rest = (/^[\p{L}\p{N}]+(?:[-\u2010][\p{L}\p{N}]+)+/u.exec(next)?.[0] ?? "")
    .toLowerCase()
    .replace(/\u2010/g, "-")
  if (rest !== "" && words.has(`${left}-${rest}`)) return "keep"
  if (words.has(`${left}-${right}`) && !words.has(joined)) return "keep"
  if (words.has(joined)) return "drop"
  // A document that does not break words at line ends wrote this hyphen itself.
  if (!hyphenates) return "keep"
  if (TENS.test(left) && UNITS.test(right)) return "keep"
  if (left.length >= 3 && right.length >= 3 && words.has(left) && words.has(right)) return "keep"
  return "drop"
}

/**
 * Whether a paragraph ends between `previous` and `line`. A line is short when it stops well before the right edge of
 * a neighbouring line in its column, so the measure holds in one- and two-column layouts alike.
 */
function breaks(
  before: Line | undefined,
  previous: Line,
  line: Line,
  measure: { leading: number; body: number; references: boolean },
) {
  if (measure.references && REFERENCE_START.test(line.text)) return true
  // A word broken across the lines continues the paragraph, whatever the gap or font.
  if (HYPHEN_END.test(previous.text) && /^\p{Ll}/u.test(line.text)) return false
  if (Math.abs(line.size - previous.size) > 0.5) return true
  const column = (other: Line | undefined) =>
    other !== undefined && other.page === previous.page && Math.abs(other.box[0] - previous.box[0]) < measure.body * 2
  const edge = Math.max(column(before) ? before!.box[2] : 0, column(line) ? line.box[2] : 0)
  const ended = /[.!?:]["'”’)\]]*$/.test(previous.text)
  if (ended && previous.box[2] < edge - measure.body * 3) return true
  if (line.page !== previous.page) return false
  const gap = previous.box[1] - line.box[1]
  // A line above the previous one starts a new column, and continues the paragraph.
  if (gap <= 0) return false
  return measure.leading > 0 && gap > measure.leading * 1.6
}

function median(values: readonly number[]) {
  if (values.length === 0) return 0
  const sorted = values.toSorted((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

function round(value: number) {
  return Math.round(value * 100) / 100
}
