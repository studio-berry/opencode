// Files the OCR path imports `with { type: "file" }`: each import is the file's path, inside a bundled binary too.
declare module "*.wasm" {
  const path: string
  export default path
}

declare module "*.traineddata.gz" {
  const path: string
  export default path
}

// tesseract.js-core ships without types; `Ocr` describes the part it uses (see ocr.ts).
declare module "tesseract.js-core/tesseract-core-simd-lstm.js" {
  const Core: unknown
  export default Core
}
