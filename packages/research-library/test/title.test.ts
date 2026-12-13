import { describe, expect, test } from "bun:test"
import type { Extract } from "../src/extract.js"
import { Title } from "../src/title.js"

/** A page of lines, each its own block placed at a baseline `y` in type of `size` points, the box as tall as the type. */
function page(lines: readonly { size: number; y: number; text: string; page?: number }[]): Extract.Block[] {
  return lines.map((line) => ({
    kind: "paragraph" as const,
    text: line.text,
    layout: [
      { start: 0, end: line.text.length, page: line.page ?? 1, box: [72, line.y, 500, line.y + line.size] as const },
    ],
  }))
}

const body = (y: number, text: string) => ({ size: 11, y, text })
const BODY = [
  body(600, "Union decline explains about a fifth of the rise in wage inequality since the"),
  body(586, "nineteen seventies. The rest comes from changes in the returns to education."),
  body(572, "Membership fell fastest in the private sector, among men without a degree."),
  // The page's text runs on down the page, as a real page's does.
  body(300, "Bargaining coverage followed membership down, with a lag of a few years in most industries."),
]

describe("a title read from a PDF (#159)", () => {
  test("the largest type on page 1 is the title, wrapped lines joined and hyphens mended", () => {
    const blocks = page([
      { size: 20, y: 700, text: "Union decline and wage in-" },
      { size: 20, y: 676, text: "equality in America" },
      body(640, "Bruce Western"),
      ...BODY,
    ])
    expect(Title.fromLayout(blocks)).toBe("Union decline and wage inequality in America")
  })

  test("a subtitle in smaller type right under the title joins it; a byline in the same type does not", () => {
    const blocks = page([
      { size: 24, y: 700, text: "NO HOLDS BARRED" },
      { size: 18, y: 672, text: "The Intensification of Employer Opposition" },
      { size: 18, y: 650, text: "Bruce Western, Harvard University" },
      ...BODY,
    ])
    expect(Title.fromLayout(blocks)).toBe("NO HOLDS BARRED: The Intensification of Employer Opposition")
  })

  test("a journal banner, a front-matter label and letter-spaced type are not titles", () => {
    const blocks = page([
      { size: 30, y: 740, text: "International Gramsci Journal" },
      { size: 28, y: 720, text: "E P I B R I E F I N G P A P E R" },
      { size: 26, y: 700, text: "Keywords: unions, inequality" },
      { size: 18, y: 660, text: "Hegemony and common sense" },
      ...BODY,
    ])
    expect(Title.fromLayout(blocks)).toBe("Hegemony and common sense")
  })

  test("nothing stands out from the body, or a library's cover leads a scan: no layout title", () => {
    expect(Title.fromLayout(page([body(700, "TRADE COMPETITION AND THE DECLINE"), ...BODY]))).toBeUndefined()
    const covered = page([
      { size: 16, y: 700, text: "Early Journal Content on JSTOR, Free to Anyone in the World" },
      ...BODY,
      { size: 20, y: 700, text: "The Evolution of Negro Labor", page: 2 },
      { ...body(600, "Few questions now before the American people are of more"), page: 2 },
    ])
    expect(Title.fromLayout(covered)).toBeUndefined()
  })

  test("a metadata title is taken only when the opening of the text carries it, XMP before Info", () => {
    const blocks = page([{ size: 20, y: 700, text: "Union decline and wage inequality" }, ...BODY])
    const taken = Title.propose({ xmp: "Union decline and wage inequality", info: "Union decline" }, blocks)
    expect(taken.proposal).toEqual({ title: "Union decline and wage inequality", method: "xmp", confirmed: true })
    const stale = Title.propose({ info: "Annual report of the board, 1998" }, blocks)
    expect(stale.proposal?.method).toBe("layout")
    expect(stale.candidates[0]?.outcome).toBe("left: the opening of the text does not carry it")
  })

  test("file names, programs' defaults and journal names are left, whatever the text says", () => {
    expect(Title.junkOf("BriefingPaper_235_R3.indd")).toBe("it is a file name")
    expect(Title.junkOf("wither_ir1.dvi")).toBe("it is a file name")
    expect(Title.junkOf("Microsoft Word - final.docx")).toBe("it is a file name")
    expect(Title.junkOf("untitled")).toBe("it is a program's default")
    // A real title that starts like a placeholder is kept.
    expect(Title.junkOf("Paper money and inflation")).toBeUndefined()
    expect(Title.junkOf("foucault studies")).toBe("it names a journal or series")
    expect(Title.junkOf("The Complex Convergence: Gramsci and Foucault")).toBeUndefined()
  })

  test("a download footer is not a cover sheet, and a page OCR read gives no layout title", () => {
    const footed = page([
      { size: 20, y: 700, text: "Union decline and wage inequality" },
      ...BODY,
      {
        size: 7,
        y: 40,
        text: "This content downloaded from 128.1.1.1 on Mon, 01 Jan 2024; all use subject to JSTOR Terms",
      },
    ])
    expect(Title.fromLayout(footed)).toBe("Union decline and wage inequality")
    expect(Title.fromLayout(footed, [1])).toBeUndefined()
  })

  test("a PDF with no text gets no title, even from its metadata", () => {
    const considered = Title.propose({ info: "Union decline and wage inequality" }, [])
    expect(considered.proposal).toBeUndefined()
    expect(considered.candidates[0]?.outcome).toBe("left: the copy has no text to find it in")
  })
})
