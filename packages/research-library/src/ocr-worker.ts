/**
 * The OCR worker: runs the WebAssembly Tesseract (`Ocr.inProcess`) on its own thread, so reading a scanned page never
 * holds up the thread that asked. It answers `ready` with the engine's version once the model is loaded, then each
 * request with the page's lines or the error, one page at a time.
 */
import { parentPort } from "node:worker_threads"
import { Ocr } from "./ocr.js"

const port = parentPort
if (port !== null) {
  Ocr.inProcess().then(
    (engine) => {
      port.on("message", (request: Ocr.WorkerRequest) => {
        engine.read(request.image).then(
          (lines) => port.postMessage({ id: request.id, lines } satisfies Ocr.WorkerReply),
          (error: unknown) =>
            port.postMessage({
              id: request.id,
              error: error instanceof Error ? error.message : String(error),
            } satisfies Ocr.WorkerReply),
        )
      })
      port.postMessage({ ready: true, version: engine.version } satisfies Ocr.WorkerReply)
    },
    (error: unknown) =>
      port.postMessage({
        ready: false,
        error: error instanceof Error ? error.message : String(error),
      } satisfies Ocr.WorkerReply),
  )
}
