export * as PublishingStore from "./store.js"

import { Publishing } from "@opencode/schema/publishing"
import { optional } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema, Semaphore } from "effect"
import path from "path"

/** What publishing keeps, under the server's data folder and never in a project's files. It holds no credentials. */

const Repository = Schema.Struct({ owner: Schema.String, name: Schema.String, remote: Schema.String })
export interface Repository extends Schema.Schema.Type<typeof Repository> {}

const Entry = Schema.Struct({
  repository: optional(Repository),
  uploaded: Schema.Boolean,
  sync: Schema.Boolean,
  /** Findings the person agreed to upload, by their keys in `PublishingInspect`. */
  accepted: Schema.Array(Schema.String),
  /** Set by "Disconnect", so a new project is not published by itself again. */
  disconnected: optional(Schema.Boolean),
  last: optional(Publishing.Last),
})
export interface Entry extends Schema.Schema.Type<typeof Entry> {}

const State = Schema.Struct({
  newProjects: optional(Schema.Struct({ owner: Schema.String, since: Schema.Number })),
  /**
   * By the repository's shared git folder. A project's id changes with its `origin` remote and is shared by separate
   * clones, and either would send one folder's commits by another's choice.
   */
  projects: Schema.Record(Schema.String, Entry),
})
export interface State extends Schema.Schema.Type<typeof State> {}

export const EMPTY: Entry = { uploaded: false, sync: false, accepted: [] }

// Locations in one process share the file, so their writes take turns.
const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (file: string) => {
  const current = locks.get(file)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  locks.set(file, created)
  return created
}

export const make = (fs: FSUtil.Interface, data: string) => {
  const file = path.join(data, "publishing", "settings.json")
  const lock = lockFor(file)

  const get = fs.readFileStringSafe(file).pipe(
    Effect.flatMap((text) => {
      if (text === undefined) return Effect.succeed<State>({ projects: {} })
      const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(State))(text)
      if (Option.isSome(decoded)) return Effect.succeed(decoded.value)
      // Never overwrite what cannot be read: a later save would lose it.
      return Effect.die(new Error(`${file} is not valid`))
    }),
    Effect.orDie,
  )

  // The file is replaced whole and is readable by its owner alone, from the moment it exists.
  const write = Effect.fn("PublishingStore.write")(function* (state: State) {
    const next = `${file}.${process.pid}.tmp`
    yield* fs.ensureDir(path.dirname(file))
    yield* fs.remove(next, { force: true })
    yield* fs.writeFileString(next, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
    yield* fs.rename(next, file)
  }, Effect.orDie)

  const update = (change: (state: State) => State) => lock.withPermit(get.pipe(Effect.map(change), Effect.tap(write)))

  return {
    get,
    update,
    entry: (key: string) => get.pipe(Effect.map((state) => state.projects[key])),
    /** Replaces one project's entry with what `change` makes of it, or leaves it when that is nothing. */
    change: (key: string, change: (entry: Entry | undefined) => Entry | undefined) =>
      update((state) => {
        const next = change(state.projects[key])
        return next === undefined ? state : { ...state, projects: { ...state.projects, [key]: next } }
      }).pipe(Effect.asVoid),
  }
}
export type Store = ReturnType<typeof make>
