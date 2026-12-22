export * as Table from "./table.js"

import type { Canonical, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Extract } from "./extract.js"
import type { Tree } from "./tree.js"
import { Workspace } from "./workspace.js"

/**
 * What a quoted table row needs to be read: its table's title and column headings, and the row whole. A row is quoted by
 * sentence, so the quote can miss the row's own label, and it never holds what the columns are.
 *
 * Every word is copied by the program from the stored source, never written by a model and never worked out. A title
 * or a heading comes from the stored text, or, for a PDF, from the text layer of the stored file itself where the
 * extractor left the line out: a title that repeats at the top of several pages is dropped from the text as a running
 * head. What cannot be placed with confidence is left out, and the reader is told so: a wrong heading beside a right
 * figure is worse than none.
 *
 * GUESS: a row is a line that ends in two or more figures, near another such line. A table of words, or one with a single
 * column of figures, is not recognised, and its quotes carry nothing. A heading is given as the printed line it stands
 * on, not matched to a figure's column. A group's name inside the table (`Women`, `Panel B`) is not given.
 */

type Box = readonly [number, number, number, number]

/** Words of the source, exactly as stored: a span of the stored text, or a place on a page of the stored file. */
export type Part =
  | { readonly text: string; readonly in: "text"; readonly start: number; readonly end: number; readonly page?: number }
  | { readonly text: string; readonly in: "file"; readonly page?: number; readonly box?: Box }

/** One printed line, or a title over several: its parts in reading order, and their words joined for display. */
export interface Line {
  readonly text: string
  readonly parts: readonly Part[]
}

export interface Labels {
  /** Absent when the source gives none that is clearly this table's. */
  readonly title?: Line
  /** The heading lines, top to bottom. Empty when none is clearly this table's. */
  readonly headings: readonly Line[]
  /** The whole rows the quote touches, labels included. */
  readonly rows: readonly Line[]
}

/** Whether every label said to come from the stored text is in it, word for word, at the place it names. */
export function holds(text: Uint8Array, labels: Labels) {
  return [...(labels.title === undefined ? [] : [labels.title]), ...labels.headings, ...labels.rows].every((line) =>
    line.parts.every((part) => part.in === "file" || decode(text, part.start, part.end) === part.text),
  )
}

/** The labels of the table rows a span of a stored text touches; undefined when it touches none. */
export async function labels(
  store: Store.Reader,
  located: Workspace.Located,
  span: { readonly start: number; readonly end: number },
): Promise<Labels | undefined> {
  const file = () => store.readBlob(located.copy.body.blob as Canonical.Digest)
  const text = Workspace.text(store, located)
  const layout = located.tree.layout
  if (layout !== undefined) {
    const stored = layout.map((run): Cell => {
      const words = decode(text, run.start, run.end)
      return {
        box: run.box,
        page: run.page,
        part: { text: words, in: "text", start: run.start, end: run.end, page: run.page },
      }
    })
    // Most quotes are prose: the file is opened only for one that touches a row.
    if (!stored.some((cell) => touches(cell, span) && figures(cell.part.text) !== undefined)) return undefined
    const cells =
      located.copy.body.mediaType === Extract.PDF_MIME
        ? [...stored, ...(await missing(located.copy, file, layout))]
        : stored
    return fromLines(cells, span, text)
  }
  if (located.copy.body.mediaType === Extract.HTML_MIME) return fromHtml(file(), located.tree, span)
  return fromLines(textLines(text), span, text)
}

// Printed lines

interface Cell {
  readonly part: Part
  readonly page: number
  readonly box: Box
}

/** What is printed on one line of a page, left to right. */
interface Row {
  readonly cells: readonly Cell[]
  readonly text: string
  readonly page: number
  readonly box: Box
  readonly size: number
}

const FIGURE = /^[-–—−+(]*[$€£¥]?\d(?:[\d,]*\d)?(?:\.\d+)?%?\)?[*†‡§]*$|^[-–—−+(]*[$€£¥]?\.\d+%?\)?[*†‡§]*$/
/** What a table prints where it has no figure. */
const EMPTY = /^(?:[-–—−]+|n\/?a\.?|\(\d\)|\.\.)$/i
const YEAR = /^(?:1[89]|20)\d\d$/
const CAPTION =
  /^(?:(?:supplementary|supplemental|appendix|online)\s+)?(?:table|exhibit|tabla|tableau|tabelle|tabela|tabella)\s+(?:[A-Z]{1,2}[-.]?)?(?:\d+(?:[-.]\d+)*[a-z]?|[IVXL]+)(?:\s*[.:–—-]|\s+(?=[\p{Lu}\d([“"])|\s*$)/iu
/** The same words in a sentence: `Table 2 summarizes`. The flag that lets TABLE through would let these through too. */
const SENTENCE = /^\S+\s+\S+\s+\p{Ll}/u

const wordsOf = (text: string) =>
  text
    .replace(/\|/g, " ")
    .replace(/(?:\s?[.·…]){3,}/g, " ")
    .split(/\s+/)
    .filter((word) => word !== "")

/** The figures a table row ends in, at least two cells with a figure among them; undefined for any other line. */
function figures(text: string) {
  const words = wordsOf(text)
  const last = words.findLastIndex((word) => !FIGURE.test(word) && !EMPTY.test(word))
  const cells = words.slice(last + 1)
  if (cells.length < 2 || !cells.some((word) => FIGURE.test(word) && !/^\(\d\)$/.test(word))) return undefined
  // Years, or column numbers, are a heading.
  if (cells.every((word) => YEAR.test(word) || /^\(\d\)$/.test(word))) return undefined
  return cells
}

const touches = (cell: Cell, span: { readonly start: number; readonly end: number }) =>
  cell.part.in === "text" && cell.part.start < span.end && cell.part.end > span.start

const overlap = (a: Box, b: Box) => Math.min(a[2], b[2]) - Math.max(a[0], b[0])

function fromLines(cells: readonly Cell[], span: { start: number; end: number }, text: Uint8Array): Labels | undefined {
  const byPage = Map.groupBy(cells, (cell) => cell.page)
  const pages = new Map<number, Row[]>()
  const page = (number: number) => pages.get(number) ?? pages.set(number, rowsOf(byPage.get(number) ?? [])).get(number)!
  // A caption between two tables belongs to one of them. Which, the document's other captions say, if they agree.
  const sides = new Set<"above" | "below">()
  const found = [...new Set(cells.filter((cell) => touches(cell, span)).map((cell) => cell.page))].flatMap((number) => {
    const rows = page(number)
    return rows
      .filter((row) => figures(row.text) !== undefined && row.cells.some((cell) => touches(cell, span)))
      .map((row) => {
        const column = rows.filter((other) => overlap(other.box, row.box) > 0)
        return { rows, column, at: column.indexOf(row) }
      })
  })
  // One line of figures alone is a sentence, a date or a page of numbers, not a table.
  const quoted = found.filter(({ column, at }) =>
    column.some((row, index) => index !== at && Math.abs(index - at) <= 5 && figures(row.text) !== undefined),
  )
  if (quoted.length === 0) return undefined
  for (const each of byPage.keys()) {
    const lines = page(each)
    for (const row of lines) {
      const near = lines.filter((other) => overlap(other.box, row.box) > 0)
      const index = near.indexOf(row)
      const side = isCaption(near, index) ? sideOf(near, index) : undefined
      if (side === "above" || side === "below") sides.add(side)
    }
  }
  const named = quoted.map((row) => labelsAt(row, sides, text))
  const title = agreed(named.map((labels) => (labels.title === undefined ? [] : [labels.title])))
  return {
    ...(title[0] === undefined ? {} : { title: title[0] }),
    headings: agreed(named.map((labels) => labels.headings)),
    rows: quoted.flatMap(({ column, at }) =>
      [...wrapped(column, at), column[at]!].map((row) => joined([row], " ", text)),
    ),
  }
}

/** The lines every quoted row has over it. Rows of two tables share none, and one table's are not given to the other. */
const agreed = (each: readonly (readonly Line[])[]) => {
  const words = (lines: readonly Line[]) => lines.map((line) => line.text).join("\n")
  return each.every((lines) => words(lines) === words(each[0]!)) ? each[0]! : []
}

const titleAt = (rows: readonly Row[], caption: Row) => {
  const near = rows.filter((row) => overlap(row.box, caption.box) > 0)
  return near.slice(near.indexOf(caption), titleEnd(near, near.indexOf(caption)))
}

/** The title and headings of the table a row is in. */
function labelsAt(
  { rows, column, at }: { readonly rows: readonly Row[]; readonly column: readonly Row[]; readonly at: number },
  sides: ReadonlySet<"above" | "below">,
  text: Uint8Array,
): Pick<Labels, "title" | "headings"> {
  const above = captionAbove(column, at)
  const below = captionBelow(column, at)
  const ours = (caption: number | undefined, side: "above" | "below") => {
    if (caption === undefined) return false
    const own = sideOf(column, caption)
    return own === side || (own === "both" && sides.size === 1 && sides.has(side))
  }
  const top = ours(above, "above")
  const bottom = ours(below, "below")
  const caption = top === bottom ? undefined : top ? above! : below!
  // A caption's short last line need not reach over the row, so it is read by what is under the caption itself.
  const title = caption === undefined ? [] : titleAt(rows, column[caption]!)
  const from =
    caption === undefined || caption !== above
      ? undefined
      : caption + column.filter((row) => title.includes(row)).length
  const headings =
    from === undefined
      ? over(column, at, caption !== undefined)
      : column.slice(from, Math.max(from, labelled(column, firstOf(column, from))))
  return {
    ...(caption === undefined ? {} : { title: joined(title, " ", text) }),
    headings: stacked(headings.filter((row) => /[\p{L}\p{N}]/u.test(row.text))),
  }
}

/** A page's lines from the top down. Pieces printed side by side are one line, except across the gutter of two columns. */
function rowsOf(cells: readonly Cell[]): Row[] {
  if (cells.length === 0) return []
  const left = Math.min(...cells.map((cell) => cell.box[0]))
  const right = Math.max(...cells.map((cell) => cell.box[2]))
  const middle = (left + right) / 2
  const wide = cells.filter((cell) => cell.box[2] - cell.box[0] > (right - left) * 0.35)
  const twoColumns =
    wide.filter((cell) => cell.box[2] <= middle).length >= 8 && wide.filter((cell) => cell.box[0] >= middle).length >= 8
  const side = (box: Box) => (!twoColumns ? 0 : box[2] <= middle ? 1 : box[0] >= middle ? 2 : 0)
  const groups: Cell[][] = []
  for (const cell of cells.toSorted((a, b) => b.box[1] - a.box[1])) {
    const size = cell.box[3] - cell.box[1]
    const group = groups.findLast(
      (group) =>
        side(group[0]!.box) === side(cell.box) &&
        group[0]!.box[1] - cell.box[1] < Math.min(size, group[0]!.box[3] - group[0]!.box[1]) * 0.4,
    )
    if (group === undefined) groups.push([cell])
    else group.push(cell)
  }
  return groups.map((group) => {
    const sorted = group.toSorted((a, b) => a.box[0] - b.box[0])
    return {
      cells: sorted,
      text: sorted.map((cell) => cell.part.text).join(" "),
      page: sorted[0]!.page,
      box: [
        sorted[0]!.box[0],
        Math.min(...sorted.map((cell) => cell.box[1])),
        Math.max(...sorted.map((cell) => cell.box[2])),
        Math.max(...sorted.map((cell) => cell.box[3])),
      ],
      size: Math.max(...sorted.map((cell) => cell.box[3] - cell.box[1])),
    }
  })
}

/** The distance between the baselines of a line and the one under it. */
const pitch = (rows: readonly Row[], index: number) => rows[index]!.box[1] - rows[index + 1]!.box[1]
/** Whether a line and the one under it can be of one table: wider white space than this parts two things on a page. */
const together = (rows: readonly Row[], index: number) =>
  pitch(rows, index) <= Math.max(40, 5 * Math.max(rows[index]!.size, rows[index + 1]!.size))

/** A line of running text: many words, most of the width around it, and no row of figures. */
function prose(rows: readonly Row[], index: number) {
  const row = rows[index]!
  if (figures(row.text) !== undefined || /^[[(]/.test(row.text)) return false
  const width = Math.max(...rows.slice(Math.max(0, index - 6), index + 7).map((other) => other.box[2] - other.box[0]))
  // Headings printed side by side can hold as many words as a sentence, so each piece is counted by itself.
  return row.cells.some(
    (cell) =>
      (cell.part.text.match(/\p{L}{2,}/gu) ?? []).length >= 7 &&
      (cell.part.text.match(/(?<!\p{L})\p{Ll}{2,}/gu) ?? []).length >= 4 &&
      cell.box[2] - cell.box[0] >= width * 0.6,
  )
}

function isCaption(rows: readonly Row[], index: number) {
  const row = rows[index]!
  if (!CAPTION.test(row.text) || (SENTENCE.test(row.text) && !/^\S+\s+\S+[.:]/.test(row.text))) return false
  // A sentence can break before `Table 7.`: then the line sits right under the text it goes on from.
  const over = rows[index - 1]
  return (
    over === undefined ||
    pitch(rows, index - 1) > row.size * 1.5 ||
    figures(over.text) !== undefined ||
    !prose(rows, index - 1)
  )
}

/** The line after a caption's last: a caption runs on while its lines are full, set alike and evenly spaced. */
function titleEnd(rows: readonly Row[], caption: number) {
  const width = Math.max(...rows.slice(caption, caption + 12).map((row) => row.box[2]))
  let end = caption + 1
  while (end < rows.length) {
    const last = rows[end - 1]!
    const next = rows[end]!
    const full = last.box[2] >= width - (width - last.box[0]) * 0.15
    if (!full || figures(next.text) !== undefined || isCaption(rows, end)) break
    // A raised mark makes its line a little taller, so sizes are alike, not equal. A bracket opens a note on the units.
    if (
      /^[[(]/.test(next.text) ||
      Math.abs(next.size - last.size) > last.size * 0.25 ||
      pitch(rows, end - 1) > last.size * 1.6 ||
      next.cells.length > 1 ||
      /\S(?:\s{2,}|\s*\|\s*)\S/.test(next.text)
    )
      break
    end += 1
  }
  return end
}

const firstOf = (rows: readonly Row[], from: number) => {
  const found = rows.findIndex((row, index) => index >= from && figures(row.text) !== undefined)
  return found === -1 ? rows.length : found
}

/** The caption over a row, with nothing but its table between them. */
function captionAbove(rows: readonly Row[], at: number) {
  for (let index = at - 1; index >= 0 && together(rows, index); index--) {
    if (!isCaption(rows, index)) continue
    return rows.slice(titleEnd(rows, index), at).some((_, step) => prose(rows, titleEnd(rows, index) + step))
      ? undefined
      : index
  }
  return undefined
}

/** The caption under a row, with nothing but its table between them. */
function captionBelow(rows: readonly Row[], at: number) {
  for (let index = at + 1; index < rows.length && together(rows, index - 1); index++) {
    if (isCaption(rows, index)) return index
    if (prose(rows, index)) return undefined
  }
  return undefined
}

/** On which side of its table a caption stands, by where rows of figures are: `both` between two tables. */
function sideOf(rows: readonly Row[], caption: number): "above" | "below" | "both" | undefined {
  const look = (from: number, step: 1 | -1) => {
    for (let index = from; index >= 0 && index < rows.length; index += step) {
      if (!together(rows, step === 1 ? index - 1 : index) || isCaption(rows, index) || prose(rows, index)) return false
      if (figures(rows[index]!.text) !== undefined) return true
    }
    return false
  }
  const under = look(titleEnd(rows, caption), 1)
  const over = look(caption - 1, -1)
  return under && over ? "both" : under ? "above" : over ? "below" : undefined
}

/**
 * The heading lines right over a table whose caption is not above it. Without a caption at all, only a line of several
 * pieces set apart counts: one piece can as well be the end of a paragraph or a section's name.
 */
function over(rows: readonly Row[], at: number, captioned: boolean) {
  let first = at
  for (let index = at - 1; index >= 0 && together(rows, index); index--) {
    if (isCaption(rows, index) || prose(rows, index)) break
    if (figures(rows[index]!.text) !== undefined) first = index
  }
  let from = labelled(rows, first)
  while (from > 0 && pitch(rows, from - 1) <= rows[from - 1]!.size * 2.5) {
    const row = rows[from - 1]!
    if (isCaption(rows, from - 1) || prose(rows, from - 1) || /\p{L}[.;:]$/u.test(row.text)) break
    if (!captioned && row.cells.length < 2) break
    from -= 1
  }
  return rows.slice(from, Math.max(from, labelled(rows, first)))
}

/**
 * Heading rows as a reader sees them: `Percent`, `of` and `employed` set under each other are one heading, when each
 * is over or under one piece only and no wider space parts them. The words and their places are the pieces' own.
 */
function stacked(rows: readonly Row[]): Line[] {
  // A line of one piece is a heading over the whole table, or the table's columns read as one: neither is stacked.
  const pieces = rows
    .flatMap((row) => row.cells.map((cell) => ({ cell, alone: row.cells.length === 1 })))
    .toSorted((a, b) => b.cell.box[1] - a.cell.box[1])
  const under = (a: (typeof pieces)[number], b: (typeof pieces)[number]) => {
    const drop = a.cell.box[1] - b.cell.box[1]
    const height = Math.max(a.cell.box[3] - a.cell.box[1], b.cell.box[3] - b.cell.box[1])
    return !a.alone && !b.alone && drop > height * 0.5 && drop <= height * 1.5 && overlap(a.cell.box, b.cell.box) > 0
  }
  const blocks: { cells: Cell[] }[] = []
  const held = new Map<Cell, { cells: Cell[] }>()
  for (const piece of pieces) {
    const above = pieces.filter((other) => under(other, piece))
    const only = above.length === 1 && pieces.filter((other) => under(above[0]!, other)).length === 1
    const block = only ? held.get(above[0]!.cell)! : { cells: [] }
    if (!only) blocks.push(block)
    block.cells.push(piece.cell)
    held.set(piece.cell, block)
  }
  const spans = blocks.map(({ cells }) => ({
    cells,
    low: cells.at(-1)!.box[1],
    high: cells[0]!.box[3],
    left: cells[0]!.box[0],
  }))
  const lines: (typeof spans)[] = []
  for (const block of spans.toSorted((a, b) => b.high + b.low - (a.high + a.low))) {
    const beside = (other: (typeof spans)[number]) =>
      Math.min(other.high, block.high) - Math.max(other.low, block.low) >=
      Math.min(other.high - other.low, block.high - block.low) * 0.6
    const line = lines.at(-1)
    if (line?.some(beside)) line.push(block)
    else lines.push([block])
  }
  return lines.map((line) => {
    const sorted = line.toSorted((a, b) => a.left - b.left)
    return {
      text: sorted.map(({ cells }) => cells.map((cell) => cell.part.text).join(" ")).join(" | "),
      parts: sorted.flatMap(({ cells }) => cells.map((cell) => cell.part)),
    }
  })
}

/** Where a row starts, its label's first lines included. */
const labelled = (rows: readonly Row[], at: number) => (at >= rows.length ? at : at - wrapped(rows, at).length)

/** The start of a row's label where it runs over lines: `Life, physical, and social science` over `occupations 1,679`. */
function wrapped(rows: readonly Row[], at: number) {
  let from = at
  while (from > 0 && /^\p{Ll}/u.test(rows[from]!.text)) {
    const over = rows[from - 1]!
    if (figures(over.text) !== undefined || prose(rows, from - 1) || pitch(rows, from - 1) > over.size * 1.6) break
    if (over.cells.length > 1 || Math.abs(over.box[0] - rows[from]!.box[0]) > over.size * 2) break
    from -= 1
  }
  return rows.slice(from, at)
}

/** Lines as one. Where their words are one stretch of the stored text, they are that stretch, hyphens resolved. */
function joined(rows: readonly Row[], separator: string, text: Uint8Array): Line {
  const parts = rows.flatMap((row) => row.cells.map((cell) => cell.part))
  const adjacent = parts.every((part, index) => {
    const before = parts[index - 1]
    return (
      part.in === "text" &&
      (before === undefined || (before.in === "text" && part.start - before.end >= 0 && part.start - before.end <= 1))
    )
  })
  const start = parts[0]!
  const end = parts.at(-1)!
  return {
    text:
      separator === " " && adjacent && start.in === "text" && end.in === "text"
        ? decode(text, start.start, end.end)
        : parts.map((part) => part.text).join(separator),
    parts,
  }
}

const decoder = new TextDecoder()
const encoder = new TextEncoder()
const decode = (text: Uint8Array, start: number, end: number) => decoder.decode(text.subarray(start, end))

/** The lines of a text without pages, placed as if set in type, a line a row. */
function textLines(text: Uint8Array): Cell[] {
  let start = 0
  return decoder
    .decode(text)
    .split("\n")
    .flatMap((raw, index) => {
      const from = start
      start += encoder.encode(raw).length + 1
      if (raw.trim() === "") return []
      const words = raw.trim()
      const lead = encoder.encode(raw.slice(0, raw.indexOf(words))).length
      const at = from + lead
      return [
        {
          page: 0,
          box: [0, -index * 10, words.length, 8 - index * 10] as Box,
          part: { text: words, in: "text" as const, start: at, end: at + encoder.encode(words).length },
        },
      ]
    })
}

// What a PDF's stored text leaves out

/** Words of the file by its digest, most recently read last: a run quotes a source many times. */
const files = new Map<string, Promise<Cell[]>>()
const KEPT = 8

/** The words of the stored file that are not in its stored text, each with its place on the page. */
async function missing(
  copy: ResearchRecord.Revision<"copy">,
  file: () => Uint8Array,
  layout: readonly Tree.Placed[],
): Promise<Cell[]> {
  const digest = copy.body.blob
  const reading = files.get(digest) ?? wordsIn(file())
  files.delete(digest)
  files.set(digest, reading)
  for (const key of files.keys()) {
    if (files.size <= KEPT) break
    files.delete(key)
  }
  const boxes = Map.groupBy(layout, (run) => run.page)
  // A file that cannot be read again adds nothing; the stored text still stands.
  return (await reading.catch(() => [])).filter((cell) => {
    const x = (cell.box[0] + cell.box[2]) / 2
    const y = (cell.box[1] + cell.box[3]) / 2
    return !(boxes.get(cell.page) ?? []).some(({ box }) => box[0] <= x && x <= box[2] && box[1] <= y && y <= box[3])
  })
}

/**
 * The text layer of a PDF as printed, page by page, with nothing dropped. Read apart from `Pdf.blocks`, whose output is
 * frozen and is the text quotes are cut from.
 */
async function wordsIn(bytes: Uint8Array): Promise<Cell[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs")
  globalThis.pdfjsWorker ??= await import("pdfjs-dist/legacy/build/pdf.worker.mjs")
  const task = getDocument({ data: new Uint8Array(bytes), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
  const cells: Cell[] = []
  try {
    const document = await task.promise
    for (let page = 1; page <= document.numPages; page++) {
      const opened = await document.getPage(page)
      const content = await opened.getTextContent()
      let last: { text: string; box: [number, number, number, number] } | undefined
      const push = () => {
        if (last === undefined) return
        const text = last.text.replace(/\s+/g, " ").trim()
        if (text !== "") cells.push({ page, box: last.box, part: { text, in: "file", page, box: last.box } })
        last = undefined
      }
      for (const item of content.items) {
        if (!("str" in item) || item.str.trim() === "") continue
        const [, turn, , tall, x, y] = item.transform as number[]
        const size = Math.abs(tall!)
        // Text set on its side is not on any line of the page.
        if (Math.abs(turn!) > 0.01 || size === 0) continue
        const box = [x!, y!, x! + item.width, y! + size].map((value) => Math.round(value * 100) / 100) as [
          number,
          number,
          number,
          number,
        ]
        const gap = last === undefined ? 0 : box[0] - last.box[2]
        const tallest = last === undefined ? size : Math.max(size, last.box[3] - last.box[1])
        // A space's width or so apart is one piece; further apart, the next column's. A small raised mark set right after
        // a word is a note's, and belongs to the word.
        const raised = last !== undefined && size < tallest * 0.85 && gap < size * 0.5
        if (
          last !== undefined &&
          Math.abs(box[1] - last.box[1]) < tallest * (raised ? 0.7 : 0.3) &&
          gap > -tallest * 0.3 &&
          gap < tallest
        ) {
          last.text += (gap > size * 0.15 && !raised ? " " : "") + item.str
          last.box = [last.box[0], Math.min(last.box[1], box[1]), box[2], Math.max(last.box[3], box[3])]
          continue
        }
        push()
        last = { text: item.str, box }
      }
      push()
      opened.cleanup()
    }
  } finally {
    await task.destroy()
  }
  return cells
}

// HTML

/**
 * The labels of a cell quoted from a page: its markup says what is a caption, a heading and a row. The stored text keeps
 * each cell as a block, so the table is the one whose cells, read in order, are the blocks around the quote.
 */
function fromHtml(bytes: Uint8Array, tree: Tree.Structure, span: { start: number; end: number }): Labels | undefined {
  const nodes = tree.nodes.filter((node) => node.kind !== "sentence")
  const at = nodes.findIndex((node) => node.start < span.end && node.end > span.start)
  if (at === -1) return undefined
  const source = decoder.decode(bytes).replace(/<!--[\s\S]*?-->/g, " ")
  const read = (html: string) =>
    (Extract.blocksOf(Extract.HTML_MIME, encoder.encode(html)) ?? []).map((block) => block.text)
  // Innermost tables only: a table that holds tables is a page's layout.
  for (const [html] of source.matchAll(/<table\b(?:(?!<table\b)[\s\S])*?<\/table\s*>/gi)) {
    const words = read(html)
    if (words.length === 0) continue
    for (let from = Math.max(0, at - words.length + 1); from <= at; from++) {
      if (!words.every((word, index) => nodes[from + index]?.text === word)) continue
      let next = from
      const take = (inner: string): Line => {
        const parts = read(inner).map((): Part => {
          const node = nodes[next++]!
          return { text: node.text, in: "text", start: node.start, end: node.end }
        })
        return { text: parts.map((part) => part.text).join(" | "), parts }
      }
      const caption = /<caption\b[^>]*>([\s\S]*?)<\/caption\s*>/i.exec(html)
      const title = caption === null ? undefined : take(caption[1]!)
      const head = html.search(/<\/thead\s*>/i)
      const rows = [...html.matchAll(/<tr\b[^>]*>([\s\S]*?)(?=<\/tr\s*>|<tr\b|<\/table\s*>)/gi)].map((row) => ({
        line: take(row[1]!),
        heading: row.index < head || (/<th\b/i.test(row[1]!) && !/<td\b/i.test(row[1]!)),
      }))
      // Words outside a caption or a row would shift every cell after them.
      if (next !== from + words.length) return undefined
      const quoted = rows.filter(
        ({ line, heading }) =>
          !heading && line.parts.some((part) => part.in === "text" && part.start < span.end && part.end > span.start),
      )
      if (quoted.length === 0) return undefined
      const body = rows.findIndex((row) => !row.heading && row.line.parts.length > 0)
      const named = title !== undefined && title.parts.length > 0 ? title : nodeTitle(nodes[from - 1])
      return {
        ...(named === undefined ? {} : { title: named }),
        headings: rows.slice(0, body).flatMap(({ line }) => (line.parts.length === 0 ? [] : [line])),
        rows: quoted.map(({ line }) => line),
      }
    }
  }
  return undefined
}

/** The block right before a table, when it is a caption. */
function nodeTitle(node: Tree.Node | undefined): Line | undefined {
  if (node === undefined || !CAPTION.test(node.text) || (SENTENCE.test(node.text) && !/^\S+\s+\S+[.:]/.test(node.text)))
    return undefined
  return { text: node.text, parts: [{ text: node.text, in: "text", start: node.start, end: node.end }] }
}
