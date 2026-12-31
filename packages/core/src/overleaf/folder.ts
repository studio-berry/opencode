export * as OverleafFolder from "./folder.js"

import type { Overleaf } from "@opencode/schema/overleaf"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { copyFile, lstat, readdir, rmdir } from "node:fs/promises"
import path from "path"
import { OverleafGit } from "./git.js"
import { OverleafNames } from "./names.js"
import type { OverleafPlan } from "./plan.js"
import { OverleafProblem } from "./problem.js"

/**
 * Reads and changes the files of one linked folder. The person, their editor and other agents work in it at the same
 * time, so every change first checks that the file is still the one the sync compared, and answers false when it is not.
 */

export const MAX_FILES = 5_000

/** The id Git gives a file with this content. */
export const idOf = (bytes: Uint8Array) =>
  createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex")

const codeOf = (cause: unknown) => (cause as { readonly code?: string }).code

/** `root` is the folder's real path. `keep` is where local copies go before a sync deletes or replaces them. */
export const make = (fs: FSUtil.Interface, root: string, keep: string) => {
  const at = (file: string) => path.join(root, ...file.split("/"))
  const unwritable = (file: string) =>
    OverleafProblem.failure(
      "folder",
      `${file} could not be saved in the paper's folder. Check its permissions and the free space.`,
    )

  const inspect = (file: string) => Effect.tryPromise(() => lstat(file)).pipe(Effect.orElseSucceed(() => undefined))

  /** The id of the file there now, none if there is nothing, or `other` for what a sync must not touch. */
  const current = Effect.fnUntraced(function* (file: string) {
    const info = yield* Effect.tryPromise({
      try: () => lstat(at(file)),
      catch: codeOf,
    }).pipe(
      Effect.catch((code) => Effect.succeed(code === "ENOENT" || code === "ENOTDIR" ? undefined : ("other" as const))),
    )
    if (info === undefined || info === "other") return info
    if (!info.isFile()) return "other"
    return yield* fs.readFile(at(file)).pipe(
      Effect.map(idOf),
      Effect.orElseSucceed(() => "other"),
    )
  })

  /** True when no folder on the way to `file` is a link that leads elsewhere. */
  const direct = (file: string) =>
    fs.realPath(path.dirname(at(file))).pipe(
      Effect.map((real) => OverleafNames.fold(real) === OverleafNames.fold(path.dirname(at(file)))),
      Effect.orElseSucceed(() => false),
    )

  const copy = Effect.fnUntraced(
    function* (file: string) {
      const target = path.join(keep, ...file.split("/"))
      yield* fs.ensureDir(path.dirname(target))
      yield* fs.copyFile(at(file), target)
      return target
    },
    Effect.mapError(() =>
      OverleafProblem.failure("failed", "A copy of a file could not be kept, so the file was left as it is."),
    ),
  )

  const scan = Effect.gen(function* () {
    if (!(yield* fs.isDir(root))) return yield* OverleafProblem.failure("folder")
    const files = new Map<string, string>()
    const skipped: Overleaf.Skipped[] = []
    const counted = { entries: 0 }

    const walk = (folder: string): Effect.Effect<void, OverleafProblem.Failure> =>
      Effect.gen(function* () {
        const entries = yield* Effect.tryPromise(() => readdir(at(folder), { withFileTypes: true })).pipe(
          Effect.orElseSucceed(() => undefined),
        )
        // What cannot be listed must not look deleted.
        if (entries === undefined) {
          if (folder === "")
            return yield* OverleafProblem.failure(
              "folder",
              "The paper's folder could not be read. Check its permissions.",
            )
          skipped.push({ path: folder, reason: "unreadable" })
          return
        }
        counted.entries += entries.length
        if (counted.entries > MAX_FILES)
          return yield* OverleafProblem.failure(
            "folder",
            `The folder holds more than ${MAX_FILES.toLocaleString("en")} files. Link the folder that holds only the paper.`,
          )
        yield* Effect.forEach(
          entries,
          (entry) =>
            Effect.gen(function* () {
              const file = folder === "" ? entry.name : `${folder}/${entry.name}`
              const reason = OverleafNames.skip(file)
              if (reason !== undefined && (reason !== "build" || !entry.isDirectory()))
                return void skipped.push({ path: file, reason })
              if (entry.isDirectory()) return yield* walk(file)
              if (!entry.isFile()) return void skipped.push({ path: file, reason: "link" })
              const info = yield* inspect(at(file))
              if (info !== undefined && info.size > OverleafGit.MAX_FILE)
                return void skipped.push({ path: file, reason: "large" })
              const id = yield* current(file)
              if (id === "other") return void skipped.push({ path: file, reason: "unreadable" })
              if (id !== undefined) files.set(file, id)
            }),
          { concurrency: 8, discard: true },
        )
      })
    yield* walk("")
    return { files, skipped } satisfies OverleafPlan.Side
  })

  return {
    scan,
    current,
    /** The file's content, if it is still `id`. */
    read: (file: string, id: string) =>
      fs.readFile(at(file)).pipe(
        Effect.map((bytes) => (idOf(bytes) === id ? bytes : undefined)),
        Effect.orElseSucceed(() => undefined),
      ),
    copy,
    /** Writes `bytes` where `expected` is now, or where nothing is. */
    put: Effect.fnUntraced(function* (file: string, bytes: Uint8Array, expected: string | undefined) {
      const target = at(file)
      yield* fs.ensureDir(path.dirname(target)).pipe(Effect.mapError(() => unwritable(file)))
      if (!(yield* direct(file))) return false
      // Written whole next to it first, so an editor or a compile never reads half a file.
      const next = path.join(path.dirname(target), `.overleaf-${randomUUID()}.tmp`)
      const write = Effect.gen(function* () {
        const mode = expected === undefined ? undefined : (yield* inspect(target))?.mode
        yield* fs.writeFile(next, bytes, { flag: "wx", ...(mode === undefined ? {} : { mode: mode & 0o777 }) })
        if ((yield* current(file)) !== expected) return false
        if (expected !== undefined) return yield* fs.rename(next, target).pipe(Effect.as(true))
        // Both fail if a file appeared meanwhile, where a rename would replace it. Some disks have no links.
        return yield* fs.link(next, target).pipe(
          Effect.catch(() =>
            Effect.tryPromise({
              try: () => copyFile(next, target, constants.COPYFILE_EXCL),
              catch: codeOf,
            }),
          ),
          Effect.as(true),
          Effect.catchIf(
            (error) => error === "EEXIST",
            () => Effect.succeed(false),
          ),
        )
      })
      return yield* write.pipe(
        Effect.mapError(() => unwritable(file)),
        Effect.ensuring(fs.remove(next, { force: true }).pipe(Effect.ignore)),
      )
    }, Effect.uninterruptible),
    /** Moves the file that is `expected` to where kept copies go, and drops folders that leaves empty. */
    remove: Effect.fnUntraced(function* (file: string, expected: string) {
      if (!(yield* direct(file)) || (yield* current(file)) !== expected) return false
      const kept = yield* copy(file)
      // The copy is what is left afterwards, so it has to be the file the sync compared.
      const saved = yield* fs.readFile(kept).pipe(
        Effect.map(idOf),
        Effect.orElseSucceed(() => undefined),
      )
      if (saved !== expected || (yield* current(file)) !== expected) return false
      yield* fs.remove(at(file)).pipe(Effect.mapError(() => unwritable(file)))
      const parents = file.split("/").slice(0, -1)
      yield* Effect.forEach(
        parents.map((_, index) => parents.slice(0, parents.length - index).join("/")),
        (parent) =>
          // Fails, and stops here, on a folder that still holds something.
          Effect.tryPromise(() => rmdir(at(parent))),
        { discard: true },
      ).pipe(Effect.ignore)
      return true
    }, Effect.uninterruptible),
  }
}
export type Folder = ReturnType<typeof make>
