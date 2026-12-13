export * as Skill from "./skill.js"

import { Canonical, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"

/** A skill as an agent is given it: its name and its files, by path, as text. */
export interface Source {
  readonly name: string
  readonly files: Readonly<Record<string, string>>
}

/** The transformation of an artifact that holds one skill file as its output. */
export const FILE = "research.skill-file@1"
/** The transformation of an artifact that holds a skill's `{ path: blobDigest }` file map, with its files as inputs. */
export const SKILL = "research.skill@1"
/** The schema of a file map's bytes: the map's canonical JSON, so its blob digest is the pin's digest. */
export const FILES = "research-skill-files@1"

export interface File {
  readonly path: string
  readonly bytes: Uint8Array
  readonly digest: Canonical.Digest
}

export interface Prepared {
  readonly pin: { readonly name: string; readonly digest: Canonical.Digest }
  readonly files: readonly File[]
  /** The file map's canonical JSON. Its blob digest equals `pin.digest`. */
  readonly map: Uint8Array
}

/** A skill's pin, its files as bytes and its file map as bytes. Paths are sorted, so one skill has one pin. */
export function prepare(source: Source, algorithm: Canonical.Algorithm = Canonical.DEFAULT_ALGORITHM): Prepared {
  const files = Object.keys(source.files)
    .toSorted()
    .map((path) => {
      const bytes = new TextEncoder().encode(source.files[path])
      return { path, bytes, digest: Canonical.blobDigest(bytes, algorithm) }
    })
  const map = Object.fromEntries(files.map((file) => [file.path, file.digest]))
  return {
    pin: {
      name: source.name,
      digest: ResearchRecord.skillDigest(Object.fromEntries(files.map((file) => [file.path, file.bytes])), algorithm),
    },
    files,
    map: new TextEncoder().encode(Canonical.json(map)),
  }
}

/** Pins sorted and unique, as the contract keeps a receipt's `skills`. */
export function sorted<Pin extends ResearchRecord.SkillPin>(pins: readonly Pin[]) {
  const byText = new Map(pins.map((pin) => [Canonical.json(pin), pin]))
  return [...byText.keys()].toSorted().map((text) => byText.get(text)!)
}

// The pin digests whose skill artifacts a record holds, as far as the last scan read, per open handle.
const seen = new WeakMap<object, { seq: number; digests: Set<string> }>()

/**
 * True when the record holds a skill artifact for `digest`, so the files a pin digests are already stored. Each handle
 * scans only the commits since its last scan. Another writer may store the same skill meanwhile; a second copy of a
 * skill's artifacts is harmless, since both hold the same bytes.
 */
export function stored(reader: Pick<Store.Reader, "graph">, digest: string) {
  const graph = reader.graph()
  const state = seen.get(reader) ?? { seq: 0, digests: new Set<string>() }
  if (graph.lastSeq > state.seq) {
    // Only the artifacts committed since the last look, read from the end of the list.
    const artifacts = graph.ofKind("artifact")
    let from = artifacts.length
    while (from > 0 && artifacts[from - 1].seq > state.seq) from -= 1
    for (const entry of artifacts.slice(from)) {
      const revision = entry.revision
      if (revision.kind === "artifact" && revision.body.transformation === SKILL)
        state.digests.add(revision.body.output.digest)
    }
    state.seq = graph.lastSeq
  }
  seen.set(reader, state)
  return state.digests.has(digest)
}
