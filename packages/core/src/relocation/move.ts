export * as RelocationMove from "./move.js"

import { Effect, Schedule } from "effect"
import { mkdir, readlink, realpath, rename, rmdir, stat, symlink, unlink } from "node:fs/promises"
import path from "path"
import { RelocationFiles } from "./files.js"
import { RelocationRecord } from "./record.js"
import { RelocationTarget } from "./target.js"

/**
 * Moves the data folder while nothing uses it: at the start of a server, before it opens the folder.
 *
 * Names: `place` is the usual path, `from` the real folder that holds the data (the same path, until a first move), `to`
 * the real folder that will. The steps, with what the record on disk says while they run:
 *
 *   copying    1. make `<to>.partial`, marked with the move's id, and copy `from` into it
 *              2. compare the two, check the databases, have the disk keep them
 *   switching  3. rename `<to>.partial` to `to` (not when `to` is `place`, where a link still is)
 *              4. rename `from` to `<from>.old-<id>`, the kept backup
 *              5. see that nobody opened or changed it meanwhile
 *              6. put a link to `to` at `place` (or, when `to` is `place`, take the link away and rename the copy there)
 *              7. read the data through `place`
 *   done       the record names the backup, and the next server start opens the folder
 *
 * A process can die between any two of them. The next start finds the record and goes by what is on the disk:
 *
 *   copying    `from` was only read. Delete `<to>.partial` if it has this move's mark, and begin again.
 *   switching  `place` leads to a folder with this move's mark and the backup exists: steps 3 to 6 were made and the copy
 *              was checked before them. Do step 7 and finish, or try again at the next start if that fails.
 *              Otherwise undo: put what another program made at `place` aside, rename the backup to `from` if it is
 *              there, put back the link that was at `place`, delete the copy if it has this move's mark; begin again.
 *
 * Undoing takes the same steps after a failure as after a crash, and dying in the middle of it leaves a state that it can
 * finish. After three deaths the move is given up. No step deletes anything without this move's mark, and the server
 * does not start when neither `from` nor its backup can be put at `place`: it would begin with empty data.
 */

const ATTEMPTS = 3
/** After a try that found the folder in use, the server that made it is about to open the folder. */
const PAUSE = 30_000
const BUSY = "Another program is using the data folder. Close it, then restart OpenCode."

export type Step =
  | "copying"
  | "marked"
  | "copied"
  | "switching"
  | "placed"
  | "set-aside"
  | "unlinked"
  | "linked"
  | "undone-source"
  | "undone-link"
  | "finished"

export interface Options {
  /** The data folder's usual path. */
  readonly data: string
  readonly state: string
  /** Tells tests how far the move is. */
  readonly step?: (step: Step) => void
}

/**
 * Makes the scheduled move, or finishes one that was cut short. Fails only when the data folder cannot be used, with a
 * reason to show the person; a move that fails is written down and leaves everything where it was.
 */
export const atStart = Effect.fn("RelocationMove.atStart")(function* (options: Options) {
  const place = yield* RelocationRecord.place(options.data)
  const store = RelocationRecord.make(options.state, place)
  const pending = yield* store.read.pipe(
    Effect.map((record) => record.job !== undefined),
    // Damaged notes must not keep the server from data that is in its place.
    Effect.catch((error) =>
      Effect.promise(() => stat(place).catch(() => undefined)).pipe(
        Effect.flatMap((info) => (info === undefined ? Effect.fail(error) : Effect.succeed(false))),
      ),
    ),
  )
  if (pending)
    yield* Effect.scoped(
      Effect.gen(function* () {
        // Another server that starts now waits for the move, however long it takes.
        yield* store.lock.pipe(Effect.repeat({ until: (held) => held, schedule: Schedule.spaced("200 millis") }))
        yield* run({ place, store, step: options.step ?? (() => undefined) })
      }),
    ).pipe(
      // Not being able to write the outcome down is no reason to keep the server from data that is in its place.
      Effect.catch((error) =>
        Effect.gen(function* () {
          const job = yield* store.read.pipe(
            Effect.map((record) => record.job),
            Effect.orElseSucceed(() => undefined),
          )
          if (job !== undefined && (yield* leadsTo(place, job.from))) return
          if (job !== undefined && (yield* RelocationFiles.isMarked(place, job.id))) return
          return yield* error
        }),
      ),
    )
  // Making the folder anew here would start a second, empty set of chats.
  const link = yield* Effect.promise(() => readlink(place).catch(() => undefined))
  if (link !== undefined && (yield* Effect.promise(() => stat(place).catch(() => undefined))) === undefined)
    return yield* RelocationRecord.stopped(
      `OpenCode keeps its data in ${link}, which cannot be found. Connect that disk, then start OpenCode again.`,
    )
})

interface Context {
  readonly place: string
  readonly store: RelocationRecord.Store
  readonly step: (step: Step) => void
}

const paths = (job: RelocationRecord.Job) => ({
  partial: `${job.to}.partial`,
  backup: `${job.from}.old-${job.id}`,
})

const run = Effect.fn("RelocationMove.run")(function* (
  context: Context,
): Effect.fn.Return<void, RelocationRecord.Stopped> {
  // Read again: a server that held the lock may have made the move.
  const record = yield* context.store.read
  const job = record.job
  if (job === undefined) return
  // Never undone from here: a server may have used the copy since, when it could not write down that it is in place.
  if (job.phase === "switching" && (yield* isSwitched(context, job))) return yield* finish(context, record, job)
  if (job.phase !== "scheduled") {
    yield* undo(context, job)
    if (job.attempts >= ATTEMPTS)
      return yield* fail(
        context,
        record,
        job,
        RelocationRecord.stopped("The move was interrupted several times. Your data is where it was."),
      )
    yield* context.store.write({ ...record, job: { ...job, phase: "scheduled" } })
    return yield* run(context)
  }
  if (job.after !== undefined && job.after > Date.now()) return

  yield* attempt(context, record, job).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const now = (yield* context.store.read).job ?? job
        if (now.phase !== "scheduled") yield* undo(context, now)
        if (!error.busy || now.attempts >= ATTEMPTS) return yield* fail(context, record, job, error)
        yield* context.store.write({
          ...record,
          job: { ...job, attempts: now.attempts, reason: error.reason, after: Date.now() + PAUSE },
        })
      }),
    ),
  )
})

const attempt = Effect.fn("RelocationMove.attempt")(function* (
  context: Context,
  record: RelocationRecord.Record,
  job: RelocationRecord.Job,
) {
  const { partial, backup } = paths(job)
  const home = job.to === context.place
  const real = yield* RelocationRecord.io(() => realpath(context.place), "The data folder cannot be found.")
  if (real !== job.from) return yield* RelocationRecord.stopped("The data folder is no longer where it was.")
  // A server that is stopping may need a moment to let go.
  yield* idle(job.from).pipe(
    Effect.retry({ times: 10, while: (error) => error.busy, schedule: Schedule.spaced("300 millis") }),
  )
  const listing = yield* RelocationFiles.list(job.from)
  const free = yield* RelocationTarget.freeAt(job.to)
  if (free !== undefined && free < RelocationTarget.needs(RelocationFiles.size(listing)))
    return yield* RelocationRecord.stopped("There is not enough free space.")

  yield* context.store.write({ ...record, job: { ...job, phase: "copying", attempts: job.attempts + 1 } })
  context.step("copying")
  yield* RelocationRecord.io(
    () => mkdir(path.dirname(job.to), { recursive: true }),
    "The new folder could not be made.",
  )
  if ((yield* RelocationFiles.exists(partial)) !== undefined)
    return yield* RelocationRecord.stopped(`There is already something at ${partial}.`)
  yield* RelocationFiles.mark(partial, job.id)
  context.step("marked")
  yield* RelocationFiles.copy({ from: job.from, copy: partial, to: job.to, listing })
  const databases = yield* RelocationFiles.databases(job.from, [...listing.keys()])
  yield* Effect.forEach(databases, (name) => RelocationFiles.check(path.join(partial, name)), { discard: true })
  yield* Effect.forEach(
    databases.filter((name) => !name.includes(path.sep)),
    (name) =>
      RelocationFiles.readdress({ copy: partial, database: name, from: job.from, to: job.to }).pipe(
        Effect.ignore,
        Effect.andThen(RelocationFiles.check(path.join(partial, name))),
      ),
    { discard: true },
  )
  yield* RelocationFiles.settle(partial, listing)
  context.step("copied")

  const switching = { ...job, phase: "switching" as const, attempts: job.attempts + 1 }
  yield* context.store.write({ ...record, job: switching })
  context.step("switching")
  if (!home) {
    // Only an empty folder goes: rmdir refuses any other, and then so does the rename.
    yield* Effect.promise(() => rmdir(job.to).catch(() => undefined))
    if ((yield* RelocationFiles.exists(job.to)) !== undefined)
      return yield* RelocationRecord.stopped("The new folder is no longer empty.")
    yield* move(partial, job.to)
    context.step("placed")
  }
  yield* move(job.from, backup)
  context.step("set-aside")
  yield* idle(backup)
  if (!RelocationFiles.unchanged(listing, yield* RelocationFiles.list(backup)))
    return yield* RelocationRecord.stopped("The data changed during the move. Close other programs that use OpenCode.")
  if (home) {
    if (yield* isLink(context.place)) yield* RelocationRecord.io(() => unlink(context.place))
    context.step("unlinked")
    yield* clear(context.place, job.id)
    yield* move(partial, job.to)
  }
  if (!home) yield* link(context.place, job.to, job.id)
  yield* RelocationRecord.flush(path.dirname(context.place))
  yield* RelocationRecord.flush(path.dirname(job.to))
  context.step("linked")
  yield* finish(context, record, switching)
})

/** Fails as busy while a program or a database connection uses the folder. */
const idle = Effect.fn("RelocationMove.idle")(function* (root: string) {
  const users = yield* RelocationFiles.users(root)
  if (users.length > 0)
    return yield* new RelocationRecord.Stopped({
      reason: `${users.slice(0, 3).join(", ")} is using the data folder. Close it, then restart OpenCode.`,
      busy: true,
    })
  const names = yield* RelocationFiles.databases(root)
  const free = yield* Effect.forEach(names, (name) => RelocationFiles.isFree(path.join(root, name)))
  if (free.includes(false)) return yield* new RelocationRecord.Stopped({ reason: BUSY, busy: true })
})

/** Whether the usual path leads to this move's copy and the original is set aside. */
const isSwitched = Effect.fnUntraced(function* (context: Context, job: RelocationRecord.Job) {
  if ((yield* RelocationFiles.exists(paths(job).backup)) === undefined) return false
  return yield* RelocationFiles.isMarked(context.place, job.id)
})

/** Reads the data through the usual path, as every program will, then writes the move down as made. */
const finish = Effect.fn("RelocationMove.finish")(function* (
  context: Context,
  record: RelocationRecord.Record,
  job: RelocationRecord.Job,
) {
  const { backup } = paths(job)
  const real = yield* RelocationRecord.io(() => realpath(context.place), "The link to the new folder does not work.")
  if (real !== job.to || !(yield* RelocationFiles.isMarked(context.place, job.id)))
    return yield* RelocationRecord.stopped("The link to the new folder does not work.")
  const names = yield* RelocationFiles.databases(context.place)
  yield* Effect.forEach(names, (name) => RelocationFiles.isFree(path.join(context.place, name)), { discard: true })
  const old = { path: backup, bytes: RelocationFiles.size(yield* RelocationFiles.list(backup)) }
  yield* context.store.write({
    now: { id: job.id, to: job.to },
    last: { outcome: "done", to: job.to, time: Date.now() },
    old: [old, ...record.old.filter((item) => item.path !== backup)],
  })
  context.step("finished")
  const worktrees = yield* Effect.forEach(names, (name) =>
    RelocationFiles.worktrees(path.join(context.place, name), job.to),
  )
  yield* RelocationFiles.repairWorktrees([...new Set(worktrees.flat())])
})

const fail = (
  context: Context,
  record: RelocationRecord.Record,
  job: RelocationRecord.Job,
  error: RelocationRecord.Stopped,
) =>
  context.store.write({
    ...(record.now === undefined ? {} : { now: record.now }),
    last: {
      outcome: "failed",
      to: job.to,
      time: Date.now(),
      reason: error.reason,
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    },
    old: record.old,
  })

/** Puts the original back at the usual path, from any state a move can leave. */
const undo = Effect.fn("RelocationMove.undo")(function* (context: Context, job: RelocationRecord.Job) {
  const { partial, backup } = paths(job)
  const home = job.to === context.place
  if (job.phase === "switching") {
    // The copy at the usual path goes back to being a copy, so that the original can have the path.
    if (home && !(yield* isLink(context.place)) && (yield* RelocationFiles.isMarked(context.place, job.id)))
      yield* move(context.place, partial)
    if ((yield* RelocationFiles.exists(backup)) !== undefined) {
      if (job.from === context.place) yield* clear(context.place, job.id)
      yield* move(backup, job.from)
      context.step("undone-source")
    }
    if (job.link !== undefined && !(yield* leadsTo(context.place, job.from)))
      yield* link(context.place, job.link, job.id)
    context.step("undone-link")
  }
  if (!(yield* leadsTo(context.place, job.from)))
    return yield* RelocationRecord.stopped(
      `OpenCode's data could not be put back in ${context.place}. It is in ${job.from} or ${backup}.`,
    )
  yield* RelocationRecord.flush(path.dirname(context.place))
  // What is left of the copy only takes up space, so a failure to delete it stops nothing.
  yield* Effect.ignore(RelocationFiles.removeCopy(partial, job.id))
  if (!home && job.phase === "switching" && (yield* RelocationFiles.isMarked(job.to, job.id)))
    yield* Effect.ignore(RelocationFiles.remove(job.to))
})

const isLink = (target: string) =>
  RelocationFiles.exists(target).pipe(Effect.map((info) => info?.isSymbolicLink() === true))

const leadsTo = (place: string, folder: string) =>
  Effect.promise(() =>
    realpath(place).then(
      (real) => real === folder,
      () => false,
    ),
  )

/**
 * Makes `target` free. Between two steps another program can find the usual path empty and make a folder there, for its
 * log. That folder is put beside it; a link is taken away.
 */
const clear = Effect.fnUntraced(function* (target: string, id: string) {
  const info = yield* RelocationFiles.exists(target)
  if (info === undefined) return
  if (info.isSymbolicLink()) return yield* RelocationRecord.io(() => unlink(target))
  yield* move(target, `${target}.stray-${id}-${Date.now().toString(36)}`)
})

const link = Effect.fnUntraced(function* (place: string, to: string, id: string) {
  yield* clear(place, id).pipe(
    Effect.andThen(
      // A junction needs no rights on Windows. Elsewhere this is a plain link.
      RelocationRecord.io(() => symlink(to, place, "junction"), "The link to the new folder could not be made."),
    ),
    Effect.retry({ times: 3, schedule: Schedule.spaced("50 millis") }),
  )
})

/** Renames a folder. Windows refuses while anything in it is open, and a virus scanner opens new files for a moment. */
const move = (from: string, to: string) =>
  RelocationRecord.io(() => rename(from, to), `${from} could not be renamed. Close other programs that use it.`).pipe(
    Effect.retry({ times: process.platform === "win32" ? 25 : 2, schedule: Schedule.spaced("200 millis") }),
  )
