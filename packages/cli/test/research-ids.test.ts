import { describe, expect, test } from "bun:test"
import type { Graph } from "@opencode/research-record"
import { resolve, short } from "../src/commands/handlers/research/shared"

/** A graph whose heads are these objects: all `resolve` reads. */
const graph = (...objects: [kind: string, objectId: string][]) =>
  ({
    lastSeq: 1,
    heads: () => objects.map(([kind, objectId]) => ({ revision: { kind, objectId } })),
  }) as unknown as Graph.Graph

const record = graph(
  ["claim", "claim-3880591bd1c8cbbf"],
  ["claim", "claim-02ba5d8c4580903a"],
  ["source", "source-3880aaaa00000000"],
  ["decision", "decision-adoption-claim-1"],
)

describe("record ids at the terminal", () => {
  test("print as the first 8 digits of their random part, like a short commit id", () => {
    expect(short("claim-3880591bd1c8cbbf")).toBe("3880591b")
    expect(short("run-50c58ea02633b1d1")).toBe("50c58ea0")
    // An id without a 16-digit random part is shown whole.
    expect(short("claim-1")).toBe("claim-1")
  })

  test("resolve from a short id, with or without the kind, or from the full id", () => {
    expect(resolve(record, "3880591b")).toBe("claim-3880591bd1c8cbbf")
    expect(resolve(record, "02ba")).toBe("claim-02ba5d8c4580903a")
    expect(resolve(record, "claim-3880")).toBe("claim-3880591bd1c8cbbf")
    expect(resolve(record, "source-3880")).toBe("source-3880aaaa00000000")
    expect(resolve(record, "3880", "claim")).toBe("claim-3880591bd1c8cbbf")
    expect(resolve(record, "claim-3880591bd1c8cbbf")).toBe("claim-3880591bd1c8cbbf")
    expect(resolve(record, "decision-adoption-claim-1")).toBe("decision-adoption-claim-1")
  })

  test("refuse an ambiguous, unknown or too short id, saying why", () => {
    expect(() => resolve(record, "3880")).toThrow("the id 3880 names 2 objects (3880591b, a claim; 3880aaaa, a source)")
    expect(() => resolve(record, "ffff")).toThrow("no object has the id ffff")
    expect(() => resolve(record, "388")).toThrow("no object has the id 388")
    expect(() => resolve(record, "02ba", "source")).toThrow("no source has the id 02ba")
  })
})
