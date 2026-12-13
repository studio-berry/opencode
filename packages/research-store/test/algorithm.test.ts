import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Database } from "bun:sqlite"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { verifyBundle } from "../src/bundle/verify.mjs"
import { Blobs } from "../src/blobs.js"
import { Layout } from "../src/layout.js"
import { Store } from "../src/store.js"
import {
  acquired,
  claim,
  cleanup,
  derived,
  encoder,
  extracted,
  open,
  PROJECT,
  project,
  quoted,
  refusal,
  track,
  useAlgorithm,
} from "./fixture.js"

afterEach(cleanup)
setDefaultTimeout(30_000)

const TEXT = encoder.encode("Union density fell from 35% to 11% between 1979 and 2019.")
const TREE = encoder.encode('{"sections":[]}')
// Over the inline limit, so it is stored as a file under blobs/<algorithm>/.
const PDF = derived("a large paper", Blobs.INLINE_MAX_BYTES + 1)

/** A record of four commits, in the fixture's current algorithm. */
function written(directory = project()) {
  const store = open(directory)
  ;[PDF, TEXT, TREE].forEach((bytes) => store.admit(bytes))
  const { source, copy } = acquired("paper", PDF)
  const representation = extracted(copy, TEXT, TREE)
  const fragment = quoted(representation, TEXT, 0, 13, "Union density")
  ;[[source, copy], [representation], [fragment], [claim("claim-1", "Union density fell.")]].forEach((revisions) =>
    store.commit({ revisions }),
  )
  return { store, directory, pdf: (copy.body as { readonly blob: string }).blob }
}

describe("a SHA3-256 record", () => {
  test("hashes everything with SHA3-256 and verifies", () => {
    useAlgorithm("sha3-256")
    const { store, directory, pdf } = written()
    expect(store.algorithm).toBe("sha3-256")
    const head = store.head()!
    expect(head.digest.startsWith("sha3-256:")).toBe(true)
    expect(store.admit(TEXT).digest).toBe(Canonical.blobDigest(TEXT, "sha3-256"))
    expect(store.verify()).toMatchObject({ ok: true, headSeq: 4, problems: [] })
    // The large blob is a file under its algorithm's folder.
    const file = Layout.blobPath(Layout.of(directory), pdf)
    expect(file).toContain(path.join("blobs", "sha3-256"))
    expect(fs.existsSync(file)).toBe(true)
    expect(store.readBlob(pdf as Canonical.Digest)).toEqual(PDF)
  })

  test("keeps its algorithm when reopened, and refuses to be reopened as SHA-256", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    store.close()
    const again = track(Store.open(directory, { projectId: PROJECT }))
    expect(again.algorithm).toBe("sha3-256")
    expect(again.verify().ok).toBe(true)
    const reader = track(Store.openReadOnly(directory))
    expect(reader.algorithm).toBe("sha3-256")
    expect(reader.verify().ok).toBe(true)
    expect(refusal(() => Store.open(directory, { projectId: PROJECT, algorithm: "sha256" })).code).toBe(
      "algorithm-mismatch",
    )
  })

  test("is schema 3, so a build that hashes only with SHA-256 refuses it as unsupported", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    store.close()
    const raw = new Database(Layout.of(directory).database, { readonly: true })
    const version = raw.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema_version'").get()!.value
    raw.close()
    expect(version).toBe("3")
  })

  test("a preferred algorithm creates a record with it, and opens one of the other algorithm as it is", () => {
    const fresh = project()
    expect(track(Store.open(fresh, { projectId: PROJECT, preferAlgorithm: "sha3-256" })).algorithm).toBe("sha3-256")
    useAlgorithm("sha256")
    const { store, directory } = written()
    store.close()
    expect(track(Store.open(directory, { projectId: PROJECT, preferAlgorithm: "sha3-256" })).algorithm).toBe("sha256")
  })

  test("an unknown algorithm is refused before anything is written", () => {
    const fresh = path.join(project(), "nested")
    expect(refusal(() => Store.open(fresh, { projectId: PROJECT, algorithm: "md5" as Canonical.Algorithm })).code).toBe(
      "invalid-argument",
    )
    expect(fs.existsSync(fresh)).toBe(false)
  })

  test("refuses a revision made with SHA-256", () => {
    useAlgorithm("sha3-256")
    const { store } = written()
    useAlgorithm("sha256")
    expect(refusal(() => store.commit({ revisions: [claim("claim-2", "Made with SHA-256.")] })).code).toBe(
      "algorithm-mismatch",
    )
    expect(store.head()!.seq).toBe(4)
  })

  test("exports a bundle that verify.mjs checks under Node, naming its algorithm", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    const bundle = path.join(directory, "bundle")
    const exported = store.exportTo(bundle)
    expect(exported.verified.ok).toBe(true)
    const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8"))
    expect(manifest).toMatchObject({
      format: "research-bundle@3",
      algorithm: "sha3-256",
      contractRevision: ResearchRecord.REVISION,
    })
    expect(verifyBundle(bundle)).toMatchObject({ ok: true, headSeq: 4, headDigest: exported.headDigest })
    const node = spawnSync("node", [path.join(bundle, "verify.mjs")], { encoding: "utf8" })
    expect(node.status).toBe(0)
    expect(node.stdout).toContain("4 commits verify")
  })

  test("the Python verifier recomputes every revision id and quote of the exported bundle", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    const bundle = path.join(directory, "bundle")
    store.exportTo(bundle)
    const python = path.join(import.meta.dir, "..", "..", "research-record", "python")
    // Every revision's id, recomputed by research_record with the algorithm the id names; and each quote checked.
    const script = [
      "import json, sys",
      `sys.path.insert(0, ${JSON.stringify(python)})`,
      "from research_record.verify import revision_id, verify_fragment",
      "bundle = sys.argv[1]",
      "index = json.load(open(bundle + '/packed.json'))",
      "pack = open(bundle + '/packed.bin', 'rb').read()",
      "count = 0",
      "for line in open(bundle + '/log.jsonl'):",
      "    for revision in json.loads(line)['revisions']:",
      "        assert revision['revisionId'].startswith('sha3-256:')",
      "        assert revision_id(revision) == revision['revisionId']",
      "        count += 1",
      "        if revision['kind'] == 'fragment':",
      "            digest = revision['body']['representationDigest']",
      "            offset, length = index[digest.split(':', 1)[1]]",
      "            verify_fragment(digest, revision['body']['selector'], pack[offset:offset + length])",
      "print(count)",
    ].join("\n")
    // On Windows `python3` can be the Store alias, which runs nothing and says so on stderr; `python` is tried next.
    const run = ["python3", "python"]
      .map((command) => spawnSync(command, ["-I", "-c", script, bundle], { encoding: "utf8" }))
      .find((result) => result.error === undefined && !result.stderr.includes("Python was not found"))
    if (run === undefined) return // No Python on this machine; the vectors test covers the verifier itself.
    expect(run.stderr).toBe("")
    expect(run.stdout.trim()).toBe("5")
  })

  test("a bundle relabeled as SHA-256 does not verify", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    const bundle = path.join(directory, "bundle")
    store.exportTo(bundle)
    const file = path.join(bundle, "manifest.json")
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
    fs.writeFileSync(file, JSON.stringify({ ...manifest, algorithm: "sha256" }))
    expect(verifyBundle(bundle).ok).toBe(false)
    fs.writeFileSync(file, JSON.stringify({ ...manifest, algorithm: "md5" }))
    expect(verifyBundle(bundle).problems).toEqual([expect.objectContaining({ reason: "manifest-invalid" })])
  })

  test("a manifest whose format and algorithm disagree is refused", () => {
    useAlgorithm("sha3-256")
    const { store, directory } = written()
    const bundle = path.join(directory, "bundle")
    store.exportTo(bundle)
    const file = path.join(bundle, "manifest.json")
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"))
    fs.writeFileSync(file, JSON.stringify({ ...manifest, format: "research-bundle@2" }))
    expect(verifyBundle(bundle).problems).toEqual([expect.objectContaining({ reason: "manifest-invalid" })])
  })

  test("is refused once its algorithm is removed or relabeled, even while it is empty", () => {
    useAlgorithm("sha3-256")
    const directory = project()
    open(directory).close()
    const edited = (statement: string) => {
      const raw = new Database(Layout.of(directory).database)
      raw.run(statement)
      raw.close()
    }
    edited("UPDATE meta SET value = 'sha256' WHERE key = 'hash_algorithm'")
    expect(refusal(() => Store.open(directory, { projectId: PROJECT })).code).toBe("store-corrupt")
    expect(refusal(() => Store.openReadOnly(directory)).code).toBe("store-corrupt")
    edited("DELETE FROM meta WHERE key = 'hash_algorithm'")
    expect(refusal(() => Store.open(directory, { projectId: PROJECT })).code).toBe("store-corrupt")
    // A schema 2 record cannot be relabeled the other way either.
    edited("UPDATE meta SET value = '2' WHERE key = 'schema_version'")
    edited("INSERT INTO meta(key, value) VALUES ('hash_algorithm', 'sha3-256')")
    expect(refusal(() => Store.open(directory, { projectId: PROJECT })).code).toBe("store-corrupt")
  })

  test("its graph names SHA3-256 even before the first commit", () => {
    useAlgorithm("sha3-256")
    const store = open()
    expect(store.graph().algorithm).toBe("sha3-256")
    const { store: full } = written()
    expect(full.graph().algorithm).toBe("sha3-256")
  })

  test("an empty record's head is its SHA3-256 genesis", () => {
    useAlgorithm("sha3-256")
    const store = open()
    const exported = store.exportTo(path.join(project(), "bundle"))
    expect(exported.headDigest).toBe(Canonical.digest({ chain: "research-commit@1", projectId: PROJECT }, "sha3-256"))
    expect(verifyBundle(exported.directory).ok).toBe(true)
  })
})

describe("a SHA-256 record", () => {
  test("is the default, as before, under blobs/sha256/", () => {
    const { store, directory, pdf } = written()
    expect(store.algorithm).toBe("sha256")
    expect(store.head()!.digest.startsWith("sha256:")).toBe(true)
    expect(Layout.blobPath(Layout.of(directory), pdf)).toContain(path.join("blobs", "sha256"))
    expect(store.verify().ok).toBe(true)
  })

  test("made before the choice existed opens as SHA-256", () => {
    const { store, directory } = written()
    store.close()
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
    const db = new Database(Layout.of(directory).database)
    db.run("DELETE FROM meta WHERE key = 'hash_algorithm'")
    db.close()
    const again = track(Store.open(directory, { projectId: PROJECT }))
    expect(again.algorithm).toBe("sha256")
    expect(again.verify().ok).toBe(true)
    expect(refusal(() => Store.open(directory, { projectId: PROJECT, algorithm: "sha3-256" })).code).toBe(
      "algorithm-mismatch",
    )
  })

  test("refuses a revision made with SHA3-256", () => {
    const { store } = written()
    useAlgorithm("sha3-256")
    expect(refusal(() => store.commit({ revisions: [claim("claim-2", "Made with SHA3-256.")] })).code).toBe(
      "algorithm-mismatch",
    )
  })
})

test("an unknown algorithm is refused", () => {
  expect(
    refusal(() => Store.open(project(), { projectId: PROJECT, algorithm: "md5" as Canonical.Algorithm })).code,
  ).toBe("invalid-argument")
})

test("what predates the choice is SHA-256 for good, apart from the default for new records (#144)", () => {
  expect(Canonical.LEGACY_ALGORITHM).toBe("sha256")
  // An explicit SHA-256 record is schema 2 and exports as research-bundle@2; that tie is to the legacy algorithm, so
  // changing the default for new records later leaves old records and bundles reading as they do.
  const { store, directory } = written(project())
  const bundle = path.join(directory, "bundle")
  store.exportTo(bundle)
  expect(JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json"), "utf8")).format).toBe("research-bundle@2")
})
