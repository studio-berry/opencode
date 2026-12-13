// Third compile entrypoint: it lands next to index.js and the shared chunks in the executable, where the research
// library's Ocr.wasm resolves "./ocr-worker.js".
import "../../research-library/src/ocr-worker"
