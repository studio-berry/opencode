#!/usr/bin/env node
// Checks an exported research record with Node alone: no OpenCode, no SQLite, no model and no dependencies.
//   node verify.mjs [directory] [--json]
// It is written apart from the TypeScript packages, like the Python verifier, and is held to the same frozen vectors.
// It checks identities, the commit chain, the stored files and every quote. The cross-record contract rules (who may
// cite what, and when) are the store's own `verify`.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const BUNDLE = "research-bundle@2"
// `@1` holds every file in blobs/; `@2` packs the small ones into packed.bin, indexed by packed.json.
// `@3` is `@2` hashed with an algorithm other than SHA-256, so a verifier from before the choice refuses it outright.
export const BUNDLE_OTHER_HASH = "research-bundle@3"
export const BUNDLES = ["research-bundle@1", BUNDLE, BUNDLE_OTHER_HASH]
export const CHAIN = "research-commit@1"
// The hash algorithms a record may use. A bundle's manifest names its project's; one without the field is SHA-256.
export const ALGORITHMS = ["sha256", "sha3-256"]
const DIGEST = /^(sha256|sha3-256):[0-9a-f]{64}$/
export const PREIMAGE_FIELDS = ["projectId", "kind", "schema", "objectId", "parent", "author", "context", "body"]

// Which voices may write each kind. Kept apart from the TypeScript table on purpose, so the two can disagree visibly.
export const WRITERS = {
  source: ["program"],
  copy: ["program"],
  representation: ["program"],
  fragment: ["program"],
  claim: ["agent", "researcher"],
  evidence: ["agent", "researcher"],
  judgment: ["agent"],
  decision: ["researcher"],
  protocol: ["agent", "researcher"],
  artifact: ["program"],
  receipt: ["program"],
  snapshot: ["program"],
}

/** A refusal. `code` matches the ContractError code the TypeScript and Python implementations report. */
export class VerifyError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "VerifyError"
    this.code = code
  }
}

/** RFC 8785 canonical JSON: sorted keys, ECMAScript number text, and no lone surrogates. */
export function canonical(value) {
  if (value === null) return "null"
  if (typeof value === "boolean") return value ? "true" : "false"
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new VerifyError("non-finite-number", `canonical JSON cannot hold ${value}`)
    return JSON.stringify(value)
  }
  if (typeof value === "string") {
    if (/\p{Cs}/u.test(value)) throw new VerifyError("lone-surrogate", "a string holds a lone surrogate")
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value).toSorted()
    return `{${keys.map((key) => `${canonical(key)}:${canonical(value[key])}`).join(",")}}`
  }
  throw new VerifyError("unsupported-value", `canonical JSON cannot hold ${typeof value}`)
}

/** The algorithm a digest names, or `undefined` when it is not a digest. */
export function algorithmOf(value) {
  return typeof value === "string" && DIGEST.test(value) ? value.slice(0, value.indexOf(":")) : undefined
}

/** Refuses an algorithm outside the closed registry, as the Python verifier does. */
function known(algorithm) {
  if (!ALGORITHMS.includes(algorithm))
    throw new VerifyError("digest-mismatch", `${JSON.stringify(algorithm)} is not a hash algorithm a record uses`)
  return algorithm
}

export function digest(value, algorithm = "sha256") {
  return `${algorithm}:${createHash(known(algorithm)).update(canonical(value), "utf8").digest("hex")}`
}

export function blobDigest(bytes, algorithm = "sha256") {
  return `${algorithm}:${createHash(known(algorithm)).update(bytes).digest("hex")}`
}

/**
 * Checks a revision's envelope and returns the digest of its preimage: exactly the eight fields, hashed with the
 * algorithm its revisionId names, or with `algorithm` when it has none.
 */
export function revisionId(revision, algorithm = "sha256") {
  const fields = revision !== null && typeof revision === "object" ? Object.keys(revision) : []
  const preimage = fields.filter((field) => field !== "revisionId")
  if (preimage.length !== PREIMAGE_FIELDS.length || !PREIMAGE_FIELDS.every((field) => preimage.includes(field)))
    throw new VerifyError("invalid-record", `a revision has exactly ${PREIMAGE_FIELDS.join(", ")}`)
  // A kind that is not a string could still read as one: `["copy"]` looks up and prints as `copy`, yet matches no kind
  // when its files are looked for, so it would pass with nothing checked.
  const writers =
    typeof revision.kind === "string" && Object.hasOwn(WRITERS, revision.kind) ? WRITERS[revision.kind] : undefined
  if (writers === undefined) throw new VerifyError("invalid-record", `unknown kind ${JSON.stringify(revision.kind)}`)
  if (revision.schema !== `${revision.kind}@1`)
    throw new VerifyError("unsupported-schema", `unsupported schema ${JSON.stringify(revision.schema)}`)
  if (!writers.includes(revision.author?.voice))
    throw new VerifyError("invalid-author", `${revision.kind} is written by ${writers.join(" or ")}`)
  const named = "revisionId" in revision ? algorithmOf(revision.revisionId) : algorithm
  if (named === undefined)
    throw new VerifyError("digest-mismatch", "revisionId is not the digest of the revision's preimage")
  const id = digest(Object.fromEntries(PREIMAGE_FIELDS.map((field) => [field, revision[field]])), named)
  if ("revisionId" in revision && revision.revisionId !== id)
    throw new VerifyError("digest-mismatch", "revisionId is not the digest of the revision's preimage")
  return id
}

/** Checks a quote against the stored text byte for byte, with no normalization. */
export function verifyFragment(representationDigest, selector, bytes) {
  const shaped =
    selector !== null &&
    typeof selector === "object" &&
    Object.keys(selector).toSorted().join() === "end,profile,quote,start" &&
    selector.profile === "utf8-bytes@1" &&
    Number.isSafeInteger(selector.start) &&
    Number.isSafeInteger(selector.end) &&
    typeof selector.quote === "string"
  if (!shaped) throw new VerifyError("selector-mismatch", "a selector is utf8-bytes@1 with integer offsets and a quote")
  if (/\p{Cs}/u.test(selector.quote)) throw new VerifyError("selector-mismatch", "the quote is not well-formed text")
  const algorithm = algorithmOf(representationDigest)
  if (algorithm === undefined || blobDigest(bytes, algorithm) !== representationDigest)
    throw new VerifyError("digest-mismatch", "the representation's bytes do not match its digest")
  const boundary = (offset) => offset === bytes.length || (bytes[offset] & 0xc0) !== 0x80
  const start = selector.start
  const end = selector.end
  if (!(start >= 0 && start < end && end <= bytes.length) || !boundary(start) || !boundary(end))
    throw new VerifyError(
      "selector-mismatch",
      "a selector is a non-empty span inside the text, on code point boundaries",
    )
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new VerifyError("selector-mismatch", "the representation is not valid UTF-8 text")
  }
  if (!Buffer.from(bytes.subarray(start, end)).equals(Buffer.from(selector.quote, "utf8")))
    throw new VerifyError("selector-mismatch", "the quote does not equal the stored bytes")
}

/** The stored files a revision needs. */
export function blobsOf(revision) {
  const body = revision.body
  const of = (blob) => (blob === "none" ? [] : [blob.digest])
  const found = (() => {
    if (revision.kind === "source")
      return Object.values(body.fields).map((field) =>
        field.origin.by === "service" ? field.origin.response : field.origin.copy,
      )
    if (revision.kind === "copy") return [body.blob]
    if (revision.kind === "representation") return [body.blob, body.tree.digest]
    if (revision.kind === "fragment") return [body.representationDigest]
    if (revision.kind === "artifact") return [body.output.digest]
    if (revision.kind !== "receipt") return []
    const step = body.step
    if (step.kind === "tool") return [...of(step.input), ...of(step.output)]
    if (step.kind === "script")
      return [
        ...of(step.script),
        ...step.calls.flatMap((call) => [...of(call.input), ...("error" in call.output ? [] : of(call.output))]),
        ...of(step.result),
      ]
    if (step.kind === "model") return [...of(step.request), ...of(step.response)]
    return of(step.input)
  })()
  return [...new Set(found)]
}

/**
 * Checks a bundle: the manifest, the chain from the project's genesis, each revision's id, every stored file and every
 * quote. Each problem is reported at the item it concerns. `headDigest` is what an outside reader pins: removing the
 * newest commits leaves a valid chain with another head.
 */
export function verifyBundle(directory) {
  const problems = []
  const report = (problem) => problems.push(problem)
  const manifest = readJson(path.join(directory, "manifest.json"))
  // A manifest from before the field existed is SHA-256 for good, whatever new projects default to (#144).
  const algorithm = manifest?.algorithm ?? "sha256"
  if (
    !BUNDLES.includes(manifest?.format) ||
    typeof manifest.projectId !== "string" ||
    !ALGORITHMS.includes(algorithm) ||
    (manifest.format === BUNDLE_OTHER_HASH) !== (algorithm !== "sha256")
  ) {
    report({ reason: "manifest-invalid", message: `manifest.json is not a ${BUNDLE} manifest` })
    return { ok: false, headSeq: 0, headDigest: undefined, problems }
  }
  // A project id that cannot be hashed, such as one holding a lone surrogate, names no genesis.
  const genesis = safeDigest({ chain: CHAIN, projectId: manifest.projectId }, algorithm)
  if (genesis === undefined) {
    report({ reason: "manifest-invalid", message: "manifest.json names a project id that cannot be hashed" })
    return { ok: false, headSeq: 0, headDigest: undefined, problems }
  }
  const commits = readLog(path.join(directory, "log.jsonl"), report)
  const head = commits.reduce(
    (previous, commit) => {
      checkCommit(commit, previous, algorithm, report)
      return { seq: commit.seq, digest: commit.digest }
    },
    { seq: 0, digest: genesis },
  )
  const revisions = commits.flatMap((commit) =>
    commit.revisions.flatMap((revision) => {
      try {
        revisionId(revision)
        if (algorithmOf(revision.revisionId) !== algorithm)
          throw new VerifyError("algorithm-mismatch", `the project hashes with ${algorithm}`)
        if (revision.projectId !== manifest.projectId)
          throw new VerifyError("cross-project-ref", "the revision belongs to another project")
        return [{ seq: commit.seq, revision }]
      } catch (error) {
        report({
          reason: "revision-invalid",
          seq: commit.seq,
          revisionId: revision?.revisionId,
          message: error.message,
        })
        return []
      }
    }),
  )
  // An id covers a body's bytes, not its shape, which is the TypeScript parser's to check. A body too malformed to say
  // which files it cites is reported here, never thrown, and nothing more is checked of that revision.
  const readable = revisions.filter((entry) => {
    const message = unreadable(entry.revision)
    if (message !== undefined)
      report({ reason: "revision-invalid", seq: entry.seq, revisionId: entry.revision.revisionId, message })
    return message === undefined
  })
  const files = checkBlobs(directory, readable, algorithm, report)
  readable.forEach((entry) => checkContent(entry, files, report))
  if (manifest.headSeq !== head.seq || typeof head.digest !== "string" || manifest.headDigest !== head.digest)
    report({ reason: "head-mismatch", seq: head.seq, message: "the log does not end at the manifest's head" })
  return { ok: problems.length === 0, headSeq: head.seq, headDigest: head.digest, problems }
}

function checkCommit(commit, previous, algorithm, report) {
  const at = { seq: commit.seq }
  if (commit.seq !== previous.seq + 1) report({ reason: "seq-gap", ...at })
  // A digest that is not stated matches nothing: two absent digests, or one that cannot be computed, are not equal.
  const stated = (value) => typeof value === "string"
  if (!stated(commit.prev) || commit.prev !== previous.digest) report({ reason: "prev-mismatch", ...at })
  const ids = commit.revisions.map((revision) => revision?.revisionId)
  if (!stated(commit.request) || safeDigest(ids, algorithm) !== commit.request)
    report({ reason: "request-mismatch", ...at })
  const link = { chain: CHAIN, seq: commit.seq, prev: commit.prev, key: commit.key, request: commit.request }
  if (!stated(commit.digest) || safeDigest(link, algorithm) !== commit.digest)
    report({ reason: "digest-mismatch", ...at })
}

/** Why a revision's body cannot be read for the files it cites, or `undefined` when it can. */
function unreadable(revision) {
  try {
    if (blobsOf(revision).every((wanted) => typeof wanted === "string")) return undefined
    return `a ${revision.kind} names each file it cites by a digest`
  } catch {
    return `the body is not a ${revision.kind}@1 body`
  }
}

/**
 * Hashes each needed file once and keeps the quoted texts. A file is read from packed.bin when packed.json lists it,
 * else from blobs/; a packed file and a loose one that are missing or damaged are reported alike.
 */
function checkBlobs(directory, revisions, algorithm, report) {
  const files = new Map()
  const packed = packedOf(directory)
  revisions.forEach((entry) =>
    blobsOf(entry.revision).forEach((wanted) => {
      if (files.has(wanted)) return
      // Files are named by hex alone: one project, one algorithm. A digest of another algorithm cannot be one of them:
      // the revision mixes algorithms, which is reported as such rather than as a lost file.
      if (algorithmOf(wanted) !== algorithm) {
        files.set(wanted, undefined)
        return report({ reason: "algorithm-mismatch", seq: entry.seq, digest: wanted })
      }
      const hex = String(wanted).slice(String(wanted).indexOf(":") + 1)
      const file = path.join(directory, "blobs", hex)
      const bytes =
        packed(hex) ??
        (fs.existsSync(file) && fs.statSync(file).isFile() ? new Uint8Array(fs.readFileSync(file)) : undefined)
      const intact = bytes !== undefined && blobDigest(bytes, algorithm) === wanted
      files.set(wanted, intact ? bytes : undefined)
      if (bytes === undefined) report({ reason: "blob-missing", seq: entry.seq, digest: wanted })
      if (bytes !== undefined && !intact) report({ reason: "blob-corrupt", seq: entry.seq, digest: wanted })
    }),
  )
  return files
}

/**
 * Looks a file up in packed.bin by its hex digest: its bytes, or `undefined` when packed.json does not list it. An entry
 * whose span is not inside packed.bin yields the bytes that are there, which fail their digest as damage.
 */
function packedOf(directory) {
  const index = readJson(path.join(directory, "packed.json"))
  if (index === null || typeof index !== "object") return () => undefined
  const file = path.join(directory, "packed.bin")
  const pack = fs.existsSync(file) && fs.statSync(file).isFile() ? new Uint8Array(fs.readFileSync(file)) : undefined
  return (hex) => {
    if (!Object.hasOwn(index, hex)) return undefined
    const [offset, length] = Array.isArray(index[hex]) ? index[hex] : []
    if (pack === undefined) return undefined
    if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0)
      return new Uint8Array(0)
    return pack.subarray(offset, offset + length)
  }
}

function checkContent(entry, files, report) {
  const revision = entry.revision
  const at = { seq: entry.seq, revisionId: revision.revisionId }
  if (revision.kind === "copy") {
    const bytes = files.get(revision.body.blob)
    if (bytes !== undefined && bytes.length !== revision.body.size) report({ reason: "size-mismatch", ...at })
  }
  if (revision.kind !== "fragment") return
  const bytes = files.get(revision.body.representationDigest)
  if (bytes === undefined) return
  try {
    verifyFragment(revision.body.representationDigest, revision.body.selector, bytes)
  } catch (error) {
    report({ reason: "fragment-mismatch", ...at, message: error.message })
  }
}

function readLog(file, report) {
  if (!fs.existsSync(file)) {
    report({ reason: "malformed-commit", message: "log.jsonl is missing" })
    return []
  }
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .flatMap((line, index) => {
      if (line.trim() === "") return []
      const commit = parseJson(line)
      // `null` and a bare number are JSON too, and neither is a commit.
      if (
        commit !== null &&
        typeof commit === "object" &&
        Number.isSafeInteger(commit.seq) &&
        Array.isArray(commit.revisions)
      )
        return [commit]
      report({ reason: "malformed-commit", message: `line ${index + 1} of log.jsonl is not a commit` })
      return []
    })
}

function readJson(file) {
  return fs.existsSync(file) ? parseJson(fs.readFileSync(file, "utf8")) : undefined
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function safeDigest(value, algorithm) {
  try {
    return digest(value, algorithm)
  } catch {
    return undefined
  }
}

function main(argv) {
  const json = argv.includes("--json")
  const directory = argv.find((arg) => arg !== "--json") ?? path.dirname(fileURLToPath(import.meta.url))
  const result = verifyBundle(directory)
  if (json) console.log(JSON.stringify(result, null, 2))
  if (!json) {
    result.problems.forEach((problem) =>
      console.log(
        [problem.reason, problem.seq === undefined ? "" : `at commit ${problem.seq}`, problem.message ?? ""]
          .filter((part) => part !== "")
          .join(" "),
      ),
    )
    console.log(
      result.ok
        ? `${result.headSeq} commits verify; head ${result.headDigest}`
        : `${result.problems.length} problems in ${result.headSeq} commits`,
    )
  }
  return result.ok ? 0 : 1
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = main(process.argv.slice(2))
