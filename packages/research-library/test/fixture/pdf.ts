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
