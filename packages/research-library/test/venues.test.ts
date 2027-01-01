import { afterEach, describe, expect, test } from "bun:test"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Receipt } from "../src/receipt.js"
import { Venues } from "../src/venues.js"

const made: string[] = []
afterEach(() => made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })))

function store() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-venues-"))
  made.push(directory)
  return Store.open(directory, { projectId: "project-1" })
}

const researcher: Receipt.Actor = {
  program: "opencode@0.0.0",
  context: { run: "none", session: "none", message: "none", call: "none", initiator: { voice: "researcher", id: "r" } },
  now: () => new Date("2026-12-14T12:00:00.000Z"),
}

const list = (entries: unknown[], extra: Record<string, unknown> = {}) =>
  JSON.stringify({ name: "a list", source: "https://example.org/list", entries, ...extra })

describe("reading a venue list", () => {
  test("ISSNs and domains are normalized, duplicates merged and entries sorted, so one list has one digest", () => {
    const a = Venues.parse(
      list([{ issn: "12345679" }, { domain: "https://www.Clone.example/path" }, { issn: "1234-5679", reason: "dup" }]),
    )
    const b = Venues.parse(list([{ domain: "clone.example" }, { issn: "1234-5679" }]))
    expect(a.entries).toEqual([{ domain: "clone.example" }, { issn: "1234-5679" }])
    expect(a.entries).toEqual(b.entries)
    expect(Venues.normalIssn("0000-000x")).toBe("0000-000X")
  })

  test("an entry that names no valid ISSN or domain is refused, naming it", () => {
    expect(() => Venues.parse(list([{ issn: "12-34" }]))).toThrow("entry 1: 12-34 is not an ISSN")
    expect(() => Venues.parse(list([{ domain: "not a host" }]))).toThrow("entry 1")
    expect(() => Venues.parse(list([{ reason: "nothing" }]))).toThrow("names neither an ISSN nor a domain")
    expect(() => Venues.parse(list([]))).toThrow("non-empty entries")
    expect(() => Venues.parse(JSON.stringify({ source: "x", entries: [{ issn: "1234-5679" }] }))).toThrow("name")
  })

  test("a domain entry matches its host and subdomains, never a host that only ends in the same letters", () => {
    const parsed = Venues.parse(list([{ domain: "clone.example" }, { issn: "1234-5679" }]))
    expect(Venues.matches(parsed, { issns: [], host: "journals.clone.example" })).toHaveLength(1)
    expect(Venues.matches(parsed, { issns: [], host: "notclone.example" })).toHaveLength(0)
    expect(Venues.matches(parsed, { issns: ["12345679"] })).toEqual([{ issn: "1234-5679" }])
  })
})

describe("recording a venue list", () => {
  test("is a program artifact with a receipt; the same list again writes nothing; the newest at a fence is read", () => {
    const s = store()
    try {
      expect(Venues.current(s, s.graph())).toBeUndefined()
      const first = Venues.record(s, researcher, Venues.parse(list([{ issn: "1234-5679" }])))
      expect(first.written).toBe(true)
      const fence = s.graph().lastSeq
      expect(Venues.record(s, researcher, Venues.parse(list([{ issn: "12345679" }]))).written).toBe(false)
      const second = Venues.record(s, researcher, Venues.parse(list([{ domain: "clone.example" }])))
      expect(second.written).toBe(true)
      expect(Venues.current(s, s.graph())?.list.entries).toEqual([{ domain: "clone.example" }])
      expect(Venues.current(s, s.graph(), fence)?.artifact.objectId).toBe(first.artifact.objectId)
      expect(s.verify().ok).toBe(true)
    } finally {
      s.close()
    }
  })
})
