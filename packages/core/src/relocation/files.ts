export * as RelocationFiles from "./files.js"

import { sqliteLayer } from "#sqlite"
import { FSUtil } from "@opencode/util/fs-util"
import { Hash } from "@opencode/util/hash"
import { Duration, Effect } from "effect"
import { SqlClient } from "effect/sql"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises"
import path from "path"
import { pipeline } from "node:stream/promises"
import { codeOf, flush, io, isLocked, stopped } from "./record.js"

/** The file work of a move: listing, copying and comparing folders, and telling whether something uses one. */

/** Names the move that made a folder. It tells the copy from any folder that came to be at the same path. */
export const MARKER = ".opencode-moved"

export type Entry =
  | { readonly type: "file"; readonly size: number; readonly mode: number; readonly time: number }
  | { readonly type: "folder"; readonly mode: number; readonly time: number }
  | { readonly type: "link"; readonly to: string }
/** What a folder holds, by path relative to it, folders before their contents. */
export type Listing = ReadonlyMap<string, Entry>

const WIDTH = 32
/** Every program appends to the logs, also ones that use nothing else here, so they may change during a move. */
const LOGS = "log"
const isLog = (name: string) => name === LOGS || name.startsWith(`${LOGS}${path.sep}`)
const isDatabase = (name: string) => /\.(db|sqlite3?)$/i.test(name)
/** Chats, credentials and settings are compared by content, the rest by size. */
const isPrecious = (name: string) =>
  !isLog(name) && (!name.includes(path.sep) || /\.(db|sqlite3?|json)(-wal|-shm)?$/i.test(name))

const inBatches = async <A>(items: readonly A[], run: (item: A) => Promise<unknown>) => {
  const queue = items.values()
  const failures: unknown[] = []
  // Every worker is done before this fails, so nothing still writes to a folder that is then cleaned up.
  await Promise.all(
    Array.from({ length: WIDTH }, async () => {
      for (const item of queue) {
        if (failures.length > 0) return
        await run(item).catch((cause) => failures.push(cause))
      }
    }),
  )
  if (failures.length > 0) throw failures[0]
}

const rethrow = (cause: unknown): never => {
  throw cause
}
/** For a file that went between being listed and being looked at, as they do in a folder in use. */
const unlessGone =
  <A>(value: A) =>
  (cause: unknown) =>
    codeOf(cause) === "ENOENT" ? value : rethrow(cause)

/** Lists a folder. Sockets, pipes and devices are left out: they mean nothing once their program is gone. */
export const list = (root: string) =>
  io(async (): Promise<Listing> => {
    const found = new Map<string, Entry>()
    const queue = [""]
    // Index order: folders found on the way join the end.
    for (const folder of queue) {
      const names = (await readdir(path.join(root, folder)).catch(folder === "" ? rethrow : unlessGone([]))).filter(
        (name) => folder !== "" || name !== MARKER,
      )
      const entries = new Map<string, Entry>()
      await inBatches(names, async (name) => {
        const relative = path.join(folder, name)
        const info = await lstat(path.join(root, relative)).catch(unlessGone(undefined))
        if (info === undefined) return
        if (info.isSymbolicLink())
          entries.set(relative, { type: "link", to: await readlink(path.join(root, relative)) })
        if (info.isDirectory()) entries.set(relative, { type: "folder", mode: info.mode & 0o7777, time: info.mtimeMs })
        if (info.isFile())
          entries.set(relative, { type: "file", size: info.size, mode: info.mode & 0o7777, time: info.mtimeMs })
      })
      const sorted = [...entries].toSorted(([left], [right]) => (left < right ? -1 : 1))
      sorted.forEach(([relative, entry]) => found.set(relative, entry))
      queue.push(...sorted.filter(([, entry]) => entry.type === "folder").map(([relative]) => relative))
    }
    return found
  }, "The data folder could not be read.")

const files = (listing: Listing) =>
  [...listing].flatMap(([name, entry]) => (entry.type === "file" ? [{ name, ...entry }] : []))
export const size = (listing: Listing) => files(listing).reduce((sum, file) => sum + file.size, 0)
export const count = (listing: Listing) => files(listing).length

/** True when two names in a folder differ only by letter case. */
export const collides = (listing: Listing) =>
  new Set([...listing.keys()].map((name) => name.normalize("NFC").toLowerCase())).size < listing.size

/** Whether nothing but the logs changed between two listings of one folder. */
export const unchanged = (before: Listing, after: Listing) =>
  [...new Set([...before.keys(), ...after.keys()])].every((name) => {
    if (isLog(name)) return true
    const left = before.get(name)
    const right = after.get(name)
    if (left === undefined || right === undefined || left.type !== right.type) return false
    if (left.type === "link") return right.type === "link" && left.to === right.to
    return left.type === "folder" || (right.type === "file" && left.size === right.size && left.time === right.time)
  })

const digest = async (file: string) => {
  const hash = createHash("sha256")
  await pipeline(createReadStream(file), hash)
  return hash.digest("hex")
}

/** Where a link inside the folder leads once the folder is at `to`, when its text only holds where it is now. */
const relink = (from: string, to: string, name: string, text: string) => {
  if (path.isAbsolute(text)) return FSUtil.contains(from, text) ? path.join(to, path.relative(from, text)) : text
  const target = path.resolve(from, path.dirname(name), text)
  return FSUtil.contains(from, target) ? text : target
}

/**
 * Copies `listing` of `from` into the empty folder `copy`, which will be renamed to `to`, and compares the two.
 * `from` is only read. It must not be in use: the listing is what the copy is held to.
 */
export const copy = Effect.fn("RelocationFiles.copy")(function* (input: {
  readonly from: string
  readonly copy: string
  readonly to: string
  readonly listing: Listing
}) {
  const incomplete = (name: string) => stopped(`The copy of ${name} is not the same as the original.`)
  const entries = [...input.listing]
  const folders = entries.flatMap(([name, entry]) => (entry.type === "folder" ? [{ name, ...entry }] : []))
  yield* io(async () => {
    // Open to the owner while it fills; the real modes come last, as a read-only folder takes no files.
    for (const folder of folders) await mkdir(path.join(input.copy, folder.name), { mode: 0o700 })
    for (const [name, entry] of entries) {
      if (entry.type !== "link") continue
      const real = await stat(path.join(input.from, name)).catch(() => undefined)
      await symlink(
        relink(input.from, input.to, name, entry.to),
        path.join(input.copy, name),
        real?.isDirectory() ? "junction" : "file",
      )
    }
  })
  const all = files(input.listing)
  const changed = new Set<string>()
  yield* io(() =>
    inBatches(all, async (file) => {
      const source = path.join(input.from, file.name)
      const target = path.join(input.copy, file.name)
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
      if (isPrecious(file.name) && (await digest(source)) !== (await digest(target))) changed.add(file.name)
      await utimes(target, new Date(file.time), new Date(file.time))
      await chmod(target, file.mode)
    }),
  )
  const different = [...changed][0]
  if (different !== undefined) return yield* incomplete(different)
  yield* io(async () => {
    for (const folder of folders.toReversed()) {
      await utimes(path.join(input.copy, folder.name), new Date(folder.time), new Date(folder.time))
      await chmod(path.join(input.copy, folder.name), folder.mode)
    }
    await chmod(input.copy, (await stat(input.from)).mode & 0o7777)
  })

  const copied = yield* list(input.copy)
  if (copied.size !== input.listing.size)
    return yield* stopped(`The copy has ${copied.size} items and the original has ${input.listing.size}.`)
  const wrong = entries.find(([name, entry]) => {
    const other = copied.get(name)
    if (other === undefined || other.type !== entry.type) return true
    if (entry.type === "folder") return false
    // A log can grow while it is copied.
    if (entry.type === "file") return other.type === "file" && other.size !== entry.size && !isLog(name)
    return (
      other.type === "link" && path.normalize(other.to) !== path.normalize(relink(input.from, input.to, name, entry.to))
    )
  })
  if (wrong !== undefined) return yield* incomplete(wrong[0])
})

/** Has the disk keep the copy's chats and credentials. The original stays until the person deletes it. */
export const settle = (root: string, listing: Listing) =>
  Effect.forEach(
    [...files(listing).flatMap((file) => (isPrecious(file.name) ? [path.join(root, file.name)] : [])), root],
    flush,
    { concurrency: 8, discard: true },
  )

// ── Databases ──────────────────────────────────────────────────────────────────────────────────────────────────────

const HEADER = "SQLite format 3\0"

/** Which of `names` are databases in a folder; the ones at its top when `names` is left out. */
export const databases = (root: string, names?: readonly string[]) =>
  io(async () => {
    const found = await Promise.all(
      (names ?? (await readdir(root))).filter(isDatabase).map(async (name) => {
        const info = await lstat(path.join(root, name))
        if (!info.isFile()) return []
        const handle = await open(path.join(root, name), "r")
        const start = await handle.read(Buffer.alloc(HEADER.length), 0, HEADER.length, 0)
        await handle.close()
        return start.buffer.toString("latin1") === HEADER ? [name] : []
      }),
    )
    return found.flat()
  }, "The data folder could not be read.")

const connect = <A, E>(
  file: string,
  options: { readonly readonly?: boolean; readonly wal?: boolean },
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>,
) =>
  SqlClient.SqlClient.pipe(
    Effect.flatMap(use),
    Effect.provide(
      sqliteLayer({
        filename: file,
        disableWAL: options.wal !== true,
        busyTimeout: Duration.zero,
        ...(options.readonly ? { readonly: true } : {}),
      }),
    ),
    // The driver treats a file it cannot open as a defect.
    Effect.catchDefect((defect) => Effect.fail(defect)),
  )

/**
 * True when no other connection has the database open; false when one does. A connection in WAL mode keeps a shared
 * lock for as long as it is open, which an exclusive one cannot get past. Closing this connection, then the only one,
 * also moves what is in the write-ahead log into the database.
 */
export const isFree = (file: string) =>
  connect(file, {}, (sql) =>
    Effect.gen(function* () {
      yield* sql.unsafe("PRAGMA locking_mode = EXCLUSIVE")
      yield* sql.unsafe("BEGIN EXCLUSIVE")
      yield* sql.unsafe("COMMIT")
      yield* sql.unsafe("PRAGMA wal_checkpoint(TRUNCATE)")
      return true
    }),
  ).pipe(
    Effect.catchIf(isLocked, () => Effect.succeed(false)),
    Effect.mapError((cause) => stopped(`The database ${path.basename(file)} could not be opened.`, cause)),
  )

/** Fails unless SQLite finds the database whole. */
export const check = (file: string) =>
  connect(file, { readonly: true }, (sql) =>
    sql.unsafe<{ readonly quick_check: string }>("PRAGMA quick_check(1)"),
  ).pipe(
    Effect.mapError((cause) => stopped(`The database ${path.basename(file)} could not be read.`, cause)),
    Effect.flatMap((rows) =>
      rows[0]?.quick_check === "ok"
        ? Effect.void
        : Effect.fail(stopped(`The database ${path.basename(file)} is damaged.`, rows[0]?.quick_check)),
    ),
    // Reading leaves an empty log and an index file behind. Being the last connection removes them.
    Effect.andThen(isFree(file)),
    Effect.asVoid,
  )

/** Whether a database works in `folder`: that it takes writes, and that one connection's lock stops another. */
export const canHoldDatabase = (folder: string) => {
  const file = path.join(folder, "check.db")
  return connect(file, { wal: true }, (first) =>
    Effect.gen(function* () {
      yield* first.unsafe("CREATE TABLE sample (value)")
      yield* first.unsafe("INSERT INTO sample VALUES (1)")
      yield* first.unsafe("BEGIN IMMEDIATE")
      const second = yield* connect(file, { wal: true }, (other) => other.unsafe("INSERT INTO sample VALUES (2)")).pipe(
        Effect.as(false),
        Effect.catchIf(isLocked, () => Effect.succeed(true)),
      )
      yield* first.unsafe("COMMIT")
      return second
    }),
  ).pipe(Effect.orElseSucceed(() => false))
}

const COLUMNS = [
  ["session_v2", "directory"],
  ["worktree", "directory"],
  ["project_directory", "directory"],
  ["project", "worktree"],
  ["automation", "directory"],
  ["artifact", "directory"],
] as const

/**
 * Chats in a worktree that the server made keep the worktree's real path, which the link at the usual path does not
 * preserve: without this they would show as another folder and lose their undo history. Rewrites those paths in the
 * copy and gives the undo history, named after the path, its new name.
 * Failing here only leaves the old paths, which still lead to the files.
 */
export const readdress = Effect.fn("RelocationFiles.readdress")(function* (input: {
  readonly copy: string
  readonly database: string
  readonly from: string
  readonly to: string
}) {
  const stored = (value: string) => (process.platform === "win32" ? value.replaceAll("\\", "/") : value)
  const before = `${stored(input.from)}/`
  const after = `${stored(input.to)}/`
  const moved = yield* connect(path.join(input.copy, input.database), {}, (sql) =>
    Effect.gen(function* () {
      const worktrees = new Set<string>()
      yield* sql.unsafe("BEGIN IMMEDIATE")
      for (const [table, column] of COLUMNS) {
        const columns = yield* sql.unsafe<{ readonly name: string }>(`PRAGMA table_info(${table})`)
        if (!columns.some((item) => item.name === column)) continue
        const rows = yield* sql.unsafe<{ readonly value: string }>(
          `SELECT DISTINCT ${column} AS value FROM ${table} WHERE substr(${column}, 1, ?) = ?`,
          [before.length, before],
        )
        for (const row of rows) {
          const value = `${after}${row.value.slice(before.length)}`
          yield* sql.unsafe(`UPDATE OR IGNORE ${table} SET ${column} = ? WHERE ${column} = ?`, [value, row.value])
          if (table === "worktree") worktrees.add(value)
        }
      }
      yield* sql.unsafe("COMMIT")
      return [...worktrees]
    }),
  )
  const projects = yield* io(() => readdir(path.join(input.copy, "snapshot")).catch(() => []))
  yield* Effect.forEach(
    moved.flatMap((worktree) => projects.map((project) => ({ project, now: path.normalize(worktree) }))),
    (item) => {
      const was = path.join(input.from, path.relative(input.to, item.now))
      const folder = path.join(input.copy, "snapshot", item.project)
      return Effect.promise(() =>
        rename(path.join(folder, Hash.fast(was)), path.join(folder, Hash.fast(item.now))).catch(() => undefined),
      )
    },
    { discard: true },
  )
})

/** The worktrees inside the folder that a database knows. */
export const worktrees = (file: string, root: string) =>
  connect(file, {}, (sql) =>
    sql.unsafe<{ readonly directory: string }>("SELECT DISTINCT directory FROM worktree"),
  ).pipe(
    Effect.map((rows) =>
      rows.map((row) => path.normalize(row.directory)).filter((directory) => FSUtil.contains(root, directory)),
    ),
    Effect.orElseSucceed((): string[] => []),
  )

/** Git notes a worktree's path in its repository. Has it note the new one, as far as that works. */
export const repairWorktrees = (worktrees: readonly string[]) =>
  Effect.forEach(worktrees, (worktree) => run("git", ["-C", worktree, "worktree", "repair"], 10_000), {
    concurrency: 4,
    discard: true,
  })

const run = (command: string, args: readonly string[], timeout: number) =>
  Effect.promise(
    () =>
      new Promise<string>((resolve) =>
        execFile(command, args, { timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true }, (_, stdout) =>
          resolve(stdout),
        ),
      ),
  )

// ── Who uses a folder ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * The programs that have a file of the folder open or work in it, by name, apart from its logs. Windows does not tell,
 * and instead refuses to rename a folder in use.
 */
export const users = (root: string) => {
  const counts = (file: string) => {
    const name = path.relative(root, file.replace(/ \(deleted\)$/, ""))
    return FSUtil.contains(root, file) && !isLog(name)
  }
  if (process.platform === "linux")
    return Effect.promise(async () => {
      const ids = (await readdir("/proc").catch(() => [])).filter(
        (name) => /^\d+$/.test(name) && Number(name) !== process.pid,
      )
      const names = new Set<string>()
      await inBatches(ids, async (id) => {
        const handles = await readdir(`/proc/${id}/fd`).catch(() => [])
        const targets = await Promise.all(
          ["cwd", ...handles.map((handle) => `fd/${handle}`)].map((item) =>
            readlink(`/proc/${id}/${item}`).catch(() => ""),
          ),
        )
        if (!targets.some((target) => path.isAbsolute(target) && counts(target))) return
        names.add((await readFile(`/proc/${id}/comm`, "utf8").catch(() => "")).trim() || id)
      })
      return [...names]
    })
  if (process.platform === "win32") return Effect.succeed<string[]>([])
  return run("lsof", ["-w", "-n", "-P", "-F", "pcn"], 20_000).pipe(
    Effect.map((output) => {
      const names = new Set<string>()
      const current = { id: 0, name: "" }
      for (const line of output.split("\n")) {
        if (line[0] === "p") current.id = Number(line.slice(1))
        if (line[0] === "c") current.name = line.slice(1)
        if (line[0] === "n" && line[1] === "/" && current.id !== process.pid && counts(line.slice(1)))
          names.add(current.name)
      }
      return [...names]
    }),
  )
}

// ── Folders of a move ──────────────────────────────────────────────────────────────────────────────────────────────

export const exists = (target: string) => Effect.promise(() => lstat(target).catch(() => undefined))

/** Whether the folder is the copy that move `id` made. */
export const isMarked = (folder: string, id: string) =>
  Effect.promise(() =>
    readFile(path.join(folder, MARKER), "utf8").then(
      (text) => text.trim() === id,
      () => false,
    ),
  )

export const mark = (folder: string, id: string) =>
  io(async () => {
    await mkdir(folder, { mode: 0o700 })
    await writeFile(path.join(folder, MARKER), `${id}\n`, { mode: 0o600, flag: "wx" })
  }, "The new folder could not be made.")

/** Deletes a folder for good. Its marker goes last, so a deletion that was cut short can be told and finished. */
export const remove = (folder: string) =>
  list(folder).pipe(
    // Files can only be deleted from a folder that can be written to.
    Effect.tap((listing) =>
      io(async () => {
        for (const [name, entry] of listing)
          if (entry.type === "folder" && (entry.mode & 0o300) !== 0o300) await chmod(path.join(folder, name), 0o700)
      }),
    ),
    Effect.andThen(
      io(async () => {
        const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }
        for (const name of await readdir(folder)) if (name !== MARKER) await rm(path.join(folder, name), options)
        await rm(folder, options)
      }, "The folder could not be deleted."),
    ),
  )

/** Deletes a folder only if move `id` made it. */
export const removeCopy = Effect.fnUntraced(function* (folder: string, id: string) {
  if (yield* isMarked(folder, id)) return yield* remove(folder)
  // Made by a move that died before it could mark it. A folder with anything in it stays.
  yield* Effect.promise(() => rmdir(folder).catch(() => undefined))
})
