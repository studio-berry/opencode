export * as Store from "./store.js"

import type { Database } from "bun:sqlite"
import { Canonical, Fragment, Graph, Ref, ResearchRecord } from "@opencode/research-record"
import fs from "node:fs"
import { Blobs } from "./blobs.js"
import { Bundle } from "./bundle.js"
import { Chain } from "./chain.js"
import { StoreError, messageOf } from "./error.js"
import { Failpoint } from "./failpoint.js"
import { Layout } from "./layout.js"
import { Tables } from "./tables.js"
import { Verify } from "./verify.js"

export interface Head {
  readonly seq: number
  readonly digest: Canonical.Digest
}

/**
 * A commit as the store keeps it. `replayed` says the revisions had already committed together, and nothing was
 * written; `revisions` then lists the request's own, which may be some of that commit's in any order.
 */
export interface Committed extends Head {
  readonly revisions: readonly Ref.Exact[]
  readonly replayed: boolean
}

export interface CommitRequest {
  /**
   * Optional: names the request, such as the tool call that made it. A retry of revisions already committed together
   * returns that commit, with or without a key, whatever their order and even if it sends only some of them. New
   * revisions under a key already used are refused with
   * `idempotency-conflict`, whose detail names the commit the key made: a retry that rebuilt its revisions, with new
   * timestamps say, learns that its call already landed.
   */
  readonly key?: string
  /** Revisions with their ids, written together or not at all. */
  readonly revisions: readonly unknown[]
}

export interface Copy {
  readonly copy: Ref.Exact
  readonly source: Ref.Exact
}

/** What a reader can do. Nothing reads "latest" except `latest`, which names its object and returns an exact revision. */
export interface Reader {
  readonly projectId: string
  /**
   * The record's hash algorithm, fixed when it was created. Revisions written to it are made with
   * `ResearchRecord.create(preimage, store.algorithm)`; `admit` hashes blobs with it.
   */
  readonly algorithm: Canonical.Algorithm
  readonly layout: Layout.Layout
  /** The last commit, or `undefined` for an empty record. */
  head(): Head | undefined
  /**
   * The chain's digest at a commit, or `undefined` past the head; 0 is the genesis. It covers the project and every
   * commit up to there, so one that equals a head pinned outside proves the record still continues it.
   */
  digestAt(seq: number): Canonical.Digest | undefined
  /** Any revision the record holds, old ones included. */
  get(ref: Ref.Exact): ResearchRecord.Revision
  /** The newest revision of an object, or `undefined` when there is none. */
  latest(objectId: string): ResearchRecord.Revision | undefined
  graph(): Graph.Graph
  /** A stored file that some commit references, re-hashed as it is read. */
  readBlob(digest: Canonical.Digest): Uint8Array
  /** The copy objects whose newest revision holds these bytes, with their sources. */
  copiesOf(digest: Canonical.Digest): readonly Copy[]
  verify(): Verify.Verification
  /**
   * Writes the record as plain files that `node verify.mjs` checks without OpenCode, to a new or empty directory or over
   * an earlier export of this record. Any other directory is refused, and left as it was.
   */
  exportTo(directory: string): Bundle.Exported
  close(): void
}

export interface Store extends Reader {
  /** The pids of dead processes whose staged files were swept when the record was opened. */
  readonly swept: readonly number[]
  /**
   * Stores bytes under their digest. Identical bytes are stored once. Bytes of `Blobs.INLINE_MAX_BYTES` or fewer are
   * kept by this handle until one of its commits needs them and writes them into `record.db` in the same transaction;
   * another handle cannot commit them, and bytes no commit needed are gone when the handle closes.
   */
  admit(bytes: Uint8Array): Blobs.Admitted
  commit(request: CommitRequest): Committed
}

export interface Options {
  /**
   * The project id of a record created by this call. An existing record keeps its own (`store.projectId`), whatever
   * this names: OpenCode's id for a project changes when its origin remote does or its folder moves, and the record's
   * refs and chain are hashed with the one it was created under.
   */
  readonly projectId: string
  /**
   * The hash algorithm of a record created by this call; SHA-256 when left out. An existing record keeps its own, and
   * naming another is refused with `algorithm-mismatch`.
   */
  readonly algorithm?: Canonical.Algorithm
  /**
   * The hash algorithm of a record created by this call when `algorithm` names none. Unlike `algorithm`, an existing
   * record of another algorithm is opened as it is, not refused: the choice is made once, inside the transaction that
   * creates the record.
   */
  readonly preferAlgorithm?: Canonical.Algorithm
  /** How long a commit waits for another writer before it is refused with `writer-busy`. */
  readonly busyTimeoutMs?: number
}

const BUSY_TIMEOUT_MS = 2_000
const MAX_KEY_LENGTH = 256

/** Opens the record in `<directory>/.research/` for writing, creating it when it is new. */
export function open(directory: string, options: Options): Store {
  if (!validProjectId(options.projectId))
    throw new StoreError("invalid-argument", "a project id is a non-blank string of at most 256 characters")
  // Checked before anything is written, so a refused open leaves no directory behind.
  for (const named of [options.algorithm, options.preferAlgorithm])
    if (named !== undefined && !Canonical.isAlgorithm(named))
      throw new StoreError("invalid-argument", `a record hashes with ${Canonical.ALGORITHMS.join(" or ")}`)
  const layout = Layout.of(directory)
  fs.mkdirSync(layout.root, { recursive: true })
  const swept = Blobs.sweep(layout)
  const busyTimeoutMs = options.busyTimeoutMs ?? BUSY_TIMEOUT_MS
  const { db, projectId, algorithm } = Tables.openWriter(
    layout.database,
    options.projectId,
    busyTimeoutMs,
    options.algorithm,
    options.preferAlgorithm,
  )
  const opened = read(db, layout, projectId, algorithm)
  // Small blobs admitted and not yet committed, by digest.
  const held = new Map<string, Uint8Array>()
  return {
    ...opened.reader,
    swept,
    admit: (bytes) => {
      opened.assertOpen()
      if (!(bytes instanceof Uint8Array)) throw new StoreError("invalid-argument", "a blob is bytes")
      if (!Blobs.inline(bytes)) return Blobs.admit(layout, bytes, Blobs.defaultOps, algorithm)
      return Blobs.hold(held, Blobs.rows(db), layout, bytes, algorithm)
    },
    commit: (request) => {
      opened.assertOpen()
      return commit(db, layout, opened.cache, held, projectId, algorithm, busyTimeoutMs, request)
    },
  }
}

/** Opens a record for reading only, as `verify` does: no schema is created, nothing is swept, no write lock is taken. */
export function openReadOnly(directory: string, options: { readonly busyTimeoutMs?: number } = {}): Reader {
  const layout = Layout.of(directory)
  const opened = Tables.openReader(layout.database, options.busyTimeoutMs ?? BUSY_TIMEOUT_MS)
  return read(opened.db, layout, opened.projectId, opened.algorithm).reader
}

/** Every revision the record holds, parsed once; another writer's commits are added as they are read. */
interface Cache {
  /** The record's hash algorithm, which every graph of it is made with. */
  readonly algorithm: Canonical.Algorithm
  head: Head | undefined
  graph: Graph.Graph | undefined
}

function read(db: Database, layout: Layout.Layout, projectId: string, algorithm: Canonical.Algorithm) {
  const cache: Cache = { algorithm, head: undefined, graph: undefined }
  let closed = false
  const assertOpen = () => {
    if (closed) throw new StoreError("store-closed", "the record is closed")
  }
  const current = () => {
    assertOpen()
    return db.transaction(() => refresh(db, projectId, cache).graph).deferred()
  }
  const reader: Reader = {
    projectId,
    algorithm,
    layout,
    head: () => {
      assertOpen()
      return headOf(db)
    },
    digestAt: (seq) => {
      assertOpen()
      if (seq === 0) return Chain.genesis(projectId, algorithm)
      return db.query<{ digest: Canonical.Digest }, [number]>("SELECT digest FROM commits WHERE seq = ?").get(seq)
        ?.digest
    },
    get: (ref) => {
      assertOpen()
      const exact = Ref.parse(ref, projectId)
      const row = db
        .query<
          { json: string; object_id: string },
          [string]
        >("SELECT json, object_id FROM revisions WHERE revision_id = ?")
        .get(exact.revisionId)
      if (row === null || row.object_id !== exact.objectId)
        throw new StoreError("unknown-revision", `${Ref.key(exact)} is not in the record`)
      return stored(row.json)
    },
    latest: (objectId) => {
      assertOpen()
      const row = db
        .query<{ json: string }, [string]>("SELECT json FROM revisions WHERE object_id = ? ORDER BY seq DESC LIMIT 1")
        .get(objectId)
      return row === null ? undefined : stored(row.json)
    },
    graph: () => current(),
    readBlob: (digest) => {
      assertOpen()
      if (!Canonical.isDigest(digest)) throw new StoreError("invalid-argument", "a blob is read by its digest")
      if (db.query("SELECT 1 FROM blob_refs WHERE digest = ? LIMIT 1").get(digest) === null)
        throw new StoreError("blob-unreferenced", `no commit references the blob ${digest}`)
      return Blobs.read(Blobs.rows(db), layout, digest)
    },
    copiesOf: (digest) => {
      const graph = current()
      return graph
        .heads(graph.lastSeq)
        .flatMap((entry) =>
          entry.revision.kind === "copy" && entry.revision.body.blob === digest
            ? [{ copy: ResearchRecord.refOf(entry.revision), source: entry.revision.body.source }]
            : [],
        )
    },
    verify: () => {
      assertOpen()
      return db.transaction(() => Verify.run(db, layout, projectId, algorithm)).deferred()
    },
    exportTo: (directory) => {
      assertOpen()
      return db.transaction(() => Bundle.write(db, layout, projectId, algorithm, directory)).deferred()
    },
    close: () => {
      if (closed) return
      closed = true
      db.close()
    },
  }
  return { reader, cache, assertOpen }
}

function commit(
  db: Database,
  layout: Layout.Layout,
  cache: Cache,
  held: Map<string, Uint8Array>,
  projectId: string,
  algorithm: Canonical.Algorithm,
  busyTimeoutMs: number,
  request: CommitRequest,
): Committed {
  const key = parseKey(request.key)
  if (!Array.isArray(request.revisions) || request.revisions.length === 0)
    throw new StoreError("invalid-argument", "a commit writes at least one revision")
  const revisions = request.revisions.map((input) => {
    const revision = ResearchRecord.parse(input)
    Ref.parse(ResearchRecord.refOf(revision), projectId)
    // `parse` already refused a revision whose digests name two algorithms; this one must name the record's.
    if (Canonical.algorithmOf(revision.revisionId) !== algorithm)
      throw new StoreError(
        "algorithm-mismatch",
        `the record hashes with ${algorithm}; revision ${revision.revisionId} was made with another algorithm`,
      )
    return revision
  })
  const refs = revisions.map(ResearchRecord.refOf)
  const ids = revisions.map((revision) => revision.revisionId)
  const digestOfRequest = Chain.request(ids, algorithm)
  const required = [...new Set(revisions.flatMap(ResearchRecord.blobs))].toSorted() as Canonical.Digest[]
  // Hashing happens before the write lock, so a large file never holds it. Nothing deletes blobs, so inside the
  // lock it is enough that each is still there. A quoted text is read once, and that read is its check. Bytes this
  // handle holds were hashed when they were admitted.
  const quoted = new Set(
    revisions.flatMap((revision) => (revision.kind === "fragment" ? [revision.body.representationDigest] : [])),
  )
  const blobRows = Blobs.rows(db)
  const texts = new Map<string, Uint8Array>(
    required
      .filter((digest) => quoted.has(digest))
      .map((digest) => [digest, held.get(digest) ?? Blobs.read(blobRows, layout, digest)] as const),
  )
  const sizes = new Map<string, number>(
    required
      .filter((digest) => !quoted.has(digest))
      .map((digest) => {
        const bytes = held.get(digest)
        if (bytes !== undefined) return [digest, bytes.length] as const
        const found = Blobs.measureStored(blobRows, layout, digest)
        if (found.check === "missing") throw new StoreError("blob-missing", `the blob ${digest} has not been admitted`)
        if (found.check === "corrupt")
          throw new StoreError("blob-corrupt", `the blob ${digest} does not match its digest`)
        return [digest, found.size] as const
      }),
  )
  // A copy states its file's size, and verify would fail forever on one that is wrong.
  revisions.forEach((revision) => {
    if (revision.kind !== "copy") return
    const size = sizes.get(revision.body.blob) ?? texts.get(revision.body.blob)?.length
    if (size !== revision.body.size)
      throw new StoreError("size-mismatch", `the copy says ${revision.body.size} bytes; its blob has ${size}`)
  })
  // A quote one byte off its stored text never enters the record. The graph checks, under the lock, that the digest
  // quoted against is the representation's.
  revisions.forEach((revision) => {
    if (revision.kind !== "fragment") return
    const digest = revision.body.representationDigest
    const bytes = texts.get(digest)
    if (bytes === undefined) return
    Fragment.verify({ representationDigest: digest as Canonical.Digest, selector: revision.body.selector, bytes })
  })
  const rows = revisions.map((revision) => Canonical.json(revision))
  const listed = Canonical.json(ids)
  catchUp(db, projectId, cache)

  const outcome = Tables.immediate(db, busyTimeoutMs, (): { committed: Committed; graph?: Graph.Graph } => {
    const replay = replayOf(db, key, ids, refs)
    if (replay !== undefined) return { committed: replay }
    const current = refresh(db, projectId, cache)
    const head = current.head
    const seq = (head?.seq ?? 0) + 1
    // Held bytes are written here, in the commit's own transaction, so a refused or rolled-back commit leaves no
    // row. Another writer may have committed the same bytes meanwhile, and its row is kept.
    const insertBlob = db.query("INSERT INTO blobs(digest, bytes) VALUES (?, ?) ON CONFLICT(digest) DO NOTHING")
    const hasRow = db.query<{ found: number }, [string]>("SELECT 1 AS found FROM blobs WHERE digest = ?")
    required.forEach((digest) => {
      const bytes = held.get(digest)
      if (bytes !== undefined) return void insertBlob.run(digest, bytes)
      if (hasRow.get(digest) === null && !fs.existsSync(Layout.blobPath(layout, digest)))
        throw new StoreError("blob-missing", `the blob ${digest} disappeared before the commit`)
    })
    const added = revisions.map((revision) => ({ seq, revision }))
    const next = Graph.extend(current.graph, added)
    const insertRevision = db.query(
      "INSERT INTO revisions(revision_id, seq, object_id, kind, json) VALUES (?, ?, ?, ?, ?)",
    )
    revisions.forEach((revision, index) =>
      insertRevision.run(revision.revisionId, seq, revision.objectId, revision.kind, rows[index]),
    )
    const insertRef = db.query("INSERT INTO blob_refs(digest, seq) VALUES (?, ?)")
    required.forEach((digest) => insertRef.run(digest, seq))
    const prev = head?.digest ?? Chain.genesis(projectId, algorithm)
    const digest = Chain.digest({ seq, prev, key, request: digestOfRequest }, algorithm)
    db.query("INSERT INTO commits(seq, prev, digest, key, request, revisions) VALUES (?, ?, ?, ?, ?, ?)").run(
      seq,
      prev,
      digest,
      key,
      digestOfRequest,
      listed,
    )
    Failpoint.hit("beforeDbCommit")
    return { committed: { seq, digest, revisions: refs, replayed: false }, graph: next }
  })
  Failpoint.hit("afterDbCommit")
  // The bytes are stored now, by this commit or by the earlier one a replay found. A refusal keeps them for a retry.
  required.forEach((digest) => held.delete(digest))
  // The cache moves only once the commit is durable.
  if (outcome.graph !== undefined) {
    cache.head = { seq: outcome.committed.seq, digest: outcome.committed.digest }
    cache.graph = outcome.graph
  }
  return outcome.committed
}

/**
 * The earlier commit that holds all of these revisions, if there is one: identical revisions can never legitimately
 * commit twice, so a retry finds its commit by the revisions themselves, whatever key it carries, in whatever order
 * and however many of them it resends. Revisions spread over several commits, or only partly committed, are not a
 * retry, and the contract refuses them. New revisions under a used key are refused.
 */
function replayOf(db: Database, key: string | null, ids: readonly string[], refs: readonly Ref.Exact[]) {
  const seqOf = db.query<{ seq: number }, [string]>("SELECT seq FROM revisions WHERE revision_id = ?")
  const seqs = new Set(ids.map((id) => seqOf.get(id)?.seq))
  const seq = seqs.size === 1 ? [...seqs][0] : undefined
  const found =
    seq === undefined ? null : db.query<Tables.CommitRow, [number]>("SELECT * FROM commits WHERE seq = ?").get(seq)
  if (found !== null)
    return { seq: found.seq, digest: found.digest as Canonical.Digest, revisions: refs, replayed: true }
  const byKey =
    key === null ? null : db.query<Tables.CommitRow, [string]>("SELECT * FROM commits WHERE key = ?").get(key)
  if (byKey !== null)
    throw new StoreError("idempotency-conflict", `the key ${key} already committed other revisions`, {
      seq: byKey.seq,
    })
  return undefined
}

/**
 * Reads other writers' commits before the write lock is taken, so a commit reads under the lock only the commits that
 * land meanwhile. It is only a head start: the commit decides under the lock, where a replay is still answered first
 * and a damaged record still refuses the commit, so a failure here is left for that second read to meet.
 */
function catchUp(db: Database, projectId: string, cache: Cache) {
  try {
    db.transaction(() => refresh(db, projectId, cache)).deferred()
  } catch {}
}

/**
 * Brings the parsed revisions up to the stored head. A cache whose head is still in the chain reads only the commits
 * after it and checks just their revisions; any other cache is reloaded and checked whole.
 */
function refresh(db: Database, projectId: string, cache: Cache): { graph: Graph.Graph; head: Head | undefined } {
  const head = headOf(db)
  if (cache.graph !== undefined && cache.head?.seq === head?.seq && cache.head?.digest === head?.digest)
    return { graph: cache.graph, head }
  const since = cache.graph === undefined ? undefined : committedSince(db, cache.head, head)
  const entries =
    since ??
    db
      .query<{ seq: number; json: string }, []>("SELECT seq, json FROM revisions ORDER BY seq, rowid")
      .all()
      .map((row) => ({ seq: row.seq, revision: stored(row.json) }))
  const graph = (() => {
    try {
      return cache.graph !== undefined && since !== undefined
        ? Graph.extend(cache.graph, since)
        : Graph.make(projectId, entries, cache.algorithm)
    } catch (error) {
      throw new StoreError("store-corrupt", `the stored revisions break the contract; run verify: ${messageOf(error)}`)
    }
  })()
  cache.head = head
  cache.graph = graph
  return { graph, head }
}

/**
 * The revisions of the commits after `cached`, in the order a full read returns them: by commit, then as the commit
 * listed them, which is the order it wrote them in. `undefined` when they cannot be read that way: the cached head is
 * no longer in the chain (the record was replaced or cut back), or a commit's list does not match its revisions.
 */
function committedSince(db: Database, cached: Head | undefined, head: Head | undefined) {
  const after = cached?.seq ?? 0
  if (head === undefined || head.seq < after) return undefined
  if (
    cached !== undefined &&
    db.query<{ digest: string }, [number]>("SELECT digest FROM commits WHERE seq = ?").get(cached.seq)?.digest !==
      cached.digest
  )
    return undefined
  const rows = db
    .query<{ seq: number; stored: number | null; json: string | null }, [number]>(
      `SELECT c.seq AS seq, r.seq AS stored, r.json AS json
       FROM commits c
       JOIN json_each(CASE WHEN json_valid(c.revisions) THEN c.revisions ELSE '[]' END) j
       LEFT JOIN revisions r ON r.revision_id = j.value
       WHERE c.seq > ?
       ORDER BY c.seq, j.key`,
    )
    .all(after)
  if (new Set(rows.map((row) => row.seq)).size !== head.seq - after) return undefined
  if (rows.some((row) => row.stored !== row.seq)) return undefined
  return rows.map((row) => ({ seq: row.seq, revision: stored(row.json!) }))
}

/** A stored revision. One that no longer parses is damage to the record, never the caller's fault. */
function stored(json: string) {
  try {
    return ResearchRecord.parse(JSON.parse(json))
  } catch (error) {
    throw new StoreError("store-corrupt", `a stored revision does not parse; run verify: ${messageOf(error)}`)
  }
}

function headOf(db: Database): Head | undefined {
  const row = db
    .query<{ seq: number; digest: string }, []>("SELECT seq, digest FROM commits ORDER BY seq DESC LIMIT 1")
    .get()
  return row === null ? undefined : { seq: row.seq, digest: row.digest as Canonical.Digest }
}

function parseKey(key: unknown) {
  if (key === undefined) return null
  if (typeof key !== "string" || key.trim() === "" || key.length > MAX_KEY_LENGTH || !key.isWellFormed())
    throw new StoreError("invalid-argument", `a key is a non-blank string of at most ${MAX_KEY_LENGTH} characters`)
  return key
}

function validProjectId(projectId: unknown) {
  try {
    Ref.parse({ projectId, objectId: "project", revisionId: "project" })
    return true
  } catch {
    return false
  }
}
