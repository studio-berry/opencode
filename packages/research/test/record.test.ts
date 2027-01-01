import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Record } from "../src/record.js"

const made: string[] = []
const saved = process.env.OPENCODE_RESEARCH_HASH
afterEach(() => {
  if (saved === undefined) delete process.env.OPENCODE_RESEARCH_HASH
  if (saved !== undefined) process.env.OPENCODE_RESEARCH_HASH = saved
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const directory = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "research-record-handle-"))
  made.push(dir)
  return dir
}

/** Opens the record through a handle and returns its algorithm, releasing it again. */
const algorithmOf = (at: string) => {
  const handle = Record.handle(at, "project-1")
  try {
    return handle.get()?.algorithm
  } finally {
    handle.release()
  }
}

test("a new record is SHA-256 unless OPENCODE_RESEARCH_HASH names SHA3-256", () => {
  delete process.env.OPENCODE_RESEARCH_HASH
  expect(algorithmOf(directory())).toBe("sha256")
  process.env.OPENCODE_RESEARCH_HASH = "sha3-256"
  expect(algorithmOf(directory())).toBe("sha3-256")
})

test("an existing record keeps its algorithm whatever the variable says", () => {
  const at = directory()
  delete process.env.OPENCODE_RESEARCH_HASH
  expect(algorithmOf(at)).toBe("sha256")
  process.env.OPENCODE_RESEARCH_HASH = "sha3-256"
  expect(algorithmOf(at)).toBe("sha256")
})

test("handles on one directory share one record, whatever project id each was given", () => {
  const at = directory()
  const before = Record.handle(at, "project-1")
  const after = Record.handle(at, "project-2")
  try {
    const store = before.get()
    expect(after.get()).toBe(store)
    expect(store?.projectId).toBe("project-1")
    // The last holder closes it, so releasing one leaves the other's record open.
    before.release()
    expect(after.get()?.head()).toBeUndefined()
  } finally {
    before.release()
    after.release()
  }
})

test("an unknown algorithm is refused before anything is created", () => {
  const at = directory()
  process.env.OPENCODE_RESEARCH_HASH = "md5"
  expect(() => algorithmOf(at)).toThrow("OPENCODE_RESEARCH_HASH")
  expect(fs.existsSync(path.join(at, ".research", "record.db"))).toBe(false)
})

test("a typo in the variable does not stop an existing record from opening", () => {
  const at = directory()
  delete process.env.OPENCODE_RESEARCH_HASH
  expect(algorithmOf(at)).toBe("sha256")
  process.env.OPENCODE_RESEARCH_HASH = "sha3_256"
  expect(algorithmOf(at)).toBe("sha256")
})
