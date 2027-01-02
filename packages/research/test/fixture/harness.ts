import { afterAll, beforeAll } from "bun:test"
import { Harness } from "../../src/harness.js"

/** Runs a test file under the `current` harness, for what only it requires. Call it once, at the top of the file. */
export function underCurrent() {
  const before = process.env[Harness.VARIABLE]
  beforeAll(() => void (process.env[Harness.VARIABLE] = "current"))
  afterAll(() => {
    if (before === undefined) delete process.env[Harness.VARIABLE]
    else process.env[Harness.VARIABLE] = before
  })
}
