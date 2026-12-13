import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import fs from "node:fs"
import path from "node:path"
import { blobsOf, canonical, digest, revisionId, verifyBundle, verifyFragment } from "../src/bundle/verify.mjs"
import { Blobs } from "../src/blobs.js"
import { Store } from "../src/store.js"
import {
  acquired,
  claim,
  cleanup,
  derived,
  encoder,
  extracted,
  open,
  project,
  quoted,
  refusal,
  storedAs,
  toFileLayout,
  track,
} from "./fixture.js"

afterEach(cleanup)
// Every admission and commit flushes to disk, which is slow on Windows.
setDefaultTimeout(30_000)

const PDF = encoder.encode("%PDF-1.7 exported paper")
const TEXT = encoder.encode("Union density fell from 35% to 11% between 1979 and 2019.")
const TREE = encoder.encode('{"sections":[]}')
// A paper over the inline limit, which stays a file in the record and in its bundle.
const LARGE = derived("a large exported paper", Blobs.INLINE_MAX_BYTES + 1)

/** Four commits: a source with its copy of `pdf`, its text, a quote and a claim, exported to a new directory. */
function exported(pdf = PDF) {
  const store = open()
  ;[pdf, TEXT, TREE].forEach((bytes) => store.admit(bytes))
  const { source, copy } = acquired("paper", pdf)
  const representation = extracted(copy, TEXT, TREE)
  const fragment = quoted(representation, TEXT, 0, 13, "Union density")
  ;[[source, copy], [representation], [fragment], [claim("claim-1", "Union density fell.")]].forEach((revisions) =>
    store.commit({ key: `call-${revisions[0].objectId}`, revisions }),
  )
  const directory = path.join(project(), "bundle")
  return { store, directory, fragment, result: store.exportTo(directory) }
}

const reasons = (directory: string) =>
  (verifyBundle(directory).problems as { reason: string; seq?: number }[]).map((problem) => ({
    reason: problem.reason,
    seq: problem.seq,
  }))

const lines = (directory: string) =>
  fs
    .readFileSync(path.join(directory, "log.jsonl"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line))

const hexOf = (bytes: Uint8Array) => Canonical.blobDigest(bytes).slice("sha256:".length)
const packedIndex = (directory: string): Record<string, [number, number]> =>
  JSON.parse(fs.readFileSync(path.join(directory, "packed.json"), "utf8"))

/** Flips one byte of a bundled file, packed or loose. */
function flip(directory: string, bytes: Uint8Array) {
  const at = packedIndex(directory)[hexOf(bytes)]
  const file = path.join(directory, at === undefined ? path.join("blobs", hexOf(bytes)) : "packed.bin")
  const stored = fs.readFileSync(file)
  stored[(at?.[0] ?? 0) + 3] ^= 0x01
  fs.writeFileSync(file, stored)
}

/** Deletes a bundled file: its loose file, or its entry in packed.json. */
function remove(directory: string, bytes: Uint8Array) {
  const index = packedIndex(directory)
  if (index[hexOf(bytes)] === undefined) return fs.rmSync(path.join(directory, "blobs", hexOf(bytes)))
  delete index[hexOf(bytes)]
  fs.writeFileSync(path.join(directory, "packed.json"), JSON.stringify(index))
}

const rewrite = (directory: string, commits: unknown[]) =>
  fs.writeFileSync(path.join(directory, "log.jsonl"), commits.map((commit) => `${JSON.stringify(commit)}\n`).join(""))

describe("an exported record", () => {
  test("holds the log, every cited file, a manifest naming the head, and the verifier", () => {
    const record = exported()
    const head = record.store.head()!
    expect(record.result).toMatchObject({ headSeq: 4, headDigest: head.digest, commits: 4, blobs: 3 })
    expect(record.result.verified.ok).toBe(true)
    expect(fs.readdirSync(record.directory).toSorted()).toEqual(
      ["README.txt", "blobs", "log.jsonl", "manifest.json", "packed.bin", "packed.json", "verify.mjs"].toSorted(),
    )
    expect(JSON.parse(fs.readFileSync(path.join(record.directory, "manifest.json"), "utf8"))).toEqual({
      format: "research-bundle@2",
      contract: "research-record@1",
      contractRevision: 6,
      algorithm: "sha256",
      projectId: record.store.projectId,
      headSeq: 4,
      headDigest: head.digest,
    })
    expect(verifyBundle(record.directory)).toEqual({ ok: true, headSeq: 4, headDigest: head.digest, problems: [] })
  })

  test("verifies under Node alone, run from inside the bundle", () => {
    const record = exported()
    const run = Bun.spawnSync(["node", "verify.mjs", "--json"], { cwd: record.directory })
    expect(run.exitCode).toBe(0)
    expect(JSON.parse(run.stdout.toString())).toMatchObject({ ok: true, headSeq: 4 })
  })

  test("is written only to a new or empty directory", () => {
    const record = exported()
    expect(refusal(() => record.store.exportTo(record.directory)).code).toBe("invalid-argument")
  })

  test("of an empty record names the genesis as its head", () => {
    const store = open()
    const directory = path.join(project(), "bundle")
    expect(store.exportTo(directory)).toMatchObject({ headSeq: 0, commits: 0, blobs: 0 })
    expect(verifyBundle(directory)).toMatchObject({ ok: true, headSeq: 0 })
  })
})

describe("an exported record's files", () => {
  test("are packed into one file when small and copied as files when large; a copy verifies under Node alone", () => {
    const record = exported(LARGE)
    expect(fs.readdirSync(path.join(record.directory, "blobs"))).toEqual([hexOf(LARGE)])
    const index = packedIndex(record.directory)
    expect(Object.keys(index).toSorted()).toEqual([hexOf(TEXT), hexOf(TREE)].toSorted())
    const pack = fs.readFileSync(path.join(record.directory, "packed.bin"))
    expect(pack.length).toBe(TEXT.length + TREE.length)
    const [offset] = index[hexOf(TEXT)]
    expect(new Uint8Array(pack.subarray(offset, offset + TEXT.length))).toEqual(TEXT)
    expect(record.result).toMatchObject({ blobs: 3, verified: { ok: true } })
    // A copy somewhere else, checked by the verifier it carries, with no OpenCode and no SQLite.
    const copy = path.join(project(), "copied")
    fs.cpSync(record.directory, copy, { recursive: true })
    const run = Bun.spawnSync(["node", path.join(copy, "verify.mjs"), copy, "--json"])
    expect(run.exitCode).toBe(0)
    expect(JSON.parse(run.stdout.toString())).toMatchObject({ ok: true, headSeq: 4, problems: [] })
  })

  test("of a record written before inline blobs are packed the same way", () => {
    const store = open()
    const directory = path.dirname(store.layout.root)
    ;[LARGE, TEXT, TREE].forEach((bytes) => store.admit(bytes))
    const { source, copy } = acquired("paper", LARGE)
    store.commit({ revisions: [source, copy, extracted(copy, TEXT, TREE)] })
    store.close()
    toFileLayout(directory)
    expect(storedAs(directory, Canonical.blobDigest(TEXT))).toBe("file")
    const bundle = path.join(project(), "bundle")
    const result = track(Store.openReadOnly(directory)).exportTo(bundle)
    expect(result).toMatchObject({ blobs: 3, verified: { ok: true } })
    expect(Object.keys(packedIndex(bundle)).toSorted()).toEqual([hexOf(TEXT), hexOf(TREE)].toSorted())
    expect(fs.readdirSync(path.join(bundle, "blobs"))).toEqual([hexOf(LARGE)])
    expect(verifyBundle(bundle)).toMatchObject({ ok: true, headSeq: 1 })
  })

  test("in a research-bundle@1 bundle, every one loose in blobs/, still verify", () => {
    const record = exported()
    const index = packedIndex(record.directory)
    const pack = fs.readFileSync(path.join(record.directory, "packed.bin"))
    Object.entries(index).forEach(([hex, [offset, length]]) =>
      fs.writeFileSync(path.join(record.directory, "blobs", hex), pack.subarray(offset, offset + length)),
    )
    fs.rmSync(path.join(record.directory, "packed.bin"))
    fs.rmSync(path.join(record.directory, "packed.json"))
    const manifest = path.join(record.directory, "manifest.json")
    const previous = JSON.parse(fs.readFileSync(manifest, "utf8"))
    fs.writeFileSync(manifest, JSON.stringify({ ...previous, format: "research-bundle@1" }))
    expect(verifyBundle(record.directory)).toMatchObject({ ok: true, headSeq: 4, problems: [] })
  })
})

describe("a tampered bundle", () => {
  for (const [where, pdf] of [
    ["packed", PDF],
    ["a loose file", LARGE],
  ] as const) {
    test(`a flipped byte, ${where}, is reported at the blob`, () => {
      const record = exported(pdf)
      flip(record.directory, pdf)
      expect(reasons(record.directory)).toEqual([{ reason: "blob-corrupt", seq: 1 }])
    })

    test(`a deleted file, ${where}, is reported missing`, () => {
      const record = exported(pdf)
      remove(record.directory, pdf)
      expect(reasons(record.directory)).toEqual([{ reason: "blob-missing", seq: 1 }])
    })
  }

  test("a packed entry pointing outside packed.bin is reported as damage", () => {
    const record = exported()
    const index = packedIndex(record.directory)
    index[hexOf(TREE)] = [1_000_000, TREE.length]
    fs.writeFileSync(path.join(record.directory, "packed.json"), JSON.stringify(index))
    expect(reasons(record.directory)).toEqual([{ reason: "blob-corrupt", seq: 2 }])
  })

  test("an edited body under its old id is reported at its revision", () => {
    const record = exported()
    const commits = lines(record.directory)
    commits[3].revisions[0].body.text = "Union density rose."
    rewrite(record.directory, commits)
    expect(reasons(record.directory)).toEqual([{ reason: "revision-invalid", seq: 4 }])
  })

  // An id says nothing of a body's shape, so a body rewritten under a fresh id reaches the file and quote checks.
  for (const [what, kind, body] of [
    ["a source with no fields", "source", {}],
    ["a null body", "source", null],
    ["a receipt with no step", "receipt", {}],
    ["a representation with no tree", "representation", { blob: Canonical.blobDigest(TEXT) }],
    ["a copy with no blob", "copy", {}],
  ] as const) {
    test(`${what}, under a fresh id, is reported at its revision and not thrown`, () => {
      const record = exported()
      const commits = lines(record.directory)
      const { revisionId: _revisionId, ...preimage } = commits[3].revisions[0]
      const malformed = { ...preimage, kind, schema: `${kind}@1`, author: { voice: "program", id: "test" }, body }
      commits[3].revisions = [{ ...malformed, revisionId: digest(malformed) }]
      rewrite(record.directory, commits)
      expect(reasons(record.directory)).toEqual([
        { reason: "request-mismatch", seq: 4 },
        { reason: "revision-invalid", seq: 4 },
      ])
    })
  }

  test("a kind that only reads as one is refused, so its files are not skipped", () => {
    const record = exported()
    const commits = lines(record.directory)
    const { revisionId: _revisionId, ...preimage } = commits[0].revisions[1]
    // `["copy"]` looks up and prints as `copy` but matches no kind when the copy's file is looked for.
    const disguised = { ...preimage, kind: [preimage.kind] }
    commits[0].revisions[1] = { ...disguised, revisionId: digest(disguised) }
    rewrite(record.directory, commits)
    expect(reasons(record.directory)).toEqual([
      { reason: "request-mismatch", seq: 1 },
      { reason: "revision-invalid", seq: 1 },
    ])
  })

  test("a chain that states no digests does not pass by comparing nothing with nothing", () => {
    const record = exported()
    // An unhashable key makes each commit's digest incomputable, which once equalled a digest that was left out.
    const commits = lines(record.directory).map(({ digest: _digest, prev: _prev, ...commit }) => ({
      ...commit,
      key: "\ud800",
    }))
    rewrite(record.directory, commits)
    const manifest = JSON.parse(fs.readFileSync(path.join(record.directory, "manifest.json"), "utf8"))
    delete manifest.headDigest
    fs.writeFileSync(path.join(record.directory, "manifest.json"), JSON.stringify(manifest))
    expect(reasons(record.directory)).toEqual([
      ...[1, 2, 3, 4].flatMap((seq) => [
        { reason: "prev-mismatch", seq },
        { reason: "digest-mismatch", seq },
      ]),
      { reason: "head-mismatch", seq: 4 },
    ])
  })

  test("a manifest whose project id cannot be hashed is refused and not thrown", () => {
    const record = exported()
    const manifest = JSON.parse(fs.readFileSync(path.join(record.directory, "manifest.json"), "utf8"))
    fs.writeFileSync(path.join(record.directory, "manifest.json"), JSON.stringify({ ...manifest, projectId: "\ud800" }))
    expect(reasons(record.directory)).toEqual([{ reason: "manifest-invalid", seq: undefined }])
  })

  test("a log line that is JSON but not a commit is reported and not thrown", () => {
    const record = exported()
    fs.appendFileSync(path.join(record.directory, "log.jsonl"), "null\n7\n")
    expect(reasons(record.directory)).toEqual([
      { reason: "malformed-commit", seq: undefined },
      { reason: "malformed-commit", seq: undefined },
    ])
  })

  test("a quote rewritten with a fresh id is reported at the fragment and breaks the chain", () => {
    const record = exported()
    const { revisionId: _revisionId, ...preimage } = record.fragment
    const body = record.fragment.body as ResearchRecord.Body<"fragment">
    const rewritten = ResearchRecord.create({
      ...preimage,
      body: { ...body, selector: { ...body.selector, quote: "Union densitY" } },
    })
    const commits = lines(record.directory)
    commits[2].revisions = [rewritten]
    rewrite(record.directory, commits)
    expect(reasons(record.directory)).toEqual([
      { reason: "request-mismatch", seq: 3 },
      { reason: "fragment-mismatch", seq: 3 },
    ])
  })

  test("a removed newest commit leaves a chain that no longer ends at the manifest's head", () => {
    const record = exported()
    rewrite(record.directory, lines(record.directory).slice(0, 3))
    expect(reasons(record.directory)).toEqual([{ reason: "head-mismatch", seq: 3 }])
  })

  test("a removed middle commit leaves a gap and a broken link", () => {
    const record = exported()
    const commits = lines(record.directory)
    rewrite(record.directory, [...commits.slice(0, 1), ...commits.slice(2)])
    expect(reasons(record.directory)).toEqual([
      { reason: "seq-gap", seq: 3 },
      { reason: "prev-mismatch", seq: 3 },
    ])
  })

  test("a missing manifest is refused before anything else is read", () => {
    const record = exported()
    fs.rmSync(path.join(record.directory, "manifest.json"))
    expect(reasons(record.directory)).toEqual([{ reason: "manifest-invalid", seq: undefined }])
  })

  test("the verifier exits non-zero and names the problem", () => {
    const record = exported()
    remove(record.directory, TREE)
    const run = Bun.spawnSync(["node", path.join(record.directory, "verify.mjs"), record.directory])
    expect(run.exitCode).toBe(1)
    expect(run.stdout.toString()).toContain("blob-missing at commit 2")
  })
})

// The verifier is written apart from research-record, so it is held to the same frozen vectors as the Python one.
describe("the verifier against research-record's frozen vectors", () => {
  const vectors = path.join(import.meta.dir, "..", "..", "research-record", "test", "vectors")
  const canonicalVectors = JSON.parse(fs.readFileSync(path.join(vectors, "canonical-json.json"), "utf8"))
  const revisionVectors = JSON.parse(fs.readFileSync(path.join(vectors, "revisions.json"), "utf8"))
  const code = (run: () => unknown) => {
    try {
      run()
      return "ok"
    } catch (error) {
      return (error as { code?: string }).code
    }
  }
  const double = (bits: string) => new DataView(Uint8Array.from(Buffer.from(bits, "hex")).buffer).getFloat64(0)

  test("canonical JSON and its digests", () => {
    canonicalVectors.valid.forEach((vector: { json: string; canonical: string; digest: string }) => {
      expect(canonical(JSON.parse(vector.json))).toBe(vector.canonical)
      expect(digest(JSON.parse(vector.json))).toBe(vector.digest)
    })
    canonicalVectors.invalid.forEach((vector: { json: string; code: string }) =>
      expect(code(() => canonical(JSON.parse(vector.json)))).toBe(vector.code),
    )
    canonicalVectors.numbers.forEach((vector: { bits: string; canonical: string }) =>
      expect(canonical(double(vector.bits))).toBe(vector.canonical),
    )
    canonicalVectors.invalidNumbers.forEach((vector: { bits: string; code: string }) =>
      expect(code(() => canonical(double(vector.bits)))).toBe(vector.code),
    )
  })

  test("revision ids, refusals, and the files each revision needs", () => {
    revisionVectors.revisions.forEach((vector: { revision: ResearchRecord.Revision }) => {
      expect(revisionId(vector.revision)).toBe(vector.revision.revisionId)
      expect(blobsOf(vector.revision).toSorted()).toEqual(
        [...new Set(ResearchRecord.blobs(vector.revision))].toSorted(),
      )
    })
    revisionVectors.refusals.forEach((vector: { revision: unknown; code: string }) =>
      expect(code(() => revisionId(vector.revision))).toBe(vector.code),
    )
  })

  test("quotes", () => {
    revisionVectors.fragments.forEach(
      (vector: { text: string; representationDigest: string; selector: unknown; result: string }) =>
        expect(
          code(() => verifyFragment(vector.representationDigest, vector.selector, encoder.encode(vector.text))),
        ).toBe(vector.result),
    )
  })
})
