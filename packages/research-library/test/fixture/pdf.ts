/** One line of text drawn on a page: font size in points, baseline origin in PDF user space. */
export interface Drawn {
  readonly size: number
  readonly x: number
  readonly y: number
  readonly text: string
}

/**
 * A minimal PDF with a text layer in Helvetica, one US Letter page per array, so tests need no binary fixtures. `info`
 * gives it a document information dictionary, such as `{ Title: "..." }`.
 */
export function makePdf(
  pages: readonly (readonly Drawn[])[],
  mediaBox = [0, 0, 612, 792],
  info?: Readonly<Record<string, string>>,
): Uint8Array {
  const objects: string[] = []
  const add = (body: string) => objects.push(body)
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
  const parent = add("")
  const kids = pages.map((lines) => {
    const stream = lines
      .map((line) => `BT /F1 ${line.size} Tf ${line.x} ${line.y} Td (${line.text.replace(/([()\\])/g, "\\$1")}) Tj ET`)
      .join("\n")
    const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
    return add(
      `<< /Type /Page /Parent ${parent} 0 R /MediaBox [${mediaBox.join(" ")}] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`,
    )
  })
  objects[parent - 1] = `<< /Type /Pages /Kids [${kids.map((kid) => `${kid} 0 R`).join(" ")}] /Count ${kids.length} >>`
  const catalog = add(`<< /Type /Catalog /Pages ${parent} 0 R >>`)
  const infoObject =
    info === undefined
      ? undefined
      : add(
          `<< ${Object.entries(info)
            .map(([key, value]) => `/${key} (${value.replace(/([()\\])/g, "\\$1")})`)
            .join(" ")} >>`,
        )
  let out = "%PDF-1.4\n"
  const offsets = objects.map((body, index) => {
    const offset = out.length
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
    return offset
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  const infoRef = infoObject === undefined ? "" : ` /Info ${infoObject} 0 R`
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R${infoRef} >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

const body = (y: number, text: string): Drawn => ({ size: 11, x: 72, y, text })
const head = (page: number): Drawn[] => [
  { size: 9, x: 72, y: 760, text: "Western and Rosenfeld, Unions and inequality" },
  { size: 9, x: 300, y: 40, text: String(page) },
]

/** A three-page paper: a wrapped title, hyphenated lines, a paragraph that runs onto page 2, and a reference list. */
export const PAPER = makePdf([
  [
    ...head(1),
    { size: 18, x: 72, y: 700, text: "Union decline and wage" },
    { size: 18, x: 72, y: 678, text: "inequality" },
    { size: 13, x: 72, y: 640, text: "1 Introduction" },
    body(620, "Union decline explains about a fifth of the rise in wage in-"),
    body(606, "equality. The rest comes from changes in the returns to edu-"),
    body(592, "cation."),
    body(570, "Some argue unions mattered little and that the decline was"),
    body(556, "slow. They point to"),
  ],
  [
    ...head(2),
    body(700, "trade instead, and to technology."),
    { size: 13, x: 72, y: 660, text: "References" },
    body(640, "[1] Western, B. and Rosenfeld, J. (2011). Unions, norms,"),
    body(626, "and the rise in US wage inequality."),
    body(612, "[2] Card, D. (2001). The effect of unions on wage inequality."),
  ],
  [...head(3), { size: 13, x: 72, y: 700, text: "Appendix A" }, body(680, "Appendix text.")],
])

/** How a scanned image is drawn on its page. */
export interface ScanLayout {
  /** As an image mask (ink as 1) rather than a 1-bit grey image. */
  readonly mask?: boolean
  /** Inside a form XObject whose matrix halves it, drawn at twice the size, so it still fills the page. */
  readonly form?: boolean
  /** Cut into this many horizontal strips, each its own image. */
  readonly strips?: number
}

/**
 * A one-page US Letter PDF with no text layer whose page is a 1-bit image, `width` by `height` pixels, all paper but
 * for a black bar across its top twentieth. The image data is hex-encoded so the PDF stays text.
 */
export function makeScanPdf(width: number, height: number, layout: ScanLayout = {}): Uint8Array {
  const row = Math.ceil(width / 8)
  // Grey images store paper as 1; a mask stores ink as 1.
  const ink = layout.mask ? 0xff : 0x00
  const paper = layout.mask ? 0x00 : 0xff
  const rows = Array.from({ length: height }, (_, y) => (y < height / 20 ? ink : paper))
  const strips = layout.strips ?? 1
  const objects: string[] = []
  const add = (body: string) => objects.push(body)
  const parent = add("")
  const names: string[] = []
  let content = ""
  for (let index = 0; index < strips; index++) {
    const from = Math.floor((index * height) / strips)
    const to = Math.floor(((index + 1) * height) / strips)
    const hex = rows
      .slice(from, to)
      .map((value) => value.toString(16).padStart(2, "0").repeat(row))
      .join("")
    const kind = layout.mask ? "/ImageMask true" : "/ColorSpace /DeviceGray /BitsPerComponent 1"
    const image = add(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${to - from} ${kind} /Filter /ASCIIHexDecode /Length ${hex.length + 1} >>\nstream\n${hex}>\nendstream`,
    )
    names.push(`/I${index} ${image} 0 R`)
    // Strip `index` counts down from the top of the page.
    const top = 792 - (from * 792) / height
    const tall = ((to - from) * 792) / height
    content += `q 0 g 612 0 0 ${tall} 0 ${top - tall} cm /I${index} Do Q\n`
  }
  const resources = `<< /XObject << ${names.join(" ")} >> >>`
  const drawn = layout.form
    ? (() => {
        const form = add(
          `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Matrix [0.5 0 0 0.5 0 0] /Resources ${resources} /Length ${content.length} >>\nstream\n${content}endstream`,
        )
        return { content: "q 2 0 0 2 0 0 cm /F0 Do Q", resources: `<< /XObject << /F0 ${form} 0 R >> >>` }
      })()
    : { content, resources }
  const stream = add(`<< /Length ${drawn.content.length} >>\nstream\n${drawn.content}\nendstream`)
  const page = add(
    `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 612 792] /Resources ${drawn.resources} /Contents ${stream} 0 R >>`,
  )
  objects[parent - 1] = `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`
  const catalog = add(`<< /Type /Catalog /Pages ${parent} 0 R >>`)
  let out = "%PDF-1.4\n"
  const offsets = objects.map((body, index) => {
    const offset = out.length
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
    return offset
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

/** One run of a Type 3 page: `text` holds raw font codes (`\x0c` is OT1's fi); a number moves right by that many ems. */
export type Type3Run = readonly (string | number)[]

/**
 * A one-page PDF in Type 3 fonts whose glyphs are named by their codes alone, as old dvips bitmap fonts are: `/a` for
 * a, `/#0C` for code 12. pdf.js decodes each glyph to the character with its code, so OT1's ligatures at 11 to 15
 * come out as control characters, some of them whitespace. `text` lines use font T (a text font, OT1); `math` lines use
 * font M, whose code 0 is a minus. Word gaps are moves, as TeX writes them, never space glyphs.
 *
 * `overdrawn` lines use font L, which has a real ligature glyph named `/fi` at code 1 and a space glyph, and are drawn
 * the way some typesetters draw a ligature: the run ends after the ligature, and the next run moves back over it and
 * starts with a space ("fi ndings").
 */
export function makeType3Pdf(lines: readonly { y: number; font: "text" | "math" | "overdrawn"; runs: Type3Run }[]) {
  const size = 10
  const em = 1000
  const objects: string[] = []
  const add = (body: string) => objects.push(body)
  const widthOf = (code: number) =>
    code >= 11 && code <= 15 ? 556 : code === 0 ? 778 : code === 1 ? 556 : code === 32 ? 250 : 500
  const name = (code: number) =>
    code >= 0x61 && code <= 0x7a ? String.fromCharCode(code) : `#${code.toString(16).toUpperCase().padStart(2, "0")}`
  const type3 = (codes: number[], names: (code: number) => string) => {
    const procs = codes.map((code) => {
      const w = widthOf(code)
      const draw = code === 32 ? `${w} 0 d0` : `${w} 0 0 0 ${w} 700 d1 0 0 ${w - 50} 700 re f`
      return { code, ref: add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`) }
    })
    const first = Math.min(...codes)
    const last = Math.max(...codes)
    const widths = Array.from({ length: last - first + 1 }, (_, index) =>
      codes.includes(first + index) ? widthOf(first + index) : 0,
    )
    return add(
      `<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 700] /FontMatrix [0.001 0 0 0.001 0 0] ` +
        `/CharProcs << ${procs.map((proc) => `/${names(proc.code)} ${proc.ref} 0 R`).join(" ")} >> ` +
        `/Encoding << /Type /Encoding /Differences [${codes.map((code) => `${code} /${names(code)}`).join(" ")}] >> ` +
        `/FirstChar ${first} /LastChar ${last} /Widths [${widths.join(" ")}] /Resources << >> >>`,
    )
  }
  const letters = Array.from({ length: 26 }, (_, index) => 0x61 + index)
  const text = type3([11, 12, 13, 14, 15, ...letters], name)
  const math = type3([0, ...letters], name)
  const lig = type3([1, 32, ...letters], (code) => (code === 1 ? "fi" : code === 32 ? "space" : name(code)))
  const escape = (value: string) =>
    [...value]
      .map((char) => (/[a-z]/.test(char) ? char : `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`))
      .join("")
  const stream = lines
    .map((line) => {
      const font = line.font === "text" ? "/T" : line.font === "math" ? "/M" : "/L"
      if (line.font !== "overdrawn")
        return `BT ${font} ${size} Tf 72 ${line.y} Td [${line.runs.map((run) => (typeof run === "number" ? -run * em : `(${escape(run)})`)).join(" ")}] TJ ET`
      // Each string after the first starts again where the last one's ligature began, and draws a space over it.
      let x = 72
      return line.runs
        .map((run, index) => {
          if (typeof run === "number") {
            x += run * size
            return ""
          }
          const start = x
          x += [...run].reduce((sum, char) => sum + widthOf(char.charCodeAt(0)), 0) * (size / em)
          const shown = index === 0 ? run : ` ${run}`
          const back = index === 0 ? 0 : (widthOf(32) * size) / em
          return `BT ${font} ${size} Tf ${start - back} ${line.y} Td (${escape(shown)}) Tj ET`
        })
        .join("\n")
    })
    .join("\n")
  const content = add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  const parent = add("")
  const page = add(
    `<< /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /T ${text} 0 R /M ${math} 0 R /L ${lig} 0 R >> >> /Contents ${content} 0 R >>`,
  )
  objects[parent - 1] = `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`
  const catalog = add(`<< /Type /Catalog /Pages ${parent} 0 R >>`)
  let out = "%PDF-1.4\n"
  const offsets = objects.map((body, index) => {
    const offset = out.length
    out += `${index + 1} 0 obj\n${body}\nendobj\n`
    return offset
  })
  const xref = out.length
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return new TextEncoder().encode(out)
}

/**
 * A page drawn in Type 3 bitmap fonts as old dvips output draws them: OT1 ligature slots, a control character in a
 * math font, and a space drawn back over a ligature. Frozen for the extractor (FREEZE.md), beside PAPER.
 */
export const TYPE3 = makeType3Pdf([
  {
    y: 700,
    font: "text",
    runs: ["we", 0.333, "\x0cnd", 0.333, "di\x0berential", 0.333, "employment", 0.333, "growth"],
  },
  { y: 686, font: "text", runs: ["e\x0ecient", 0.333, "sta\x0b", 0.333, "\x0crms", 0.333, "and", 0.333, "e\x0bect"] },
  { y: 672, font: "math", runs: ["one", 0.333, "\x00", 0.333, "two"] },
  { y: 658, font: "overdrawn", runs: ["the", 0.25, "\x01", "ndings", 0.25, "were", 0.25, "certi\x01", "cation"] },
])
