export * as WorkbenchTemplates from "./templates.js"

import type { Workbench } from "@opencode/schema/workbench"
import type { FSUtil } from "@opencode/util/fs-util"
import { Clock, Effect, Result } from "effect"
import path from "path"
import type { WorkbenchStore } from "./store.js"
import { WorkbenchZip } from "./zip.js"

const MAX_ARCHIVE = 50 * 1024 * 1024
const MAX_NAME = 80
const PREFERRED = ["main.tex", "paper.tex", "template.tex", "manuscript.tex"]
const DOCUMENT = /^[^%\n]*\\documentclass\b/m

type Entry = WorkbenchStore.Templates[number]

/** A template's folder name: its name in lowercase letters, digits and hyphens. */
export const slug = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/, "") || "template"

/** The files that can be compiled on their own, the likeliest first. */
export function mains(files: readonly WorkbenchZip.File[]) {
  const rank = (name: string) => {
    const preferred = PREFERRED.indexOf(path.posix.basename(name).toLowerCase())
    return preferred === -1 ? PREFERRED.length : preferred
  }
  return files
    .filter(
      (file) => file.name.toLowerCase().endsWith(".tex") && DOCUMENT.test(Buffer.from(file.bytes).toString("utf8")),
    )
    .map((file) => file.name)
    .toSorted((a, b) => a.split("/").length - b.split("/").length || rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
}

/** Without the one folder that holds everything, as an archive of a folder has. */
export function unwrap(files: readonly WorkbenchZip.File[]) {
  const top = files[0]?.name.split("/")[0]
  if (top === undefined || !files.every((file) => file.name.startsWith(`${top}/`))) return files
  return files.map((file) => ({ ...file, name: file.name.slice(top.length + 1) }))
}

const validName = (name: string) => {
  const trimmed = name.trim()
  if (trimmed === "") return Effect.fail("Name the template.")
  if (trimmed.length > MAX_NAME) return Effect.fail(`Keep the name under ${MAX_NAME} characters.`)
  return Effect.succeed(trimmed)
}

export const make = (fs: FSUtil.Interface, store: WorkbenchStore.Store) => {
  const scan = Effect.fnUntraced(function* (directory: string) {
    const names = yield* fs.scan("**/*", { cwd: directory, include: "file", dot: true })
    return yield* Effect.forEach(names, (name) => {
      const file = path.join(directory, name)
      const posix = name.replaceAll(path.sep, "/")
      // Only a TeX file's text is needed, to see whether it can be the main one.
      if (!posix.toLowerCase().endsWith(".tex"))
        return fs
          .stat(file)
          .pipe(Effect.map((stat) => ({ name: posix, bytes: new Uint8Array(), size: Number(stat.size) })))
      return fs.readFile(file).pipe(Effect.map((bytes) => ({ name: posix, bytes, size: bytes.byteLength })))
    })
  }, Effect.orDie)

  const describe = Effect.fnUntraced(function* (entry: Entry) {
    const directory = store.template(entry.id)
    const files = yield* scan(directory)
    return {
      ...entry,
      path: directory,
      mains: mains(files),
      files: files.length,
      bytes: files.reduce((sum, file) => sum + file.size, 0),
    } satisfies Workbench.Template
  })

  const read = Effect.fnUntraced(function* (source: string) {
    const extension = path.extname(source).toLowerCase()
    if (extension !== ".tex" && extension !== ".zip") return yield* Effect.fail("Choose a .tex or .zip file.")
    const stat = yield* fs.stat(source).pipe(Effect.mapError(() => "The file cannot be read."))
    if (stat.type !== "File") return yield* Effect.fail("Choose a .tex or .zip file.")
    if (stat.size > BigInt(MAX_ARCHIVE)) return yield* Effect.fail("The file is too large. Keep it under 50 MB.")
    const bytes = yield* fs.readFile(source).pipe(Effect.mapError(() => "The file cannot be read."))
    if (extension === ".tex") return [{ name: "main.tex", bytes }]
    const files = WorkbenchZip.read(bytes)
    if (Result.isFailure(files)) return yield* Effect.fail(files.failure)
    return unwrap(files.success)
  })

  return {
    list: store.templates.get.pipe(
      Effect.flatMap(Effect.filter((entry) => fs.isDir(store.template(entry.id)))),
      Effect.flatMap(Effect.forEach(describe)),
    ),
    add: Effect.fn("WorkbenchTemplates.add")(function* (source: string, wanted?: string) {
      const name = yield* validName(wanted ?? path.basename(source, path.extname(source)))
      const files = yield* read(source)
      const main = mains(files)[0]
      if (main === undefined)
        return yield* Effect.fail("No file in it starts a LaTeX document. One .tex file needs a \\documentclass line.")
      const added = yield* Clock.currentTimeMillis
      const entries = yield* store.templates.update((current) =>
        Effect.gen(function* () {
          const taken = new Set(current.map((entry) => entry.id))
          const base = slug(name)
          const id = taken.has(base)
            ? `${base}-${Array.from({ length: taken.size + 1 }, (_, index) => index + 2).find((n) => !taken.has(`${base}-${n}`))}`
            : base
          const directory = store.template(id)
          // A folder without an entry is left over from an add that stopped halfway.
          yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie)
          yield* Effect.forEach(files, (file) => fs.writeWithDirs(path.join(directory, file.name), file.bytes), {
            discard: true,
          }).pipe(Effect.orDie)
          return [...current, { id, name, main, added }]
        }),
      )
      return yield* describe(entries.at(-1)!)
    }),
    update: Effect.fn("WorkbenchTemplates.update")(function* (
      id: string,
      change: { readonly name?: string; readonly main?: string },
    ) {
      const name = change.name === undefined ? undefined : yield* validName(change.name)
      const entry = (yield* store.templates.get).find((item) => item.id === id)
      if (entry === undefined) return undefined
      if (change.main !== undefined && !(yield* describe(entry)).mains.includes(change.main))
        return yield* Effect.fail("That file does not start a LaTeX document.")
      const next = {
        ...entry,
        ...(name === undefined ? {} : { name }),
        ...(change.main === undefined ? {} : { main: change.main }),
      }
      yield* store.templates.update((current) => Effect.succeed(current.map((item) => (item.id === id ? next : item))))
      return yield* describe(next)
    }),
    remove: Effect.fn("WorkbenchTemplates.remove")(function* (id: string) {
      const known = (yield* store.templates.get).some((entry) => entry.id === id)
      if (!known) return false
      yield* store.templates.update((current) => Effect.succeed(current.filter((entry) => entry.id !== id)))
      yield* fs.remove(store.template(id), { recursive: true, force: true }).pipe(Effect.orDie)
      return true
    }),
  }
}

/** What agents read about a template. */
export const guidance = (entry: Entry) =>
  `LaTeX paper template "${entry.name.replace(/[<>"]/g, "'")}", which the user added for writing papers. Its main file is ${entry.main}. When asked to write with it, copy the folder into the project and change the copy, never the template. Keep its document class, packages and section order.`
