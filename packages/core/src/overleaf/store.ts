export * as OverleafStore from "./store.js"

import { Overleaf } from "@opencode/schema/overleaf"
import { optional } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema, Semaphore } from "effect"
import path from "path"

/** What the sync keeps, in its own folder under the server's data folder and never in a project's files. */

const Link = Schema.Struct({
  /** The Overleaf project's id. */
  id: Schema.String,
  /** The real path of the project the folder is in. */
  root: Schema.String,
  folder: Schema.String,
  auto: Schema.Boolean,
})
export interface Link extends Schema.Schema.Type<typeof Link> {}
const Links = Schema.Array(Link)

export const Status = Schema.Struct({
  /** What both sides held after the last sync, by Git blob id. */
  base: Schema.Record(Schema.String, Schema.String),
  synced: optional(Schema.Number),
  pulled: Schema.Number,
  pushed: Schema.Number,
  conflicts: Schema.Array(Overleaf.Conflict),
  skipped: Schema.Array(Overleaf.Skipped),
  skippedTotal: Schema.Number,
  problem: optional(Overleaf.Problem),
})
export interface Status extends Schema.Schema.Type<typeof Status> {}

const Token = Schema.Struct({ token: Schema.String })

const EMPTY: Status = { base: {}, pulled: 0, pushed: 0, conflicts: [], skipped: [], skippedTotal: 0 }

// Projects open in one process share the files, so their writes take turns.
const locks = new Map<string, Semaphore.Semaphore>()
/** The one lock with this name in the process. */
export const lockFor = (name: string) => {
  const current = locks.get(name)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  locks.set(name, created)
  return created
}

export const make = (fs: FSUtil.Interface, data: string) => {
  const root = path.join(data, "overleaf")
  const lock = lockFor(root)
  const paper = (id: string) => path.join(root, "papers", id)
  const linksFile = path.join(root, "links.json")
  const tokenFile = path.join(root, "token.json")

  const read = <A, I>(file: string, schema: Schema.Codec<A, I>) =>
    fs.readFileStringSafe(file).pipe(
      Effect.flatMap((text) => {
        if (text === undefined) return Effect.undefined
        const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text)
        if (Option.isSome(decoded)) return Effect.succeed(decoded.value)
        // Never overwrite what cannot be read, and never print it: it can be the token.
        return Effect.die(new Error(`${file} is not valid`))
      }),
      Effect.orDie,
    )

  // The file is replaced whole and is readable by its owner alone, from the moment it exists.
  const write = Effect.fnUntraced(function* (file: string, value: unknown) {
    const next = `${file}.${process.pid}.tmp`
    yield* fs.ensureDir(path.dirname(file))
    yield* fs.remove(next, { force: true })
    yield* fs.writeFileString(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    yield* fs.rename(next, file)
  }, Effect.orDie)

  const links = read(linksFile, Links).pipe(Effect.map((all) => all ?? []))

  return {
    root,
    /** The file Git runs to ask for the token. */
    askpass: path.join(root, "askpass.sh"),
    clone: (id: string) => path.join(paper(id), "clone"),
    /** Outside the paper's own state, so it outlives the link. */
    kept: (id: string) => path.join(root, "kept", id),
    links: {
      get: links,
      update: <E = never>(change: (all: readonly Link[]) => Effect.Effect<readonly Link[], E>) =>
        lock.withPermit(
          links.pipe(
            Effect.flatMap(change),
            Effect.tap((next) => write(linksFile, next)),
          ),
        ),
    },
    status: {
      get: (id: string) =>
        read(path.join(paper(id), "status.json"), Status).pipe(Effect.map((status) => status ?? EMPTY)),
      set: (id: string, status: Status) => write(path.join(paper(id), "status.json"), status),
    },
    token: {
      get: read(tokenFile, Token).pipe(Effect.map((saved) => saved?.token)),
      set: (token: string) => write(tokenFile, { token }),
      remove: fs.remove(tokenFile, { force: true }).pipe(Effect.orDie),
    },
    /** Drops the private copy and the last state. Copies kept from the paper's folder stay. */
    forget: (id: string) => fs.remove(paper(id), { recursive: true, force: true }).pipe(Effect.orDie),
  }
}
export type Store = ReturnType<typeof make>
