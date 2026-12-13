export * as Layout from "./layout.js"

import { Canonical } from "@opencode/research-record"
import path from "node:path"
import { StoreError } from "./error.js"

/** Where a project's record lives: `.research/` beside the project, apart from OpenCode's session database. */
export interface Layout {
  readonly root: string
  readonly database: string
  readonly blobs: string
  readonly staging: string
}

export function of(directory: string): Layout {
  const root = path.join(path.resolve(directory), ".research")
  return {
    root,
    database: path.join(root, "record.db"),
    blobs: path.join(root, "blobs"),
    staging: path.join(root, "staging"),
  }
}

/**
 * A blob's file: `blobs/<algorithm>/ab/cd/<64 hex>`, such as `blobs/sha256/…`, so no directory grows past 65,536
 * entries per level. The algorithm is parsed from the digest, never sliced at a fixed length.
 */
export function blobPath(layout: Layout, digest: string) {
  if (!Canonical.isDigest(digest)) throw new StoreError("invalid-argument", `${digest} is not a blob digest`)
  const hex = Canonical.hexOf(digest)
  return path.join(layout.blobs, Canonical.algorithmOf(digest), hex.slice(0, 2), hex.slice(2, 4), hex)
}
