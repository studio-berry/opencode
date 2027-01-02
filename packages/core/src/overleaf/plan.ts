export * as OverleafPlan from "./plan.js"

import type { Overleaf } from "@opencode/schema/overleaf"
import { OverleafNames } from "./names.js"

/** Decides what a sync does, from what each side holds and what both held after the last one. It touches nothing. */

/** Files by relative path, each named by its Git blob id, so equal content has an equal name. */
export type Files = ReadonlyMap<string, string>

export interface Side {
  readonly files: Files
  /** Entries left out of `files`. A folder here stands for everything in it. */
  readonly skipped: readonly Overleaf.Skipped[]
}

export interface Plan {
  /** Both sides agree: the new last state, or none when both dropped the file. */
  readonly settled: readonly { readonly path: string; readonly id?: string }[]
  /** Without `mine` the file was deleted here. */
  readonly push: readonly { readonly path: string; readonly mine?: string }[]
  /** `mine` is the copy here now. Without `theirs` the file was deleted on Overleaf. */
  readonly pull: readonly { readonly path: string; readonly mine?: string; readonly theirs?: string }[]
  readonly conflicts: readonly Overleaf.Conflict[]
  readonly skipped: readonly Overleaf.Skipped[]
}

export const versionOf = (mine: string | undefined, theirs: string | undefined) =>
  `${mine ?? "none"}:${theirs ?? "none"}`

const prefixes = (path: string) => path.split("/").map((_, index, parts) => parts.slice(0, index + 1).join("/"))

export function make(base: Files, mine: Side, theirs: Side): Plan {
  const reasons = new Map([...theirs.skipped, ...mine.skipped].map((entry) => [entry.path, entry]))
  // A file that is skipped on one side is not gone from it, so it must never read as a deletion.
  const compared = [...new Set([...base.keys(), ...mine.files.keys(), ...theirs.files.keys()])]
    .filter((path) => !prefixes(path).some((prefix) => reasons.has(prefix)))
    .toSorted()
    .map((path) => {
      const was = base.get(path)
      const here = mine.files.get(path)
      const there = theirs.files.get(path)
      const action =
        here === there
          ? ("settled" as const)
          : here === was
            ? ("pull" as const)
            : there === was
              ? ("push" as const)
              : ("conflict" as const)
      // A conflict keeps both copies, so its name stays taken.
      const gone = action !== "conflict" && (action === "pull" ? there : here) === undefined
      return { path, here, there, action, gone }
    })

  // What both folders would hold after the sync, by name as Windows and macOS see it.
  const names = new Map<string, { readonly spellings: Set<string>; readonly kinds: Set<"file" | "folder"> }>()
  const occupy = (path: string) =>
    prefixes(path).forEach((prefix) => {
      const key = OverleafNames.fold(prefix)
      const entry = names.get(key) ?? { spellings: new Set(), kinds: new Set() }
      entry.spellings.add(prefix)
      entry.kinds.add(prefix === path ? "file" : "folder")
      names.set(key, entry)
    })
  compared.filter((item) => !item.gone).forEach((item) => occupy(item.path))
  reasons.forEach((entry) => occupy(entry.path))
  const clashes = (path: string) =>
    prefixes(path).some((prefix) => {
      const entry = names.get(OverleafNames.fold(prefix))
      return entry !== undefined && (entry.spellings.size > 1 || entry.kinds.size > 1)
    })

  const clear = compared.filter((item) => item.action === "settled" || !clashes(item.path))
  return {
    settled: clear.flatMap((item) => (item.action === "settled" ? [{ path: item.path, id: item.here }] : [])),
    push: clear.flatMap((item) => (item.action === "push" ? [{ path: item.path, mine: item.here }] : [])),
    pull: clear
      .flatMap((item) => (item.action === "pull" ? [{ path: item.path, mine: item.here, theirs: item.there }] : []))
      // Deletions first, so a file renamed only in case is not deleted after it is written.
      .toSorted((a, b) => Number(a.theirs !== undefined) - Number(b.theirs !== undefined)),
    conflicts: clear.flatMap((item) =>
      item.action === "conflict"
        ? [
            {
              path: item.path,
              mine: item.here === undefined ? ("deleted" as const) : ("changed" as const),
              theirs: item.there === undefined ? ("deleted" as const) : ("changed" as const),
              version: versionOf(item.here, item.there),
            },
          ]
        : [],
    ),
    skipped: [
      ...reasons.values(),
      ...compared
        .filter((item) => item.action !== "settled" && clashes(item.path))
        .map((item) => ({ path: item.path, reason: "clash" as const })),
    ].toSorted((a, b) => (a.path < b.path ? -1 : 1)),
  }
}
