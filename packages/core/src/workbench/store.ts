export * as WorkbenchStore from "./store.js"

import { Workbench } from "@opencode/schema/workbench"
import { optional } from "@opencode/schema/schema"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Option, Schema, Semaphore } from "effect"
import path from "path"

/** What the workbench keeps, in its own folder under the server's data folder and never in a project's files. */

const Choice = Schema.Struct({
  model: optional(Schema.String),
  effort: optional(Schema.String),
  agent: optional(Schema.String),
  agents: optional(Schema.Record(Schema.String, Workbench.AgentModel)),
})
export interface Choice extends Schema.Schema.Type<typeof Choice> {}

const Databases = Schema.Array(Workbench.Database)
const Project = Schema.Struct({ databases: optional(Databases), defaults: optional(Choice) })

export const Settings = Schema.Struct({
  databases: optional(Databases),
  projects: Schema.Record(Schema.String, Project),
})
export interface Settings extends Schema.Schema.Type<typeof Settings> {}

const Value = Schema.Struct({ value: Schema.String, secret: Schema.Boolean })
const Values = Schema.Record(Schema.String, Value)
export const Variables = Schema.Struct({ global: Values, projects: Schema.Record(Schema.String, Values) })
export interface Variables extends Schema.Schema.Type<typeof Variables> {}

const TemplateEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  main: Schema.String,
  added: Schema.Number,
})
export const Templates = Schema.Array(TemplateEntry)
export type Templates = typeof Templates.Type

export const SETTINGS = "settings.json"
export const TEMPLATES = "templates.json"
const VARIABLES = "variables.json"

// Locations in one process share the files, so their writes take turns.
const locks = new Map<string, Semaphore.Semaphore>()
const lockFor = (directory: string) => {
  const current = locks.get(directory)
  if (current) return current
  const created = Semaphore.makeUnsafe(1)
  locks.set(directory, created)
  return created
}

/** A folder name for an id, on every file system. */
export const segment = (id: string) => encodeURIComponent(id).replaceAll("*", "%2A")

/** `record` without `key`. */
export const without = <A>(record: Readonly<Record<string, A>>, key: string): Record<string, A> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key))

export const make = (fs: FSUtil.Interface, data: string) => {
  const root = path.join(data, "workbench")
  const lock = lockFor(root)

  const read = <A, I>(name: string, schema: Schema.Codec<A, I>, empty: A) =>
    fs.readFileStringSafe(path.join(root, name)).pipe(
      Effect.flatMap((text) => {
        if (text === undefined) return Effect.succeed(empty)
        const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text)
        if (Option.isSome(decoded)) return Effect.succeed(decoded.value)
        // Never overwrite what cannot be read: a later save would lose it.
        return Effect.die(new Error(`${path.join(root, name)} is not valid`))
      }),
      Effect.orDie,
    )

  // The file is replaced whole and is readable by its owner alone, from the moment it exists.
  const write = Effect.fn("WorkbenchStore.write")(function* (name: string, value: unknown) {
    const target = path.join(root, name)
    const next = `${target}.${process.pid}.tmp`
    yield* fs.ensureDir(root)
    yield* fs.remove(next, { force: true })
    yield* fs.writeFileString(next, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
    yield* fs.rename(next, target)
  }, Effect.orDie)

  const file = <A, I>(name: string, schema: Schema.Codec<A, I>, empty: A) => {
    const get = read(name, schema, empty)
    return {
      get,
      /** Replaces the file with what `change` makes of it, one change at a time. */
      update: <E = never>(change: (current: A) => Effect.Effect<A, E>) =>
        lock.withPermit(
          get.pipe(
            Effect.flatMap(change),
            Effect.tap((next) => write(name, next)),
          ),
        ),
    }
  }

  return {
    root,
    settings: file(SETTINGS, Settings, { projects: {} }),
    variables: file(VARIABLES, Variables, { global: {}, projects: {} }),
    templates: file(TEMPLATES, Templates, []),
    /** The text agents get in one project, kept out of the project's own files. */
    notes: (projectID: string) => path.join(root, "instructions", `${segment(projectID)}.md`),
    template: (id: string) => path.join(root, "templates", id),
    removedSkills: path.join(root, "removed-skills"),
  }
}
export type Store = ReturnType<typeof make>
