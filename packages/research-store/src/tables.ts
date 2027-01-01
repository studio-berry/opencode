export * as Tables from "./tables.js"

import { Database } from "bun:sqlite"
import { Canonical } from "@opencode/research-record"
import fs from "node:fs"
import { StoreError, codeOf } from "./error.js"

/**
 * Schema 2 added the `blobs` table. A schema 1 record still opens: a writer adds the table, a reader reads its files.
 * Schema 3 is schema 2 hashed with an algorithm other than SHA-256 (`hash_algorithm` in `meta`). A SHA-256 record
 * stays at 2, so builds from before the choice still read it; they refuse a schema 3 record as unsupported instead of
 * reporting each of its ids as damaged.
 */
export const SCHEMA_VERSION = 2
const SCHEMA_OTHER_HASH = 3
const READABLE = [1, SCHEMA_VERSION, SCHEMA_OTHER_HASH]

const schemaFor = (algorithm: Canonical.Algorithm) =>
  algorithm === Canonical.LEGACY_ALGORITHM ? SCHEMA_VERSION : SCHEMA_OTHER_HASH

export interface CommitRow {
  readonly seq: number
  readonly prev: string
  readonly digest: string
  readonly key: string | null
  readonly request: string
  readonly revisions: string
}

// A rowid table: rows of up to 100 KB spill onto overflow pages, which a WITHOUT ROWID table handles badly.
const BLOBS = "CREATE TABLE blobs (digest TEXT PRIMARY KEY, bytes BLOB NOT NULL) STRICT"

/**
 * `commits` is the chain: each row's digest covers its sequence, the previous digest, its idempotency key and the
 * digest of its ordered revision ids. `revisions` holds each revision's canonical JSON. `blob_refs` is an index derived
 * from the revisions, which verify recomputes; it is not chained. `blobs` holds the bytes of each blob small enough to be
 * a row (`Blobs.INLINE_MAX_BYTES`) under its digest; larger blobs are files.
 */
const SCHEMA = [
  "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT",
  `CREATE TABLE commits (
    seq INTEGER PRIMARY KEY,
    prev TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    key TEXT UNIQUE,
    request TEXT NOT NULL,
    revisions TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX commits_request ON commits(request)",
  `CREATE TABLE revisions (
    revision_id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL,
    object_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    json TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX revisions_object ON revisions(object_id, seq)",
  `CREATE TABLE blob_refs (
    digest TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (digest, seq)
  ) STRICT`,
  BLOBS,
]

/**
 * Opens the one connection a writing process uses, creating the record when it is new. An existing record is checked
 * with a read, so opening never queues behind a long commit; a new one creates its schema inside an immediate
 * transaction, so processes opening it at once agree on one schema. Opening waits for locks in its own short steps, as
 * `immediate` does, not in SQLite's backoff; the connection gets its busy timeout once it is open.
 */
export function openWriter(
  file: string,
  /** The project id of a record created by this call; an existing record keeps its own, which is returned. */
  projectId: string,
  busyTimeoutMs: number,
  algorithm?: Canonical.Algorithm,
  /** The algorithm a record created by this call uses when `algorithm` names none; an existing record keeps its own. */
  prefer?: Canonical.Algorithm,
) {
  const created = algorithm ?? prefer ?? Canonical.DEFAULT_ALGORITHM
  const deadline = Date.now() + busyTimeoutMs
  const db = new Database(file, { create: true, strict: true })
  const ready = () => {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    return { db, projectId: projectIdOf(db, file), algorithm: algorithmOf(db) }
  }
  try {
    db.run("PRAGMA busy_timeout = 0")
    // A connection that has read nothing yet does not know the record is already in WAL mode, and setting the mode
    // then waits for the write lock: behind writers committing back to back, past the deadline. After a read it is a
    // no-op, so the record is read first.
    const existing = retry(() => hasMeta(db), deadline)
    // SQLite does not wait out a lock when switching the journal mode, so several processes opening a new record at
    // once retry it until the deadline.
    retry(() => db.run("PRAGMA journal_mode = WAL"), deadline)
    db.run("PRAGMA synchronous = FULL")
    // Processes opening a new record at once find it empty; one creates it, and the rest find its schema with a read
    // instead of queueing for the write lock behind its first commits.
    if (existing || retry(() => hasMeta(db), deadline)) {
      retry(() => assertMatches(db, file, algorithm), deadline)
      const version = retry(() => Number(meta(db, "schema_version")), deadline)
      if (version === 1) retry(() => upgrade(db), deadline)
      return ready()
    }
    retry(
      () =>
        db
          .transaction(() => {
            if (hasMeta(db)) return assertMatches(db, file, algorithm)
            SCHEMA.forEach((statement) => db.run(statement))
            db.query("INSERT INTO meta(key, value) VALUES (?, ?), (?, ?), (?, ?)").run(
              "schema_version",
              String(schemaFor(created)),
              "project_id",
              projectId,
              "hash_algorithm",
              created,
            )
          })
          .immediate(),
      deadline,
    )
    return ready()
  } catch (error) {
    db.close()
    throw notARecord(error, file)
  }
}

/**
 * Opens a record for reading only: nothing is swept, no schema is created and no write lock is taken. SQLite still
 * creates the `-wal` and `-shm` files beside a WAL database it reads.
 */
export function openReader(file: string, busyTimeoutMs: number) {
  if (!fs.existsSync(file)) throw new StoreError("store-mismatch", `${file} does not exist`)
  const db = new Database(file, { readonly: true, strict: true })
  try {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
    if (!hasMeta(db)) throw new StoreError("store-mismatch", `${file} is not a research record`)
    const projectId = projectIdOf(db, file)
    assertSchema(db)
    return { db, projectId, algorithm: algorithmOf(db) }
  } catch (error) {
    db.close()
    throw notARecord(error, file)
  }
}

/** The project id the record was created with. Its refs and its chain are hashed with it, so it never changes. */
function projectIdOf(db: Database, file: string) {
  const projectId = meta(db, "project_id")
  if (projectId === undefined) throw new StoreError("store-mismatch", `${file} names no project`)
  return projectId
}

/**
 * The record's hash algorithm, fixed when it was created. A record made before the choice existed names none and is
 * SHA-256.
 */
export function algorithmOf(db: Database): Canonical.Algorithm {
  const stored = meta(db, "hash_algorithm")
  if (stored !== undefined && !Canonical.isAlgorithm(stored))
    throw new StoreError("unsupported-schema", `the record hashes with ${stored}, which this build does not know`)
  const algorithm = stored ?? Canonical.LEGACY_ALGORITHM
  // The schema version says which kind of algorithm the record was created with, so removing or relabeling
  // `hash_algorithm` cannot turn a record into one of the other kind, not even while it is still empty.
  const version = Number(meta(db, "schema_version"))
  if ((version === SCHEMA_OTHER_HASH) !== (algorithm !== Canonical.LEGACY_ALGORITHM))
    throw new StoreError("store-corrupt", `a schema ${version} record does not hash with ${algorithm}`)
  return algorithm
}

export function meta(db: Database, key: string) {
  const row = db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)
  return row?.value
}

/**
 * Runs `run` in an immediate transaction, waiting up to `busyTimeoutMs` for the write lock, and refuses with
 * `writer-busy` after that. The store waits itself rather than through SQLite's busy handler, which backs off to
 * 100 ms sleeps: with writers committing back to back the lock is nearly always held, and the writer that has waited
 * longest would look least often and lose it to each new arrival. Here every waiter looks every few milliseconds. Only
 * a transaction refused at `BEGIN`, before it wrote anything, is tried again.
 */
export function immediate<T>(db: Database, busyTimeoutMs: number, run: () => T): T {
  const deadline = Date.now() + busyTimeoutMs
  db.run("PRAGMA busy_timeout = 0")
  try {
    for (;;) {
      try {
        return db.transaction(run).immediate()
      } catch (error) {
        if (!isBusy(error)) throw error
        if (Date.now() >= deadline)
          throw new StoreError("writer-busy", "another writer held the record past the busy timeout")
        // Jittered, so waiters that woke together do not keep colliding.
        Bun.sleepSync(1 + Math.random() * 4)
      }
    }
  } finally {
    db.run(`PRAGMA busy_timeout = ${busyTimeoutMs}`)
  }
}

/** Runs `run` again while SQLite reports a lock, until the deadline; then refuses with `writer-busy`. */
function retry<T>(run: () => T, deadline: number): T {
  for (;;) {
    try {
      return run()
    } catch (error) {
      if (!isBusy(error)) throw error
      if (Date.now() >= deadline)
        throw new StoreError("writer-busy", "another process held the record past the busy timeout")
      Bun.sleepSync(1 + Math.random() * 4)
    }
  }
}

/**
 * Adds the `blobs` table to a schema 1 record. Its blobs stay files where they are; nothing is moved. Once upgraded,
 * a build that reads only schema 1 refuses the record instead of reporting its rows as missing files.
 */
function upgrade(db: Database) {
  db.transaction(() => {
    if (Number(meta(db, "schema_version")) !== 1) return
    db.run(BLOBS)
    db.query("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION))
  }).immediate()
}

function isBusy(error: unknown) {
  const code = codeOf(error)
  return code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED")
}

function notARecord(error: unknown, file: string) {
  if (codeOf(error).startsWith("SQLITE_NOTADB")) return new StoreError("store-mismatch", `${file} is not a database`)
  return error
}

function hasMeta(db: Database) {
  return db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get() !== null
}

function assertMatches(db: Database, file: string, algorithm: Canonical.Algorithm | undefined) {
  projectIdOf(db, file)
  assertSchema(db)
  const found = algorithmOf(db)
  // An existing record keeps the algorithm it was created with; asking for another is refused, never converted.
  if (algorithm !== undefined && algorithm !== found)
    throw new StoreError("algorithm-mismatch", `the record hashes with ${found}, not ${algorithm}`)
}

function assertSchema(db: Database) {
  const version = Number(meta(db, "schema_version"))
  if (!READABLE.includes(version))
    throw new StoreError(
      "unsupported-schema",
      `the record has schema ${version}; this build reads ${READABLE.join(" and ")}`,
    )
}
