import { describe, expect, test } from "bun:test"
import { parseDataUrl } from "../src/media.js"

// The data-URL pattern once read `(?:;[^,]*)*`, whose two quantifiers could split a run of `;` in exponentially many
// ways: 40 semicolons and no comma took over 20 s to reject. The fixed pattern accepts the same language.
describe("parseDataUrl", () => {
  test("rejects a long run of parameters in linear time", () => {
    const started = performance.now()
    expect(parseDataUrl("data:a" + ";".repeat(50_000))).toBeUndefined()
    expect(parseDataUrl("data:a" + ";x=1".repeat(50_000))).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test("still reads the media type and data after parameters", () => {
    expect(parseDataUrl("data:image/png;base64,AAAA")).toMatchObject({ mediaType: "image/png" })
    expect(parseDataUrl("data:image/png;charset=utf-8;name=a.png;base64,QQ==")).toMatchObject({ mediaType: "image/png" })
    expect(parseDataUrl("data:text/plain,hi")).toBeUndefined()
    expect(parseDataUrl("data:image/png;x=a,b;base64,QQ")).toBeUndefined()
  })
})
