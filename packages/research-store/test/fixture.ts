import { Database } from "bun:sqlite"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Layout } from "../src/layout.js"
import { Store } from "../src/store.js"

export const PROJECT = "project-1"
export const encoder = new TextEncoder()

const program = { voice: "program", id: "research@2.3.0" } as const
const reader = { voice: "agent", id: "reader" } as const
const context = (call: string) => ({
  run: "run-1",
  session: "session-1",
  message: "message-1",
  call,
  initiator: reader,
})

const made: string[] = []
const opened: { close(): void }[] = []

/** The hash algorithm the helpers below make revisions and digests with; `cleanup` sets it back to SHA-256. */
let algorithm: Canonical.Algorithm = "sha256"
export function useAlgorithm(next: Canonical.Algorithm) {
  algorithm = next
}

/** A fresh project directory, removed by `cleanup`. */
export function project() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-store-"))
  made.push(directory)
  return directory
}

/** Closes every store a test opened, since Windows will not remove a directory with an open database in it. */
export function cleanup() {
  algorithm = "sha256"
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
}

export function open(directory = project(), options: Partial<Store.Options> = {}) {
  const chosen = algorithm === "sha256" ? {} : { algorithm }
  return track(Store.open(directory, { projectId: PROJECT, ...chosen, ...options }))
}

export function track<T extends { close(): void }>(store: T) {
  opened.push(store)
  return store
}

const revision = (
  kind: ResearchRecord.Kind,
  objectId: string,
  author: unknown,
  call: string,
  body: unknown,
  parent: unknown = "none",
) =>
  ResearchRecord.create(
    {
      projectId: PROJECT,
      kind,
      schema: `${kind}@1`,
      objectId,
      parent,
      author,
      context: context(call),
      body,
    },
    algorithm,
  )

/** A source and the copy that holds `bytes`, which must already be admitted. */
export function acquired(name: string, bytes: Uint8Array) {
  const source = revision("source", `source-${name}`, program, `call-${name}`, {
    type: "article-journal",
    identifiers: [{ scheme: "doi", value: `10.1/${name}` }],
    fields: {},
  })
  const copy = revision("copy", `copy-${name}`, program, `call-${name}`, {
    source: ResearchRecord.refOf(source),
    blob: Canonical.blobDigest(bytes, algorithm),
    mediaType: "application/pdf",
    size: bytes.length,
    content: "full-text",
    retrieved: { from: "file", at: "2026-11-15T10:00:00Z" },
    licence: "none",
  })
  return { source, copy }
}

/** The extracted text of a copy, with its structure tree; both blobs must already be admitted. */
export function extracted(copy: ResearchRecord.Revision, text: Uint8Array, tree: Uint8Array) {
  return revision("representation", `representation-${copy.objectId}`, program, "call-extract", {
    copy: ResearchRecord.refOf(copy),
    blob: Canonical.blobDigest(text, algorithm),
    extractor: { id: "plain-text", version: "1" },
    tree: { digest: Canonical.blobDigest(tree, algorithm), schema: "none" },
    ocr: false,
  })
}

/** A fragment of `text` from byte `start` to `end`, quoting `quote`. */
export function quoted(
  representation: ResearchRecord.Revision,
  text: Uint8Array,
  start: number,
  end: number,
  quote: string,
) {
  return revision("fragment", `fragment-${start}-${end}`, program, "call-quote", {
    representation: ResearchRecord.refOf(representation),
    representationDigest: Canonical.blobDigest(text, algorithm),
    selector: { profile: "utf8-bytes@1", start, end, quote },
    before: "",
    after: "",
    page: "none",
  })
}

/** A claim, or a correction of one when `parent` is given. */
export function claim(objectId: string, text: string, parent?: ResearchRecord.Revision) {
  return revision(
    "claim",
    objectId,
    reader,
    `call-${objectId}`,
    { text, scope: "United States, 1979-2019", addresses: "none" },
    parent === undefined ? "none" : ResearchRecord.refOf(parent),
  )
}

export function refusal(run: () => unknown) {
  try {
    run()
  } catch (error) {
    return error as { code?: string; detail?: unknown; message?: string }
  }
  throw new Error("expected a refusal")
}

/** A paper named `name`: `size` bytes derived from the name (32 by default), and the source and copy that record it. */
export function paper(name: string, size = 32) {
  const bytes = derived(name, size)
  const { source, copy } = acquired(name, bytes)
  return { bytes, revisions: [source, copy] }
}

/** `size` bytes derived from `name`, different for every name. */
export function derived(name: string, size: number) {
  const seed = createHash("sha256").update(name).digest()
  return new Uint8Array(size).map((_, index) => seed[index % seed.length] ^ (index >> 5))
}

/** Where a stored blob is: a row of `record.db`, a file, or nowhere. */
export function storedAs(directory: string, digest: string) {
  const layout = Layout.of(directory)
  if (row(directory, digest) !== undefined) return "row"
  return fs.existsSync(Layout.blobPath(layout, digest)) ? "file" : "none"
}

/** A stored blob's bytes as they are on disk, row or file, without the store's checks. */
export function storedBytes(directory: string, digest: string) {
  return row(directory, digest) ?? new Uint8Array(fs.readFileSync(Layout.blobPath(Layout.of(directory), digest)))
}

/** Replaces a stored blob's bytes where it is, row or file, as damage from outside the store would. */
export function overwriteBlob(directory: string, digest: string, bytes: Uint8Array) {
  if (storedAs(directory, digest) === "file")
    return fs.writeFileSync(Layout.blobPath(Layout.of(directory), digest), bytes)
  raw(directory, (db) => db.query("UPDATE blobs SET bytes = ? WHERE digest = ?").run(bytes, digest))
}

/** Deletes a stored blob, row or file. */
export function removeBlob(directory: string, digest: string) {
  if (storedAs(directory, digest) === "file") return fs.rmSync(Layout.blobPath(Layout.of(directory), digest))
  raw(directory, (db) => db.query("DELETE FROM blobs WHERE digest = ?").run(digest))
}

/**
 * Rewrites a record as a build before inline blobs left it (schema 1): every row becomes its file under
 * `blobs/sha256/ab/cd/`, and the `blobs` table is dropped. Schema 1 differs from schema 2 only by that table.
 */
export function toFileLayout(directory: string) {
  const layout = Layout.of(directory)
  raw(directory, (db) => {
    db.query<{ digest: string; bytes: Uint8Array }, []>("SELECT digest, bytes FROM blobs")
      .all()
      .forEach((stored) => {
        const file = Layout.blobPath(layout, stored.digest)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, stored.bytes)
      })
    db.run("DROP TABLE blobs")
    db.run("UPDATE meta SET value = '1' WHERE key = 'schema_version'")
  })
}

function row(directory: string, digest: string) {
  const db = new Database(Layout.of(directory).database, { readonly: true })
  try {
    if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'blobs'").get() === null) return undefined
    return db.query<{ bytes: Uint8Array }, [string]>("SELECT bytes FROM blobs WHERE digest = ?").get(digest)?.bytes
  } finally {
    db.close()
  }
}

function raw(directory: string, statements: (db: Database) => void) {
  const db = new Database(Layout.of(directory).database)
  try {
    statements(db)
  } finally {
    db.close()
  }
}
