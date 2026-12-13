/// <reference path="./ocr-assets.d.ts" />
export * as Ocr from "./ocr.js"

import fs from "node:fs"
import { readFile } from "node:fs/promises"
import os from "node:os"
import { gunzipSync } from "node:zlib"
import tesseractWasm from "tesseract.js-core/tesseract-core-simd-lstm.wasm" with { type: "file" }
import english from "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz" with { type: "file" }
import { decodeEntities } from "./extract.js"

/**
 * OCR for the pages of a PDF that carry no text layer (a scan). It runs on this machine only, so no page leaves it.
 *
 * The engine is Tesseract: the program, when one is installed, which reads the page's scanned image from standard
 * input; otherwise Tesseract compiled to WebAssembly, which this package carries with its English model and runs in
 * this process. Either answers hOCR, from which each line keeps its text, its box on the image and its size. Nothing
 * is written to disk.
 */

/** A greyscale image, one byte a pixel, rows top to bottom. */
export interface Image {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
  /** The scan's resolution in pixels an inch, when the page says how large it is printed. */
  readonly dpi?: number
}

/** A line the engine read, in the image's pixels: origin at the top left, y down. */
export interface Line {
  readonly text: string
  /** Left, top, right, bottom. */
  readonly box: readonly [number, number, number, number]
  /** The line's baseline, as a y in pixels. */
  readonly baseline: number
  /** The line's type size in pixels (hOCR's `x_size`). */
  readonly size: number
}

export interface Engine {
  /** Recorded in the extractor's version, so text made by another engine or language can be told apart. */
  readonly id: string
  readonly version: string
  readonly language: string
  read(image: Image): Promise<Line[]>
}

/** Where Tesseract is installed when it is not on PATH (the Windows installer does not add it). */
const INSTALLED = [
  "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
  "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe",
  "/opt/homebrew/bin/tesseract",
  "/usr/local/bin/tesseract",
  "/usr/bin/tesseract",
]

/** The language OCR reads in, unless `OPENCODE_OCR_LANGUAGE` names others (Tesseract's form: `eng+deu`). */
export const LANGUAGE = "eng"

let found: Promise<Engine | undefined> | undefined

/**
 * The engine OCR uses: the installed Tesseract, or else the one this package carries (`wasm`); undefined only if
 * neither starts.
 */
export async function engine(): Promise<Engine | undefined> {
  return (await tesseract()) ?? wasm().catch(() => undefined)
}

/**
 * The Tesseract on this machine, or undefined when there is none or it lacks the language. `OPENCODE_TESSERACT`
 * names the program when it is installed somewhere else. Looked for once per process.
 */
export function tesseract(): Promise<Engine | undefined> {
  found ??= locate()
  return found
}

async function locate(): Promise<Engine | undefined> {
  const named = process.env["OPENCODE_TESSERACT"]
  const program =
    named !== undefined && named !== ""
      ? named
      : (Bun.which("tesseract") ?? INSTALLED.find((candidate) => fs.existsSync(candidate)))
  if (program === undefined) return undefined
  const language = process.env["OPENCODE_OCR_LANGUAGE"] || LANGUAGE
  const version = await run(program, ["--version"]).then(
    (out) => /tesseract\s+v?(\d[\w.-]*)/i.exec(out.stdout + out.stderr)?.[1],
    () => undefined,
  )
  if (version === undefined) return undefined
  const listed = await run(program, ["--list-langs"]).then(
    (out) => (out.stdout + out.stderr).split(/\r?\n/).map((line) => line.trim()),
    (): string[] => [],
  )
  if (!language.split("+").every((each) => listed.includes(each))) return undefined
  return {
    id: "tesseract",
    version,
    language,
    async read(image) {
      const dpi = image.dpi === undefined ? [] : ["--dpi", String(Math.round(image.dpi))]
      const out = await run(program, ["stdin", "stdout", "-l", language, ...dpi, "hocr"], pgm(image))
      if (out.code !== 0) throw new Error(`tesseract exited ${out.code}: ${out.stderr.trim().slice(0, 200)}`)
      return hocrLines(out.stdout)
    },
  }
}

/** The parts of tesseract.js-core's API the WebAssembly engine uses. */
interface Api {
  Init(path: string, language: string, mode: number): number
  Version(): string
  SetVariable(name: string, value: string): boolean
  SetImageFile(exif: number, angle: number): number
  Recognize(monitor: null): number
  GetHOCRText(page: number): string
  Clear(): void
}

interface Module {
  readonly FS: { writeFile(path: string, data: Uint8Array): void }
  readonly TessBaseAPI: new () => Api
}

/** tesseract.js-core's version, and the English model's (`@tesseract.js-data/eng`'s `4.0.0_best_int`). */
const CORE = "7.0.0"
const MODEL = "4.0.0-best-int"

let carried: Promise<Engine> | undefined
let threaded: Promise<Engine> | undefined

/**
 * Tesseract compiled to WebAssembly (tesseract.js-core), with the English `best_int` model: the engine when no
 * Tesseract is installed. It runs on a worker thread of its own (`ocr-worker.ts`), so a long page never holds up the
 * server that called it; where no worker can be started it runs in this thread instead (`inProcess`). Started once per
 * process. Its version names the build and the model, because another of either can read the same page differently.
 */
export function wasm(): Promise<Engine> {
  threaded ??= worker().catch(() => inProcess())
  return threaded
}

/** The message a caller sends the OCR worker, and the ones it answers with. */
export type WorkerRequest = { readonly id: number; readonly image: Image }
export type WorkerReply =
  | { readonly ready: true; readonly version: string }
  | { readonly ready: false; readonly error: string }
  | { readonly id: number; readonly lines: Line[] }
  | { readonly id: number; readonly error: string }

/** How long the worker may take to load its model before the engine runs in this thread instead. */
const WORKER_START_MS = 60_000

async function worker(): Promise<Engine> {
  const { Worker } = await import("node:worker_threads")
  // Beside this module in the source tree, and beside the bundle's entry in a compiled binary (a second entrypoint).
  const thread = new Worker(new URL("./ocr-worker.js", import.meta.url))
  const pending = new Map<number, { resolve: (lines: Line[]) => void; reject: (error: Error) => void }>()
  let next = 0
  let failed: Error | undefined
  const fail = (error: Error) => {
    failed ??= error
    for (const waiting of pending.values()) waiting.reject(failed)
    pending.clear()
    // A later scan starts a new worker rather than asking a dead one.
    if (threaded !== undefined) threaded = undefined
  }
  const version = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the OCR worker did not start in time")), WORKER_START_MS)
    thread.once("message", (reply: WorkerReply) => {
      clearTimeout(timer)
      if ("ready" in reply && reply.ready) resolve(reply.version)
      else reject(new Error("error" in reply ? reply.error : "the OCR worker did not start"))
    })
    thread.once("error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  }).catch(async (error: unknown) => {
    await thread.terminate()
    throw error
  })
  thread.on("message", (reply: WorkerReply) => {
    if (!("id" in reply)) return
    const waiting = pending.get(reply.id)
    if (waiting === undefined) return
    pending.delete(reply.id)
    if ("lines" in reply) waiting.resolve(reply.lines)
    else waiting.reject(new Error(reply.error))
    // Idle, the worker does not keep the process alive.
    if (pending.size === 0) thread.unref()
  })
  thread.on("error", (error) => fail(error instanceof Error ? error : new Error(String(error))))
  thread.on("exit", (code) => fail(new Error(`the OCR worker exited with code ${code}`)))
  thread.unref()
  return {
    id: "tesseract-wasm",
    version,
    language: "eng",
    read: (image) =>
      new Promise<Line[]>((resolve, reject) => {
        if (failed !== undefined) return reject(failed)
        const id = next++
        pending.set(id, { resolve, reject })
        thread.ref()
        // The pixels are copied, not moved: the caller may still hold the image.
        thread.postMessage({ id, image } satisfies WorkerRequest)
      }),
  }
}

/**
 * The WebAssembly engine run in the calling thread: the OCR worker's engine, and the fallback where no worker starts.
 * It reads one page at a time, holding the thread while it does.
 *
 * The SIMD build is fixed, not chosen by the CPU: the relaxed-SIMD build may round differently from one machine to
 * the next, and every verifier must get the same text from the same bytes.
 */
export function inProcess(): Promise<Engine> {
  carried ??= (async () => {
    const { default: Core } = (await import("tesseract.js-core/tesseract-core-simd-lstm.js")) as {
      default: (options: { wasmBinary: Uint8Array; print?: () => void; printErr?: () => void }) => Promise<Module>
    }
    // Tesseract's progress and warnings go to stdout and stderr; the extractor keeps them off the terminal.
    const quiet = () => undefined
    const module = await Core({
      wasmBinary: new Uint8Array(await readFile(tesseractWasm)),
      print: quiet,
      printErr: quiet,
    })
    module.FS.writeFile("/eng.traineddata", gunzipSync(await readFile(english)))
    const api = new module.TessBaseAPI()
    // 1: the LSTM recogniser only, the one the model carries.
    if (api.Init("/", "eng", 1) !== 0) throw new Error("Tesseract could not load its English model")
    return {
      id: "tesseract-wasm",
      version: `${api.Version()}+core-${CORE}-simd+model-${MODEL}`,
      language: "eng",
      async read(image) {
        // Recognising holds the thread for the whole page; let waiting timers, requests and hooks run between pages.
        // Nothing below awaits, so two pages never share the engine's one input file.
        await new Promise((resolve) => setTimeout(resolve, 0))
        module.FS.writeFile("/input", pgm(image))
        // Always set: the engine is shared by the whole process and Clear() keeps variables, so a page with no known
        // resolution would otherwise be read at the last page's. 0 lets Tesseract estimate it.
        api.SetVariable("user_defined_dpi", image.dpi === undefined ? "0" : String(Math.round(image.dpi)))
        try {
          if (api.SetImageFile(1, 0) === 1) throw new Error("Tesseract could not read the image")
          api.Recognize(null)
          return hocrLines(api.GetHOCRText(0))
        } finally {
          api.Clear()
        }
      },
    }
  })()
  return carried
}

/** How many pages are read at once: Tesseract is held to one thread each, so pages share the cores. */
export const PARALLEL = Math.max(1, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1))

async function run(program: string, args: readonly string[], stdin?: Uint8Array) {
  const child = Bun.spawn([program, ...args], {
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    // One thread per page; the pages run side by side instead.
    env: { ...process.env, OMP_THREAD_LIMIT: "1" },
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, code }
}

/** A binary PGM (P5), which Tesseract reads from standard input as it is. */
export function pgm(image: Image): Uint8Array {
  const header = new TextEncoder().encode(`P5\n${image.width} ${image.height}\n255\n`)
  const out = new Uint8Array(header.length + image.data.length)
  out.set(header)
  out.set(image.data, header.length)
  return out
}

/** The text lines of an hOCR page, in the order the engine read them. */
export function hocrLines(hocr: string): Line[] {
  const lines: Line[] = []
  const opening = /<span class='ocr_(?:line|header|caption|textfloat)'[^>]*title="([^"]*)"[^>]*>/g
  const starts = [...hocr.matchAll(opening)]
  for (const [index, match] of starts.entries()) {
    const title = match[1]!
    const body = hocr.slice(match.index + match[0].length, starts[index + 1]?.index ?? hocr.length)
    const words = [...body.matchAll(/<span class='ocrx_word'[^>]*>([\s\S]*?)<\/span>/g)]
      .map((word) => decodeEntities(word[1]!.replace(/<[^>]+>/g, "")).trim())
      .filter((word) => word !== "")
    const text = words.join(" ")
    const bbox = /bbox (-?\d+) (-?\d+) (-?\d+) (-?\d+)/.exec(title)
    if (text === "" || bbox === null) continue
    const box = [Number(bbox[1]), Number(bbox[2]), Number(bbox[3]), Number(bbox[4])] as const
    // `baseline slope offset`: the baseline's offset from the box's bottom, at its left edge.
    const offset = Number(/baseline -?[\d.]+ (-?[\d.]+)/.exec(title)?.[1] ?? 0)
    const size = Number(/x_size ([\d.]+)/.exec(title)?.[1] ?? box[3] - box[1])
    lines.push({ text, box, baseline: box[3] + offset, size })
  }
  return lines
}

/**
 * A scanned image as greyscale, from the pixels pdf.js decoded: 1 bit a pixel (`kind` 1), RGB (2) or RGBA (3), or
 * an image mask's bits. A page is mostly paper, so an image that comes out mostly dark is inverted: masks and some
 * scans store ink as 1.
 */
export function grey(image: {
  readonly width: number
  readonly height: number
  readonly kind?: number
  readonly data: Uint8Array | Uint8ClampedArray
}): Image {
  const { width, height, kind, data } = image
  const out = new Uint8Array(width * height)
  if (kind === 2 || kind === 3) {
    const step = kind === 2 ? 3 : 4
    for (let at = 0; at < width * height; at++)
      out[at] = (data[at * step]! * 299 + data[at * step + 1]! * 587 + data[at * step + 2]! * 114) / 1000
  } else {
    const row = (width + 7) >> 3
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) out[y * width + x] = (data[y * row + (x >> 3)]! >> (7 - (x & 7))) & 1 ? 255 : 0
  }
  let sum = 0
  for (let at = 0; at < out.length; at += 97) sum += out[at]!
  if (sum / Math.ceil(out.length / 97) < 128) for (let at = 0; at < out.length; at++) out[at] = 255 - out[at]!
  return { width, height, data: out }
}

/** The resolution OCR reads at. Tesseract reads 300 dpi as well as finer, and a quarter of a 600 dpi scan's pixels is four times faster. */
const READ_DPI = 300

/** The image shrunk by a whole factor to about `READ_DPI`, each pixel the mean of a square of the original's. */
export function shrink(image: Image): Image {
  const factor = image.dpi === undefined ? 1 : Math.floor(image.dpi / READ_DPI)
  if (factor <= 1) return image
  const width = Math.floor(image.width / factor)
  const height = Math.floor(image.height / factor)
  const out = new Uint8Array(width * height)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let sum = 0
      for (let dy = 0; dy < factor; dy++)
        for (let dx = 0; dx < factor; dx++) sum += image.data[(y * factor + dy) * image.width + x * factor + dx]!
      out[y * width + x] = Math.round(sum / (factor * factor))
    }
  return { width, height, data: out, dpi: image.dpi! / factor }
}
