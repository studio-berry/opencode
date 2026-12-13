export * as Title from "./title.js"

import type { Extract } from "./extract.js"

/**
 * Proposes a PDF's title from the PDF itself (#159), without a model: its XMP `dc:title` or Info `Title` when the
 * opening of its text carries that title, else the largest type on its first page. A guess from layout, so it is
 * recorded with how it was read, and a citation service's title replaces it whenever one is had.
 */
export const SCHEMA = "library-pdf-title@1"
export const TRANSFORMATION = "library.pdf-title@1"

/** The thresholds below, recorded with every proposal so a reader knows what was applied. */
export const RULES = {
  /** Pages whose text is the opening a metadata title must be found in. */
  openingPages: 2,
  /**
   * Pages a layout title is looked for on. Only the first: on later pages the largest type is a section heading, and
   * a title that is not on page 1 is behind a cover sheet, which names it in body type if at all.
   */
  layoutPages: 1,
  /** A title starts in this top share of the page's text, measured from its highest line to its lowest. */
  topShare: 0.45,
  /** A line longer than this is a paragraph's, whatever its type size says. */
  maxLineChars: 120,
  /** Share of a title line's characters, spaces aside, that are letters: less is a formula, a table or a figure. */
  letterShare: 0.7,
  /** A layout title's type must be at least this much larger than the page's body type, as a ratio and in points. */
  layoutRatio: 1.04,
  layoutPoints: 0.4,
  /** Lines this close to the largest size (points) are one title wrapped over lines. */
  sizeTolerance: 0.3,
  /** Lines of a wrapped title are at most this many of their own heights apart, baseline to baseline. */
  lineGap: 1.6,
  /** A page with more distinct type sizes (to a tenth of a point) than this share of its lines is OCR's guess at sizes. */
  noisyShare: 0.4,
  /** A title has at least this many words, and at most this many. */
  minWords: 2,
  maxWords: 40,
  /** Records asked of Crossref by the title, each compared with the copy in turn. */
  searchRows: 3,
} as const

export type Method = "xmp" | "info" | "layout"

export interface Metadata {
  /** The Info dictionary's `Title`. */
  readonly info?: string
  /** The XMP packet's `dc:title`. */
  readonly xmp?: string
}

export interface Proposal {
  readonly title: string
  readonly method: Method
  /** Whether the opening of the text carries the title as a phrase. Always true for a layout title. */
  readonly confirmed: boolean
}

/** What was read and why each candidate was taken or left, as the artifact records it. */
export interface Considered {
  readonly proposal?: Proposal
  readonly candidates: readonly { readonly method: Method; readonly value: string; readonly outcome: string }[]
}

/** The title proposed from a PDF's metadata and the blocks its text was read into. */
export function propose(metadata: Metadata, blocks: readonly Extract.Block[], ocr: readonly number[] = []): Considered {
  const opening = words(openingText(blocks))
  const candidates: { method: Method; value: string; outcome: string }[] = []
  let proposal: Proposal | undefined
  for (const method of ["xmp", "info"] as const) {
    const raw = metadata[method]
    if (raw === undefined) continue
    const value = clean(raw)
    const junk = junkOf(value)
    const outcome =
      junk !== undefined
        ? `left: ${junk}`
        : opening.length === 0
          ? "left: the copy has no text to find it in"
          : !found(value, opening)
            ? "left: the opening of the text does not carry it"
            : proposal !== undefined
              ? "left: an earlier candidate was taken"
              : "taken"
    candidates.push({ method, value, outcome })
    if (outcome === "taken") proposal = { title: value, method, confirmed: true }
  }
  const layout = fromLayout(blocks, ocr)
  if (layout !== undefined) {
    const outcome = proposal !== undefined ? "left: a metadata title the text carries was taken" : "taken"
    candidates.push({ method: "layout", value: layout, outcome })
    if (proposal === undefined) proposal = { title: layout, method: "layout", confirmed: true }
  }
  return { ...(proposal === undefined ? {} : { proposal }), candidates }
}

/** Why a metadata title is not a title: a file name, a program's default, or too few or too many words. */
export function junkOf(value: string): string | undefined {
  if (value === "") return "it is empty"
  if (/\.(docx?|pdf|tex|dvi|ps|rtf|odt|indd|qxd|qxp|p65|pm\d|wpd|txt|xml|html?)\b/i.test(value))
    return "it is a file name"
  // Whole placeholders only: "Paper money and inflation" is a title, "Paper" is not.
  if (
    /^microsoft (word|powerpoint|excel)\b/i.test(value) ||
    /^(untitled( document)?|title|document|paper|article|manuscript|layout \d+|slide \d+)$/i.test(value)
  )
    return "it is a program's default"
  if (/^[\w-]+$/.test(value) && /[_\d]/.test(value)) return "it is an identifier"
  if (venue(value)) return "it names a journal or series"
  const count = words(value).length
  if (count < RULES.minWords) return "it has too few words"
  if (count > RULES.maxWords) return "it has too many words"
  return undefined
}

/**
 * The largest type on the first page that has any above the body's size: its lines in reading order, joined while
 * they stay that size and close together. Undefined when no line stands out from the body type.
 */
export function fromLayout(blocks: readonly Extract.Block[], ocr: readonly number[] = []): string | undefined {
  const all = lines(blocks)
  for (let page = 1; page <= RULES.layoutPages; page++) {
    const on = all.filter((line) => line.page === page)
    if (on.length === 0) continue
    // What follows a digital library's cover is most often its scan, whose text layer is OCR's: no layout to read.
    if (on.some((line) => COVER.test(line.text))) return undefined
    // OCR guesses each line's size from a scan, so its largest line is a stamp or a header as often as a title.
    if (ocr.includes(page)) continue
    const body = bodySize(on)
    // A text layer laid over a scan gives each line the size it guessed: no size there stands out for a reason.
    // Only lines near the body size count: a cover's few large lines are each their own size for a reason.
    const near = on.filter((line) => Math.abs(line.size - body) <= body * 0.25)
    const sizes = new Set(near.map((line) => Math.round(line.size * 10))).size
    if (near.length >= 8 && sizes > near.length * RULES.noisyShare) continue
    const candidates = on.filter((line) => plausible(line.text))
    if (candidates.length === 0) continue
    const largest = Math.max(...candidates.map((line) => line.size))
    if (largest < body * RULES.layoutRatio || largest - body < RULES.layoutPoints) continue
    const start = on.findIndex((line) => plausible(line.text) && largest - line.size <= RULES.sizeTolerance)
    // An inline formula can make a body line look large; a title sits near the top of the page's text.
    const top = Math.max(...on.map((line) => line.box[1]))
    const bottom = Math.min(...on.map((line) => line.box[1]))
    if (top - on[start]!.box[1] > (top - bottom) * RULES.topShare) continue
    // A title starts with a capital, or a number and a capitalised word; anything else is a line broken off
    // something else ("ns HISTORY", "2 dt, for every").
    if (!/^["“‘']?(\p{Lu}|\d+\s+\p{Lu})/u.test(on[start]!.text)) continue
    const main = run(on, start)
    // A subtitle set right under the title in smaller type that still stands out from the body belongs to it.
    const next = on[start + main.length]
    const last = main.at(-1)!
    const subtitle =
      next !== undefined &&
      plausible(next.text) &&
      !BYLINE.test(next.text) &&
      next.size >= body * RULES.layoutRatio &&
      next.size - body >= RULES.layoutPoints &&
      last.box[1] >= next.box[1] &&
      last.box[1] - next.box[1] <= last.size * RULES.lineGap
        ? run(on, start + main.length)
        : []
    const head = clean(join(main.map((line) => line.text)))
    const value =
      subtitle.length === 0
        ? head
        : `${head}${/[:?!.]$/.test(head) ? " " : ": "}${clean(join(subtitle.map((line) => line.text)))}`
    if (words(value).length >= RULES.minWords && words(value).length <= RULES.maxWords) return value
  }
  return undefined
}

/** The line at `start` and those after it that continue it: the same size, close below it, not a byline. */
function run(on: readonly Line[], start: number) {
  const taken = [on[start]!]
  for (const line of on.slice(start + 1)) {
    const last = taken.at(-1)!
    const close = last.box[1] - line.box[1] <= last.size * RULES.lineGap && last.box[1] >= line.box[1]
    if (Math.abs(line.size - last.size) > RULES.sizeTolerance || !close || BYLINE.test(line.text)) break
    taken.push(line)
  }
  return taken
}

interface Line {
  readonly text: string
  readonly page: number
  readonly size: number
  readonly box: readonly [number, number, number, number]
}

/** Every placed run as a line with its size: a run's box is as tall as its type (see `Pdf.blocks`). */
function lines(blocks: readonly Extract.Block[]): Line[] {
  return blocks.flatMap((block) =>
    (block.layout ?? []).map((run) => ({
      text: block.text.slice(run.start, run.end).trim(),
      page: run.page,
      size: run.box[3] - run.box[1],
      box: run.box,
    })),
  )
}

/** A page a digital library puts in front of the work, which names the library rather than the work. */
// Only a cover sheet's own words: a page's download footer ("This content downloaded from ... JSTOR Terms") is not one.
const COVER =
  /Early Journal Content on JSTOR|JSTOR is a (not-for-profit|digital library)|Your use of the JSTOR archive/i

/** A line that opens a front-matter label rather than a title. */
const LABEL =
  /^(original |research |review )?(article|artículo|articolo|artigo|review|book review|editorial|abstract|resumen|resumo|riassunto|r[ée]sum[ée]|keywords?|key words|palabras clave|parole chiave|palavras-chave|received|accepted|published|recibido|aceptado)\b/i

/** A line naming an author's institution, which a title set in the same type runs straight into. */
const BYLINE =
  /^(by|por|par|di|von)\s|\b(universit\w*|universidad|università|université|college|institute|institut\w*|school of|école|department|centre|center for|faculty|facultad|academy)\b/i

/** A short name of a journal or series: "Foucault Studies", "International Gramsci Journal". */
function venue(text: string) {
  return (
    words(text).length <= 6 &&
    !/[:?]/.test(text) &&
    /\b(journal|review|quarterly|studies|annals|bulletin|proceedings|transactions|magazine|letters|revista|rivista|zeitschrift|cuadernos|working papers?)\b/i.test(
      text,
    )
  )
}

/** A line that could be part of a title: words, not a DOI, an address, a label, a venue or letters spaced apart. */
function plausible(text: string) {
  if (!/[\p{L}]{3,}/u.test(text) || text.length > RULES.maxLineChars) return false
  if (/^(by|por|par)\s/i.test(text)) return false
  // arXiv's identifier stamp, set sideways down the margin of page 1 in large type.
  if (/arXiv:\s?\d{4}\.\d{4,5}/.test(text)) return false
  const visible = text.replace(/\s/g, "")
  if ((visible.match(/\p{L}/gu)?.length ?? 0) < visible.length * RULES.letterShare) return false
  if (/doi\.org|https?:|www\.|@|©|\bissn\b|\bvol(ume)?\.?\s*\d/i.test(text)) return false
  if (LABEL.test(text.trim()) || venue(text)) return false
  const tokens = words(text)
  // OCR of a scan, or letter-spaced type, reads as single letters: "W ilm ington", "S e v e n t h".
  if (tokens.filter((token) => token.length === 1).length > tokens.length * 0.3) return false
  return true
}

function join(parts: readonly string[]) {
  return parts.reduce(
    (all, part) => (/[a-z]-$/.test(all) ? all.slice(0, -1) + part : all === "" ? part : `${all} ${part}`),
    "",
  )
}

/** The size most of a page's letters are set in, to a tenth of a point. */
function bodySize(lines: readonly Line[]) {
  const letters = new Map<number, number>()
  for (const line of lines) {
    const size = Math.round(line.size * 10) / 10
    letters.set(size, (letters.get(size) ?? 0) + line.text.length)
  }
  return [...letters].reduce((best, entry) => (entry[1] > best[1] ? entry : best), [0, -1])[0]
}

function clean(value: string) {
  return value
    .normalize("NFKC")
    .replace(/[\u0000-\u001f​﻿]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*[*∗†‡]+$/, "")
    .replace(/[.,;:]+$/, "")
}

function openingText(blocks: readonly Extract.Block[]) {
  return blocks
    .filter((block) => (block.layout?.[0]?.page ?? Infinity) <= RULES.openingPages)
    .map((block) => block.text)
    .join("\n")
}

/** Lower-cased words, accents kept, so a title and a text compare word for word. */
export function words(text: string) {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      // A word broken at a line end and rejoined with its hyphen is the same word as the unbroken one.
      .replace(/(\p{L})-\s+(\p{L})/gu, "$1$2")
      .match(/[\p{L}\p{N}]+/gu) ?? []
  )
}

/** Whether the title's words occur in the text in order and next to each other. */
function found(title: string, text: readonly string[]) {
  const wanted = words(title)
  if (wanted.length === 0) return false
  outer: for (let at = 0; at + wanted.length <= text.length; at++) {
    for (let index = 0; index < wanted.length; index++) if (text[at + index] !== wanted[index]) continue outer
    return true
  }
  return false
}
