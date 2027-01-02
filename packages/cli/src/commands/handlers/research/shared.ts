import { EOL } from "node:os"
import path from "node:path"
import type { Graph } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import { Effect, Option } from "effect"

/**
 * Opens the record in `<directory>/.research/` for reading only. It never creates one, so a mistyped directory fails
 * instead of verifying an empty record.
 */
export const open = (directory: Option.Option<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => Store.openReadOnly(path.resolve(Option.getOrElse(directory, () => process.cwd()))),
      catch: (error) =>
        new Error(`no research record to read: ${error instanceof Error ? error.message : String(error)}`),
    }),
    (reader) => Effect.sync(() => reader.close()),
  )

/**
 * Opens an existing record for writing under its own project id. It never creates one: the project id belongs to the
 * server's project, and a record made here under another id would refuse the research plugin.
 */
export const openWriter = (directory: Option.Option<string>) =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const root = path.resolve(Option.getOrElse(directory, () => process.cwd()))
        const reader = Store.openReadOnly(root)
        const projectId = reader.projectId
        reader.close()
        return Store.open(root, { projectId })
      },
      catch: (error) =>
        new Error(
          `no research record to write to: ${error instanceof Error ? error.message : String(error)}. The project's first research call creates it`,
        ),
    }),
    (store) => Effect.sync(() => store.close()),
  )

export const print = (lines: readonly string[]) =>
  Effect.sync(() => process.stdout.write(lines.filter((line) => line !== "").join(EOL) + EOL))

/**
 * The runs started since `since`, each with whether it ended in an answer. The research plugin composes an answer only
 * once answered plus disclosed equals asked, so a run with an answer balanced its sub-questions, and one without did not.
 */
export function runsSince(graph: Graph.Graph, since: Date) {
  const tool = (name: string) =>
    graph
      .ofKind("receipt")
      .map((entry) => entry.revision)
      .filter(
        (revision) =>
          revision.kind === "receipt" &&
          revision.body.step.kind === "tool" &&
          revision.body.step.tool === name &&
          revision.body.outcome.status === "ok" &&
          revision.context !== "none",
      )
  const answered = new Set(
    tool("research.answer").map((revision) => (revision.context === "none" ? "" : revision.context.run)),
  )
  // Each protocol starts a new run (Evidence.protocol), so a lead that rewrites its protocol leaves the earlier run
  // without an answer. That run was replaced, not abandoned: count only the latest run each lead session started.
  const latest = new Map<string, { run: string; at: number }>()
  for (const revision of tool("research.protocol")) {
    if (revision.kind !== "receipt" || revision.context === "none") continue
    const at = Date.parse(revision.body.at.started)
    if (at < since.getTime()) continue
    const current = latest.get(revision.context.session)
    if (current === undefined || at >= current.at)
      latest.set(revision.context.session, { run: revision.context.run, at })
  }
  const runs = new Set([...latest.values()].map((item) => item.run))
  return [...runs].map((run) => ({ run, answered: answered.has(run) }))
}

/**
 * A record id as the CLI shows it: the first 8 hex digits of its random part, like a short commit id. The full id is
 * an internal name (`claim-3880591bd1c8cbbf`); `3880591b` names the same object at the terminal. An id with no
 * 16-digit random part is shown whole.
 */
export function short(objectId: string) {
  const random = objectId.slice(objectId.lastIndexOf("-") + 1)
  return /^[0-9a-f]{16}$/.test(random) ? random.slice(0, 8) : objectId
}

/**
 * The full object id that `id` names: the id itself, or a short id as the CLI prints it, with or without its kind
 * (`3880591b`, `claim-3880591b`); at least 4 digits, as for a commit. More than one match is refused, listing them.
 */
export function resolve(graph: Graph.Graph, id: string, kind?: string) {
  const heads = graph.heads(graph.lastSeq).map((entry) => entry.revision)
  const of = kind === undefined ? heads : heads.filter((revision) => revision.kind === kind)
  const named = kind ?? "object"
  if (of.some((revision) => revision.objectId === id)) return id
  const wanted = id
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+-/, "")
  const prefix = /^[0-9a-f]{4,16}$/.test(wanted) ? wanted : undefined
  const kindOf = /^([a-z]+)-/.exec(id.trim().toLowerCase())?.[1]
  const matches =
    prefix === undefined
      ? []
      : [
          ...new Set(
            of
              .filter((revision) => kindOf === undefined || revision.kind === kindOf)
              .filter((revision) => revision.objectId.slice(revision.objectId.lastIndexOf("-") + 1).startsWith(prefix))
              .map((revision) => `${revision.kind}\0${revision.objectId}`),
          ),
        ].map((item) => {
          const [kind, objectId] = item.split("\0")
          return { kind, objectId }
        })
  if (matches.length === 1) return matches[0].objectId
  if (matches.length === 0) throw new Error(`no ${named} has the id ${id}`)
  throw new Error(
    `the id ${id} names ${matches.length} objects (${matches.map((item) => `${short(item.objectId)}, a ${item.kind}`).join("; ")}): give more digits`,
  )
}

/** Runs what may throw or reject, keeping its own message for `scopedReported` to print. */
export const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (error) => (error instanceof Error ? error : new Error(String(error))) })

/**
 * Reports a research command's failure as one line on stderr with exit code 1, instead of the stack trace the CLI prints
 * for an unexpected failure: a missing record or a mistyped id is the user's to fix, not a crash.
 */
export const scopedReported = <A, R>(effect: Effect.Effect<A, Error, R>) =>
  Effect.scoped(effect).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        process.stderr.write(`${error.message}${EOL}`)
        // packages/research/CLI.md: 1 is "could not", 2 is "the record failed a check".
        process.exitCode = 1
      }),
    ),
  )
