export * as RelocationRecord from "./record.js"

import { sqliteLayer } from "#sqlite"
import { optional } from "@opencode/schema/schema"
import { Hash } from "@opencode/util/hash"
import { Context, Duration, Effect, Exit, Layer, Option, Schema, Scope } from "effect"
import { SqlClient } from "effect/sql"
import { mkdir, open, readFile, realpath, rename } from "node:fs/promises"
import path from "path"

/**
 * What is known of a data folder's moves. It is kept in the state folder, because the data folder is what moves, in one
 * file for each data path: servers started with another XDG_DATA_HOME can share the state folder.
 */

const Job = Schema.Struct({
  /** Also written into the copy, to tell it from any other folder. */
  id: Schema.String,
  /** The real folder that holds the data. */
  from: Schema.String,
  /** The real folder that will hold it. Equal to `place` when the data goes back to its usual path. */
  to: Schema.String,
  /** Where the link at the usual path led, when there was one. */
  link: optional(Schema.String),
  /** What a crash may have left behind; see move.ts. */
  phase: Schema.Literals(["scheduled", "copying", "switching"]),
  /** How often the move has begun. */
  attempts: Schema.Number,
  /** Why it has not been made yet. */
  reason: optional(Schema.String),
  /** Not to be tried before this time. */
  after: optional(Schema.Number),
})
export interface Job extends Schema.Schema.Type<typeof Job> {}

export const Record = Schema.Struct({
  job: optional(Job),
  /** The last move that was made. Its mark is in the folder that holds the data. */
  now: optional(Schema.Struct({ id: Schema.String, to: Schema.String })),
  /** How the last move went. */
  last: optional(
    Schema.Struct({
      outcome: Schema.Literals(["done", "failed"]),
      to: Schema.String,
      time: Schema.Number,
      reason: optional(Schema.String),
      /** The system's own words, for someone reading this file. Never sent to a client. */
      cause: optional(Schema.String),
    }),
  ),
  old: Schema.Array(Schema.Struct({ path: Schema.String, bytes: Schema.Number })),
})
export interface Record extends Schema.Schema.Type<typeof Record> {}

/** The move stopped for `reason`, in words to show the person. */
export class Stopped extends Schema.TaggedError<Stopped>()("Relocation.Stopped", {
  reason: Schema.String,
  /** Another program uses the folder, so a later try can work. */
  busy: Schema.Boolean,
  cause: optional(Schema.String),
}) {
  override get message() {
    return this.reason
  }
}

export const stopped = (reason: string, cause?: unknown) =>
  new Stopped({ reason, busy: false, ...(cause === undefined ? {} : { cause: String(cause) }) })

const REASONS: Readonly<{ [code: string]: string }> = {
  ENOSPC: "The disk ran out of space.",
  EDQUOT: "The disk ran out of space.",
  EFBIG: "A file is too large for that disk.",
  EACCES: "OpenCode is not allowed to read or write one of the files.",
  EPERM: "OpenCode is not allowed to read or write one of the files.",
  EROFS: "That disk is read-only.",
  EIO: "The disk reported an error.",
  ENAMETOOLONG: "A file name is too long for that disk.",
  EINVAL: "A file name does not work on that disk.",
  ENXIO: "The disk is no longer there.",
}

/** Runs a file operation; a failure says in plain words what went wrong. */
export const io = <A>(run: () => Promise<A>, reason = "A file could not be moved.") =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => stopped(REASONS[codeOf(cause) ?? ""] ?? reason, cause),
  })

export const codeOf = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined

/** Has the disk keep what was written. Some systems cannot do it for a folder, which is no reason to stop. */
export const flush = (target: string) =>
  Effect.promise(async () => {
    const handle = await open(target, "r+").catch(() => open(target, "r").catch(() => undefined))
    if (handle === undefined) return
    await handle.sync().catch(() => undefined)
    await handle.close()
  })

/** The data folder's usual path, with the folders above it resolved but not a link at the path itself. */
export const place = (data: string) =>
  Effect.promise(async () => {
    const parent = path.dirname(path.resolve(data))
    return path.join(await realpath(parent).catch(() => parent), path.basename(data))
  })

export interface Store {
  readonly read: Effect.Effect<Record, Stopped>
  readonly write: (record: Record) => Effect.Effect<void, Stopped>
  /**
   * Holds the lock on this data folder's moves until the scope closes, or gives false when another process holds it.
   * It is an SQLite lock, so the system drops it with a process that dies, however long a check kept it from answering.
   */
  readonly lock: Effect.Effect<boolean, Stopped, Scope.Scope>
}

/** The folder that exists once a move has ever been scheduled. */
export const folder = (state: string) => path.join(state, "relocation")

export const make = (state: string, place: string): Store => {
  const root = folder(state)
  const file = path.join(root, `${Hash.fast(place).slice(0, 16)}.json`)
  const unreadable = "The notes on the last move cannot be read."
  const lock = Effect.gen(function* () {
    yield* io(() => mkdir(root, { recursive: true, mode: 0o700 }))
    // Of its own, so that a try that finds the lock taken leaves nothing open.
    const scope = yield* Scope.make()
    const held = yield* Layer.buildWithScope(
      sqliteLayer({ filename: `${file}.lock`, disableWAL: true, busyTimeout: Duration.zero }),
      scope,
    ).pipe(
      Effect.flatMap((services) => {
        const sql = Context.get(services, SqlClient.SqlClient)
        return Effect.andThen(
          sql.unsafe("BEGIN EXCLUSIVE"),
          Scope.addFinalizer(scope, Effect.ignore(sql.unsafe("ROLLBACK"))),
        )
      }),
      Effect.as(true),
      Effect.catchIf(isLocked, () => Effect.succeed(false)),
      Effect.mapError((cause) => stopped("The move could not be started.", cause)),
      Effect.onError(() => Scope.close(scope, Exit.void)),
    )
    if (!held) yield* Scope.close(scope, Exit.void)
    if (held) yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    return held
  }).pipe(Effect.uninterruptible)
  return {
    lock,
    read: io(
      () =>
        readFile(file, "utf8").catch((cause) => {
          if (codeOf(cause) === "ENOENT") return undefined
          throw cause
        }),
      unreadable,
    ).pipe(
      Effect.flatMap((text) => {
        if (text === undefined) return Effect.succeed<Record>({ old: [] })
        const record = Schema.decodeUnknownOption(Schema.fromJsonString(Record))(text)
        return Option.isSome(record) ? Effect.succeed(record.value) : Effect.fail(stopped(unreadable))
      }),
    ),
    write: Effect.fnUntraced(function* (record: Record) {
      const next = `${file}.${process.pid}.tmp`
      yield* io(async () => {
        await mkdir(root, { recursive: true, mode: 0o700 })
        const handle = await open(next, "w", 0o600)
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`)
        await handle.sync()
        await handle.close()
        await rename(next, file)
      }, "The move could not be written down.")
      yield* flush(root)
    }),
  }
}

/** Whether another connection holds the database. */
export const isLocked = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  typeof error.reason === "object" &&
  error.reason !== null &&
  "_tag" in error.reason &&
  error.reason._tag === "LockTimeoutError"
