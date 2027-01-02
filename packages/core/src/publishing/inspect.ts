export * as PublishingInspect from "./inspect.js"

import type { Publishing } from "@opencode/schema/publishing"
import type { AppProcess } from "@opencode/util/process"
import { Effect, Stream } from "effect"
import { createHash } from "node:crypto"
import { ChildProcess } from "effect/process"
import type { PublishingGit } from "./git.js"

/**
 * What an upload would send. A push sends history, so every new commit counts, not only the files there now:
 *
 *   sizes and names   all new objects, from git's own listing
 *   text              each new file version up to `TEXT_LIMIT`, newest commits first, up to `TEXT_FILES` of them
 *
 * Git does the searching, and a match is reduced to a hash at once, so no secret is kept, sent or logged.
 */

/** GitHub refuses a file above this. */
const FILE_LIMIT = 100 * 1024 * 1024
const TEXT_LIMIT = 1024 * 1024
const TEXT_FILES = 20_000
/** Findings listed; the rest are counted. */
const LISTED = 100
const NAMES_BYTES = 64 * 1024 * 1024
// Room for object ids on a command line, which Windows caps at 32,767 characters.
const BATCH = 400

const EXAMPLE = /(^|[._-])(example|sample|template|dist|defaults?)([._-]|$)/i
const ENVIRONMENT = /^\.env(\..+)?$|^\.envrc$|.\.env$/i
const PRIVATE_KEY = /^id_(rsa|dsa|ecdsa|ed25519)(_sk)?$|\.(pem|p12|pfx|jks|keystore|ppk|kdbx)$/i
const CREDENTIALS =
  /^(\.netrc|_netrc|\.pypirc|\.git-credentials|\.htpasswd|\.dockercfg|credentials(\.json)?|client_secret.*\.json|service[-_]account.*\.json|secrets?\.(ya?ml|json|toml|ini)|.+\.tfstate(\.backup)?)$/i

/** What a file's name says it holds, or none. */
export const kindOf = (file: string): Publishing.Secret["kind"] | undefined => {
  const name = file.slice(file.lastIndexOf("/") + 1)
  if (EXAMPLE.test(name)) return undefined
  if (ENVIRONMENT.test(name)) return "environment"
  if (PRIVATE_KEY.test(name)) return "private_key"
  if (CREDENTIALS.test(name)) return "credentials"
  return undefined
}

const PRIVATE_KEY_TEXT = "-----BEGIN [A-Z ]*PRIVATE KEY"
// POSIX extended patterns, for `git grep` on every platform. Only formats with a fixed prefix: a looser match would
// find something in every project, and teach people to click past it.
const TOKENS = [
  "gh[pousr]_[A-Za-z0-9]{36,}",
  "github_pat_[A-Za-z0-9_]{50,}",
  "glpat-[A-Za-z0-9_-]{20,}",
  "sk-ant-[A-Za-z0-9_-]{20,}",
  "sk-(proj-|or-v1-)?[A-Za-z0-9]{32,}",
  "[sr]k_live_[A-Za-z0-9]{20,}",
  "xox[abprs]-[A-Za-z0-9-]{20,}",
  "(AKIA|ASIA)[0-9A-Z]{16}",
  "AIza[A-Za-z0-9_-]{35}",
  "hf_[A-Za-z0-9]{34}",
  "npm_[A-Za-z0-9]{36}",
  "pypi-AgEI[A-Za-z0-9_-]{50,}",
  "olp_[A-Za-z0-9]{30,}",
]

type Finding = Publishing.Secret & { readonly key: string }

export interface Inspection {
  readonly check: Publishing.Check
  readonly head: string
  readonly branch: string
  /** Names every secret found, to accept them all. */
  readonly keys: readonly string[]
}

const hash = (...parts: readonly string[]) => createHash("sha256").update(parts.join("\0")).digest("hex")

export const make = (git: PublishingGit.Git, runStream: AppProcess.Interface["runStream"]) => {
  // Replacement objects stand in for others locally only; a push sends the originals.
  const env = { GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1" }
  const names = (args: readonly string[]) =>
    git.git(args, { env, timeout: "20 seconds", maxOutputBytes: NAMES_BYTES }).pipe(
      Effect.map((result) => ({
        // The last name can be cut short.
        names: result.text.split("\0").slice(0, -1),
        complete: result.exitCode === 0 && !result.truncated,
      })),
      Effect.orElseSucceed(() => ({ names: [] as string[], complete: false })),
    )

  return Effect.fn("PublishingInspect.run")(function* (input: {
    readonly head: string
    readonly branch: string
    /** The remote whose commits are already uploaded. Without it, everything is new. */
    readonly remote?: string
    readonly accepted: readonly string[]
  }) {
    const range = [input.head, ...(input.remote === undefined ? [] : ["--not", `--remotes=${input.remote}`])]

    const objects = {
      bytes: 0,
      large: [] as { id: string; path: string; bytes: number }[],
      text: new Map<string, string>(),
      skipped: 0,
    }
    const listing = runStream(
      git
        .command(["rev-list", "--objects", ...range, "--"], env)
        .pipe(
          ChildProcess.pipeTo(
            git.command(
              ["cat-file", "--batch-check=%(objecttype) %(objectname) %(objectsize) %(objectsize:disk) %(rest)"],
              env,
            ),
          ),
        ),
      { okExitCodes: [0], maxErrorBytes: 64 * 1024 },
    ).pipe(
      Stream.runForEach((line) =>
        Effect.sync(() => {
          const match = /^(\w+) ([0-9a-f]+) (\d+) (\d+) ?(.*)$/.exec(line)
          if (match === null) {
            objects.skipped++
            return
          }
          const [, type, id, size, disk, file] = match
          objects.bytes += Number(disk)
          if (type !== "blob") return
          if (Number(size) > FILE_LIMIT) objects.large.push({ id: id!, path: file!, bytes: Number(size) })
          if (Number(size) === 0 || Number(size) > TEXT_LIMIT) return
          if (objects.text.size >= TEXT_FILES) {
            objects.skipped++
            return
          }
          objects.text.set(id!, file!)
        }),
      ),
      Effect.timeout("30 seconds"),
      Effect.match({ onFailure: () => false, onSuccess: () => true }),
    )

    const [commits, listed, changed, tracked] = yield* Effect.all(
      [
        git.git(["rev-list", "--count", ...range, "--"], { env }).pipe(
          Effect.map((result) => (result.exitCode === 0 ? Number(result.text.trim()) : undefined)),
          Effect.orElseSucceed(() => undefined),
        ),
        listing,
        // Every name a commit gave a file. The object listing names a file only once, however many share its text.
        names([
          "log",
          "--no-renames",
          "--diff-filter=d",
          "-c",
          "--root",
          "--name-only",
          "--format=",
          "-z",
          ...range,
          "--",
        ]),
        names(["ls-tree", "-r", "-z", "--full-tree", input.head]),
      ],
      { concurrency: "unbounded" },
    )
    // Each entry is `mode type id<tab>path`.
    const entries = tracked.names.map((entry) => ({
      id: entry.slice(0, entry.indexOf("\t")).split(" ")[2]!,
      path: entry.slice(entry.indexOf("\t") + 1),
    }))
    const current = new Set(entries.map((entry) => entry.path))
    const versions = new Set(entries.map((entry) => entry.id))
    const files = new Set([...changed.names, ...(input.remote === undefined ? current : [])])

    const found = new Map<string, Finding>()
    for (const file of files) {
      const kind = kindOf(file)
      if (kind !== undefined)
        found.set(`name:${file}`, { key: `name:${file}`, path: file, kind, current: current.has(file) })
    }

    const ids = [...objects.text.keys()]
    const search = (pattern: readonly string[], kind: Publishing.Secret["kind"]) =>
      Effect.forEach(
        Array.from({ length: Math.ceil(ids.length / BATCH) }, (_, index) =>
          ids.slice(index * BATCH, (index + 1) * BATCH),
        ),
        (batch) =>
          git
            .git(["grep", "-I", "-o", "-z", "-E", ...pattern.flatMap((item) => ["-e", item]), ...batch], {
              env,
              timeout: "20 seconds",
            })
            .pipe(
              Effect.filterOrFail((result) => result.exitCode <= 1 && !result.truncated),
              Effect.map((result) => {
                for (const line of result.text.split("\n")) {
                  const [id, match] = line.split("\0")
                  const file = objects.text.get(id!)
                  if (match === undefined || file === undefined) continue
                  // Private keys start alike, so the file tells them apart.
                  const key = `text:${hash(match, kind === "private_key" ? id! : "")}:${file}`
                  if (found.get(key)?.current !== true)
                    found.set(key, { key, path: file, kind, current: versions.has(id!) })
                }
              }),
            ),
        { discard: true, concurrency: 4 },
      )
    const searched = yield* Effect.all([search(TOKENS, "token"), search([PRIVATE_KEY_TEXT], "private_key")], {
      concurrency: "unbounded",
    }).pipe(Effect.timeout("30 seconds"), Effect.match({ onFailure: () => false, onSuccess: () => true }))

    const accepted = new Set(input.accepted)
    const fresh = [...found.values()].filter((item) => !accepted.has(item.key))
    // One line per file and kind, however many tokens it holds.
    const secrets = [
      ...new Map(
        fresh
          .toSorted((a, b) => Number(a.current) - Number(b.current))
          .map((item) => [`${item.kind}:${item.path}`, item]),
      ).values(),
    ]
      .toSorted((a, b) => Number(b.current) - Number(a.current) || a.path.localeCompare(b.path))
      .map(({ key: _, ...item }) => item)
    const large = objects.large.map(({ id, ...item }) => ({ ...item, current: versions.has(id) }))
    const complete =
      commits !== undefined && listed && searched && objects.skipped === 0 && changed.complete && tracked.complete
    const keys = fresh.map((item) => item.key).toSorted()

    return {
      head: input.head,
      branch: input.branch,
      keys,
      check: {
        fingerprint: hash(
          input.head,
          input.branch,
          input.remote ?? "",
          String(complete),
          JSON.stringify(large),
          ...keys,
        ),
        commits: commits ?? 0,
        files: files.size,
        bytes: objects.bytes,
        large: large.slice(0, LISTED),
        secrets: secrets.slice(0, LISTED),
        more: Math.max(0, large.length - LISTED) + Math.max(0, secrets.length - LISTED),
        complete,
      },
    } satisfies Inspection
  })
}
export type Inspect = ReturnType<typeof make>
