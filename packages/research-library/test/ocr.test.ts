import { afterEach, describe, expect, test } from "bun:test"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Add } from "../src/add.js"
import { Find } from "../src/find.js"
import { Ocr } from "../src/ocr.js"
import { Pdf } from "../src/pdf.js"
import { Tree } from "../src/tree.js"
import { Workspace } from "../src/workspace.js"
import { makeScanPdf, PAPER } from "./fixture/pdf.js"

/**
 * `fixture/paper-scan.pdf` is page 1 of `PAPER` with no text layer: a 150 dpi greyscale image of it, made with
 * `gs -sDEVICE=pdfimage8 -r150 -dFirstPage=1 -dLastPage=1`.
 */
const SCAN = new Uint8Array(fs.readFileSync(path.join(import.meta.dir, "fixture", "paper-scan.pdf")))
/**
 * `fixture/paper-scan-ccitt.pdf` is the same page as a 300 dpi 1-bit CCITT fax (Group 4) image, as most
 * black-and-white scans are stored; pdf.js decodes it only with its WebAssembly decoder. Made from `PAPER` with
 * `pdftoppm -r 300 -mono` and Pillow's Group 4 TIFF writer, the TIFF's one strip copied into the PDF as it is.
 */
const FAX = new Uint8Array(fs.readFileSync(path.join(import.meta.dir, "fixture", "paper-scan-ccitt.pdf")))

/** An engine that answers the lines it is given, in the pixels of the image it was handed, and keeps that image. */
function stub(lines: (image: Ocr.Image) => Ocr.Line[]) {
  const seen: Ocr.Image[] = []
  const engine: Ocr.Engine = {
    id: "stub",
    version: "1",
    language: "eng",
    read: async (image) => {
      seen.push(image)
      return lines(image)
    },
  }
  return { engine, seen }
}

describe("reading hOCR", () => {
  test("keeps each line's words, box, baseline and size, with entities decoded", () => {
    const hocr = `<div class='ocr_page'>
     <span class='ocr_line' id='line_1_1' title="bbox 161 74 555 109; baseline 0.004 -5; x_size 34; x_descenders 4; x_ascenders 13">
      <span class='ocrx_word' id='word_1_1' title='bbox 161 87 216 104; x_wconf 92'>Sandve&#39;s</span>
      <span class='ocrx_word' id='word_1_2' title='bbox 225 74 236 109; x_wconf 75'><strong>&amp;</strong></span>
     </span>
     <span class='ocr_header' id='line_1_2' title="bbox 10 200 90 220; baseline 0 -2; x_size 18">
      <span class='ocrx_word' id='word_1_3' title='bbox 10 200 90 220'>Title</span>
     </span>
     <span class='ocr_line' id='line_1_3' title="bbox 10 300 90 320; baseline 0 0; x_size 18">
      <span class='ocrx_word' id='word_1_4' title='bbox 10 300 90 320'> </span>
     </span></div>`
    expect(Ocr.hocrLines(hocr)).toEqual([
      { text: "Sandve's &", box: [161, 74, 555, 109], baseline: 104, size: 34 },
      { text: "Title", box: [10, 200, 90, 220], baseline: 218, size: 18 },
    ])
  })

  test("a scan stored with ink as 1 comes out dark on light, as the engine expects", () => {
    // Two rows of eight pixels, packed one bit a pixel, with ink stored as 1 (an image mask): one pixel of ink.
    const image = Ocr.grey({ width: 8, height: 2, kind: 1, data: new Uint8Array([0x00, 0x01]) })
    expect([...image.data]).toEqual([...Array<number>(15).fill(255), 0])
    // Stored the usual way, 1 is paper, and the image is kept as it is.
    expect([...Ocr.grey({ width: 8, height: 2, kind: 1, data: new Uint8Array([0xff, 0xfe]) }).data]).toEqual([
      ...Array<number>(15).fill(255),
      0,
    ])
    expect([
      ...Ocr.grey({ width: 2, height: 1, kind: 2, data: new Uint8Array([255, 255, 255, 0, 0, 0]) }).data,
    ]).toEqual([255, 0])
  })
})

describe("OCR in the PDF extractor", () => {
  test("a page with no text layer is read from its image, and each line is placed on the page", async () => {
    const { engine, seen } = stub((image) => [
      // A line whose left edge is an inch in, whose baseline is a sixth of the way down, 24 px (11.5 pt) tall.
      {
        text: "Union decline explains about a fifth",
        box: [image.width / 8.5, image.height / 6 - 20, image.width / 2, image.height / 6 + 4],
        baseline: image.height / 6,
        size: 24,
      },
    ])
    const read = await Pdf.blocks(SCAN, { ocr: engine })
    expect(seen).toHaveLength(1)
    // 150 dpi: 8.5 by 11 inches.
    expect([seen[0]!.width, seen[0]!.height]).toEqual([1275, 1650])
    expect(read.ocr).toEqual({ engine: "stub-1-eng", pages: [1] })
    expect(read.unread).toBeUndefined()
    expect(read.blocks).toEqual([
      {
        kind: "paragraph",
        text: "Union decline explains about a fifth",
        layout: [{ start: 0, end: 36, page: 1, box: [72, 660, 306, 671.52] }],
      },
    ])
    const tree = Tree.build(read.blocks, read.ocr?.pages).tree
    expect(tree.ocr).toEqual([1])
    expect(Tree.decode(Tree.encode(tree)).ocr).toEqual([1])
  })

  test("a scan handed over as a Node Buffer is read by OCR too", async () => {
    const { engine, seen } = stub(() => [{ text: "Union decline", box: [100, 100, 300, 124], baseline: 124, size: 24 }])
    const read = await Pdf.blocks(Buffer.from(SCAN), { ocr: engine })
    expect(seen).toHaveLength(1)
    expect(read.ocr).toEqual({ engine: "stub-1-eng", pages: [1] })
    expect(read.blocks.map((block) => block.text)).toEqual(["Union decline"])
  })

  test("a page with a text layer is read as before: no engine is asked and nothing is marked", async () => {
    const { engine, seen } = stub(() => [])
    const plain = await Pdf.blocks(PAPER)
    const offered = await Pdf.blocks(PAPER, { ocr: engine })
    expect(seen).toHaveLength(0)
    expect(offered).toEqual(plain)
    expect(Tree.encode(Tree.build(offered.blocks, offered.ocr?.pages).tree)).toEqual(
      Tree.encode(Tree.build(plain.blocks).tree),
    )
  })

  test.each([
    ["a 1-bit image", {}, 1],
    ["an image mask", { mask: true }, 1],
    ["an image inside a form", { form: true }, 1],
    ["eight strips", { strips: 8 }, 8],
  ] as const)(
    "a scan drawn as %s reaches the engine as paper with ink on top, placed over the whole page",
    async (_, layout, images) => {
      const { engine, seen } = stub((image) => [
        // The bar across the top twentieth of the image.
        {
          text: "bar",
          box: [0, 0, image.width, image.height / 20],
          baseline: image.height / 20,
          size: image.height / 20,
        },
      ])
      const read = await Pdf.blocks(makeScanPdf(64, 80, layout), { ocr: engine })
      expect(read.ocr?.pages).toEqual([1])
      const first = seen[0]!
      // Ink is dark and paper light, however the PDF stored them.
      expect(first.data[0]).toBe(0)
      expect(first.data.at(-1)).toBe(255)
      // The first image's bar lies along the top of the page, whatever matrices put it there.
      const placed = read.blocks[0]!.layout![0]!
      expect(placed.box[0]).toBeCloseTo(0)
      expect(placed.box[2]).toBeCloseTo(612)
      expect(placed.box[3]).toBeLessThanOrEqual(792.01)
      expect(seen).toHaveLength(images)
    },
  )

  test("a page tiled from more images than are read is left unread, not half read", async () => {
    const { engine, seen } = stub(() => [])
    const read = await Pdf.blocks(makeScanPdf(64, 160, { strips: 20 }), { ocr: engine })
    expect(seen).toHaveLength(0)
    expect(read).toMatchObject({ blocks: [], unread: [1] })
  })

  test("a scan stored as a CCITT fax image is decoded and read", async () => {
    const { engine, seen } = stub(() => [{ text: "page", box: [0, 0, 10, 10], baseline: 10, size: 10 }])
    const read = await Pdf.blocks(FAX, { ocr: engine })
    expect(read.ocr?.pages).toEqual([1])
    expect([seen[0]!.width, seen[0]!.height, seen[0]!.dpi]).toEqual([2550, 3300, 300])
    // Mostly paper, with some ink.
    const dark = seen[0]!.data.filter((value) => value < 128).length
    expect(dark).toBeGreaterThan(0)
    expect(dark).toBeLessThan(seen[0]!.data.length / 10)
  })

  test("a scan finer than 300 dpi reaches the engine shrunk to about 300 dpi, with its resolution", () => {
    const image = { width: 4, height: 2, dpi: 600, data: new Uint8Array([0, 0, 255, 255, 0, 255, 255, 255]) }
    expect(Ocr.shrink(image)).toEqual({ width: 2, height: 1, dpi: 300, data: new Uint8Array([64, 255]) })
    expect(Ocr.shrink({ ...image, dpi: 450 })).toEqual({ ...image, dpi: 450 })
  })

  test("an engine given as a way to start one is started only for a PDF that has a page without text", async () => {
    let started = 0
    const { engine } = stub(() => [])
    const start = async () => {
      started++
      return engine
    }
    await Pdf.blocks(PAPER, { ocr: start })
    expect(started).toBe(0)
    await Pdf.blocks(SCAN, { ocr: start })
    expect(started).toBe(1)
  })

  test("forced, a page's scan is read in place of its text layer, and a page with no scan keeps its text layer", async () => {
    const { engine, seen } = stub(() => [])
    expect(await Pdf.blocks(PAPER, { ocr: engine, forceOcr: true })).toEqual(await Pdf.blocks(PAPER))
    expect(seen).toHaveLength(0)
  })

  test("without an engine a scanned page is named as unread; an engine that fails leaves it unread too", async () => {
    expect(await Pdf.blocks(SCAN)).toMatchObject({ blocks: [], unread: [1] })
    const failing: Ocr.Engine = { id: "x", version: "1", language: "eng", read: () => Promise.reject(new Error("no")) }
    const read = await Pdf.blocks(SCAN, { ocr: failing })
    expect(read).toMatchObject({ blocks: [], unread: [1] })
    expect(read.ocr).toBeUndefined()
  })
})

describe("adding a scanned PDF", () => {
  const made: string[] = []
  const opened: { close(): void }[] = []
  afterEach(() => {
    opened.splice(0).forEach((store) => store.close())
    made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
  })

  function library() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-ocr-"))
    made.push(directory)
    const store = Store.open(directory, { projectId: "project-1" })
    opened.push(store)
    const at = path.join(directory, "scan.pdf")
    fs.writeFileSync(at, SCAN)
    return { store, at }
  }

  const options = (ocr: Add.Options["ocr"]): Add.Options => ({
    program: "research@2.3.0",
    context: {
      run: "run-1",
      session: "session-1",
      message: "message-1",
      call: "call-1",
      initiator: { voice: "agent", id: "reader" },
    },
    render: false,
    standing: false,
    allow: () => false,
    ocr,
  })

  test("records the OCR text as OCR-made, under an extractor version that names the engine", async () => {
    const lib = library()
    const { engine } = stub((image) => [
      {
        text: "Union decline explains about a fifth of the rise in wage inequality.",
        box: [150, 300, 1100, 330],
        baseline: 325,
        size: 24,
      },
    ])
    const added = await Add.add(lib.store, { file: lib.at }, options(engine))
    expect(added.status).toBe("added")
    expect(added.notes).toContain("page 1 had no text layer and was read by OCR (stub-1-eng)")
    const graph = lib.store.graph()
    const representation = graph.get(added.representation!, "representation")
    expect(representation.body.ocr).toBe(true)
    expect(representation.body.extractor).toEqual({ id: Pdf.ID, version: `${Pdf.VERSION}+ocr-stub-1-eng` })
    const located = Workspace.locate(lib.store, graph, Workspace.find(graph, added.source)!)!
    expect(located.tree.ocr).toEqual([1])
    // A quote of the OCR text resolves to its page, as a text layer's does.
    const grep = Find.grep(lib.store, { pattern: "a fifth of the rise" })
    expect(grep.hits.map((hit) => hit.page)).toEqual([1])
    expect(lib.store.verify().ok).toBe(true)
  })

  test("with OCR turned off the scan is stored without text, and the note says why", async () => {
    const lib = library()
    const added = await Add.add(lib.store, { file: lib.at }, options(false))
    expect(added.status).toBe("no-text")
    expect(added.notes[0]).toBe("page 1 had no text (a scan, or a blank page), and OCR was turned off")
  })
})

describe("the Tesseract this package carries", () => {
  test("reads the scanned page back to the text its text layer had, from a fax image too", async () => {
    const engine = await Ocr.wasm()
    expect(engine.id).toBe("tesseract-wasm")
    expect(engine.version).toMatch(/^5\.[\w.-]+\+core-7\.0\.0-simd\+model-4\.0\.0-best-int$/)
    for (const bytes of [SCAN, FAX]) {
      const read = await Pdf.blocks(bytes, { ocr: engine })
      expect(read.ocr).toEqual({ engine: Pdf.engineName(engine), pages: [1] })
      const text = read.blocks.map((block) => block.text).join("\n")
      expect(text).toContain("Union decline explains about a fifth of the rise in wage inequality.")
      expect(text).toContain("1 Introduction")
      const line = read.blocks
        .flatMap((block) => block.layout ?? [])
        .find((placed) => placed.box[1] > 615 && placed.box[1] < 625)
      expect(line?.box[0]).toBeCloseTo(72, -0.5)
    }
    // The same bytes read twice give the same text.
    expect(await Pdf.blocks(SCAN, { ocr: engine })).toEqual(await Pdf.blocks(SCAN, { ocr: engine }))
  }, 60_000)

  test("reads on its own thread, so this one keeps running, and gives the text the in-thread engine gives", async () => {
    const engine = await Ocr.wasm()
    let ticks = 0
    const timer = setInterval(() => ticks++, 5)
    const threaded = await Pdf.blocks(SCAN, { ocr: engine })
    clearInterval(timer)
    expect(ticks).toBeGreaterThan(5)
    const here = await Ocr.inProcess()
    expect(here.version).toBe(engine.version)
    expect(await Pdf.blocks(SCAN, { ocr: here })).toEqual(threaded)
  }, 60_000)
})

// Runs only where Tesseract and its English data are installed; CI has neither.
const tesseract = await Ocr.tesseract()
describe.skipIf(tesseract === undefined)("Tesseract on this machine", () => {
  test("reads the scanned page back to the text its text layer had", async () => {
    const read = await Pdf.blocks(SCAN, { ocr: tesseract! })
    expect(read.ocr?.pages).toEqual([1])
    const text = read.blocks.map((block) => block.text).join("\n")
    expect(text).toContain("Union decline explains about a fifth of the rise in wage inequality.")
    expect(text).toContain("1 Introduction")
    // The OCR line sits where the text layer printed it: PAPER draws it at x 72, baseline 620, in 11 pt type.
    const line = read.blocks
      .flatMap((block) => block.layout ?? [])
      .find((placed) => placed.box[1] > 615 && placed.box[1] < 625)
    expect(line?.box[0]).toBeCloseTo(72, -0.5)
    expect(line!.box[3] - line!.box[1]).toBeGreaterThan(8)
    expect(line!.box[3] - line!.box[1]).toBeLessThan(14)
  }, 30_000)
})
