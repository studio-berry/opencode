export * as Record from "./record.js"

import { Find } from "@opencode/research-library"
import { Canonical } from "@opencode/research-record"
import { Layout, Store } from "@opencode/research-store"
import { existsSync } from "node:fs"

// One open record per project directory in this process, shared by the research plugin and the capture plugin, so they
// commit through one handle. Each holder releases it; the last release closes it.
const open = new Map<string, { readonly store: Store.Store; holders: number }>()

export interface Handle {
  /**
   * The record, opened on first use. With `create: false` it is not created, and is undefined where none exists. After
   * `release` it is always undefined, so work that finishes late, such as a response still streaming, never reopens it.
   */
  readonly get: (options?: { readonly create?: boolean }) => Store.Store | undefined
  readonly release: () => void
}

/**
 * The hash algorithm a new record is created with: SHA-256, or SHA3-256 when `OPENCODE_RESEARCH_HASH=sha3-256`. The
 * store applies it only in the transaction that creates the record, so an existing record keeps the algorithm it was
 * created with, and a database file left by an open that failed before creating one still gets it. A value that names
 * no algorithm refuses only the creation of a record: an existing one opens as it is, since the variable never applied
 * to it.
 */
function creating(directory: string): { readonly preferAlgorithm?: Canonical.Algorithm } {
  const named = process.env.OPENCODE_RESEARCH_HASH
  if (named === undefined || named === "") return {}
  if (Canonical.isAlgorithm(named)) return { preferAlgorithm: named }
  if (isRecord(directory)) return {}
  throw new Error(`OPENCODE_RESEARCH_HASH is ${named}; a record hashes with ${Canonical.ALGORITHMS.join(" or ")}`)
}

/** True when the directory already holds a research record, read without changing it. */
function isRecord(directory: string) {
  if (!existsSync(Layout.of(directory).database)) return false
  try {
    Store.openReadOnly(directory).close()
    return true
  } catch {
    return false
  }
}

/**
 * The record in `directory`. `projectId` names a record this handle creates; an existing one keeps the id it was
 * created with, so it still opens after the project's own id changed with its origin remote or folder. What is written
 * to it is made with `store.projectId`, never with the project's id.
 */
export function handle(directory: string, projectId: string): Handle {
  let held = false
  let released = false
  return {
    get: (options) => {
      if (released) return undefined
      const current = open.get(directory)
      if (current !== undefined) {
        if (!held) {
          current.holders += 1
          held = true
        }
        return current.store
      }
      if (options?.create === false && !existsSync(Layout.of(directory).database)) return undefined
      const store = Store.open(directory, { projectId, ...creating(directory) })
      open.set(directory, { store, holders: 1 })
      held = true
      // Decode the library's texts in the background, so the first search or grep is as fast as later ones.
      Find.warm(store).catch(() => {})
      return store
    },
    release: () => {
      released = true
      if (!held) return
      held = false
      const current = open.get(directory)
      if (current === undefined) return
      current.holders -= 1
      if (current.holders > 0) return
      open.delete(directory)
      current.store.close()
    },
  }
}
