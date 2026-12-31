export * as OverleafGit from "./git.js"

import type { Overleaf } from "@opencode/schema/overleaf"
import { FSUtil } from "@opencode/util/fs-util"
import type { AppProcess } from "@opencode/util/process"
import { Effect } from "effect"
import { ChildProcess } from "effect/process"
import path from "path"
import { gitExecutable } from "../util/git-executable.js"
import { OverleafNames } from "./names.js"
import type { OverleafPlan } from "./plan.js"
import { OverleafProblem } from "./problem.js"

/**
 * A private copy of one Overleaf project's history. It has no working files: names from Overleaf reach the disk only
 * through `OverleafFolder`, which checks them. File content goes through unchanged, without the user's line-ending or
 * filter settings.
 */

/** Where Overleaf's Git integration is. Only tests change it, to a local folder or server. */
export const service = { base: "https://git.overleaf.com" }

export const MAX_FILE = 50 * 1024 * 1024
const NO_ID = "0".repeat(40)
const REF = "refs/overleaf/head"
const AUTHOR = "Research assistant"
const EMAIL = "research-assistant@localhost"

// Settings of the user's Git installation that it may need to run at all. Any other GIT_ variable, such as GIT_DIR in
// a server started from a hook, would point these commands somewhere else.
const KEPT_ENV = new Set([
  "GIT_EXEC_PATH",
  "GIT_SSL_CAINFO",
  "GIT_SSL_CAPATH",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_GLOBAL",
])

/**
 * Git runs this to ask for the password. It answers for Overleaf alone: a proxy, or an address the user's Git settings
 * rewrite, gets nothing. Git for Windows runs it with the shell it comes with.
 */
export const ASKPASS = `#!/bin/sh
case "$1" in
*"'$OVERLEAF_GIT_ORIGIN'"* | *"'$OVERLEAF_GIT_ORIGIN/"*) printf '%s\\n' "$OVERLEAF_GIT_TOKEN" ;;
*) exit 1 ;;
esac
`

export interface Head {
  readonly branch: string
  /** Left out while the project has no commit. */
  readonly commit?: string
}

export interface Tree extends OverleafPlan.Side {
  readonly commit?: string
}

interface Options {
  /** The bare repository. */
  readonly clone: string
  readonly askpass: string
  readonly token: string
  readonly id: string
}

export const make = (fs: FSUtil.Interface, processes: AppProcess.Interface, options: Options) => {
  const url = `${service.base}/${options.id}`

  const run = Effect.fnUntraced(function* (
    args: readonly string[],
    input: {
      readonly stdin?: string | Uint8Array
      readonly env?: Record<string, string>
      readonly remote?: boolean
    } = {},
  ) {
    const command = ChildProcess.make(
      gitExecutable(),
      [`--git-dir=${options.clone}`, ...settings(path.join(options.clone, "no-hooks")), ...args],
      {
        cwd: path.dirname(options.clone),
        stdin: "ignore",
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name) || KEPT_ENV.has(name.toUpperCase())),
          ),
          LC_ALL: "C",
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
          GIT_ALLOW_PROTOCOL: new URL(service.base).protocol.slice(0, -1),
          ...input.env,
          // Only the commands that talk to Overleaf hold the token.
          ...(input.remote ? credentials(options) : {}),
        },
      },
    )
    return yield* processes
      .run(command, { maxErrorBytes: 64 * 1024, ...(input.stdin === undefined ? {} : { stdin: input.stdin }) })
      .pipe(
        // The error names the command, whose arguments hold no token, but nothing a person can use.
        Effect.mapError((error) =>
          OverleafProblem.failure(/ENOENT|NotFound/.test(String(error.cause)) ? "git" : "failed"),
        ),
      )
  })

  const local = (args: readonly string[], input?: Parameters<typeof run>[1]) =>
    run(args, input).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0 ? Effect.succeed(result.stdout) : Effect.fail(OverleafProblem.failure("failed")),
      ),
    )
  const text = (args: readonly string[], input?: Parameters<typeof run>[1]) =>
    local(args, input).pipe(Effect.map((output) => output.toString("utf8").trim()))
  const remote = (args: readonly string[]) =>
    run(args, { remote: true }).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.toString("utf8"))
          : Effect.fail(OverleafProblem.failure(classify(result.stderr.toString("utf8")))),
      ),
    )

  const prepare = Effect.gen(function* () {
    if (yield* fs.isFile(path.join(options.clone, "HEAD"))) return
    yield* fs.remove(options.clone, { recursive: true, force: true })
    yield* fs.ensureDir(path.dirname(options.clone))
    yield* text(["init", "--quiet", "--bare", "--template="])
  }).pipe(
    Effect.catchIf(
      (error) => error._tag !== "OverleafFailure",
      () => Effect.fail(OverleafProblem.failure("failed")),
    ),
  )

  const head = Effect.gen(function* () {
    yield* prepare
    return parseHead(yield* remote(["ls-remote", "--symref", url, "HEAD", "refs/heads/*"]))
  })

  const fetch = Effect.fnUntraced(function* (at: Head) {
    if (at.commit === undefined) return undefined
    const have = yield* run(["rev-parse", "--verify", "--quiet", REF])
    if (have.stdout.toString("utf8").trim() === at.commit) return at.commit
    yield* remote([
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      url,
      // The private copy follows Overleaf even if its history was rewritten. Nothing is ever forced onto Overleaf.
      `+refs/heads/${at.branch}:${REF}`,
    ])
    return yield* text(["rev-parse", "--verify", REF])
  })

  const tree = Effect.fnUntraced(function* (commit: string | undefined) {
    if (commit === undefined) return { files: new Map(), skipped: [] } satisfies Tree
    const listing = (yield* local(["ls-tree", "-r", "-z", "--long", commit])).toString("utf8")
    const entries = listing.split("\0").flatMap((line) => {
      const match = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t([^]*)$/.exec(line)
      if (!match) return []
      const name = match[4]!
      const reason =
        OverleafNames.skip(name) ??
        (!match[1]!.startsWith("100") ? "link" : Number(match[3]) > MAX_FILE ? "large" : undefined)
      return [{ path: name, id: match[2]!, reason }]
    })
    const skipped = entries.flatMap((entry): Overleaf.Skipped[] =>
      entry.reason === undefined ? [] : [{ path: entry.path, reason: entry.reason }],
    )
    return {
      commit,
      files: new Map(entries.flatMap((entry) => (entry.reason === undefined ? [[entry.path, entry.id] as const] : []))),
      skipped: skipped
        .filter(
          // One line for a hidden folder, as in the paper's own folder.
          (entry, index) =>
            entry.reason !== "hidden" || skipped.findIndex((other) => top(other) === top(entry)) === index,
        )
        .map((entry) => ({ path: top(entry), reason: entry.reason })),
    } satisfies Tree
  })

  return {
    head,
    /** Overleaf's files as of `at`, fetched if they are not here yet. */
    files: (at: Head) => fetch(at).pipe(Effect.flatMap(tree)),
    read: (id: string) => local(["cat-file", "blob", id]),
    /** Keeps content here for the next `push`, and answers with its id. */
    store: (bytes: Uint8Array) => text(["hash-object", "-w", "--no-filters", "--stdin"], { stdin: bytes }),
    /**
     * Puts changes on top of `parent`. Entries the sync leaves alone stay in Overleaf's project untouched. Answers false
     * when Overleaf has moved on from `parent`, so nothing was pushed and the caller compares again.
     */
    push: Effect.fnUntraced(function* (
      at: Head,
      parent: string | undefined,
      changes: readonly { readonly path: string; readonly id?: string }[],
    ) {
      const index = path.join(options.clone, "sync-index")
      yield* fs.remove(index, { force: true }).pipe(Effect.mapError(() => OverleafProblem.failure("failed")))
      const env = { GIT_INDEX_FILE: index }
      const modes = new Map<string, string>()
      if (parent !== undefined) {
        yield* text(["read-tree", parent], { env })
        for (const line of (yield* local(["ls-tree", "-r", "-z", parent])).toString("utf8").split("\0")) {
          const tab = line.indexOf("\t")
          if (tab > 0) modes.set(line.slice(tab + 1), line.slice(0, 6))
        }
      }
      yield* text(["update-index", "-z", "--index-info"], {
        env,
        // Deletions first, so a file can take the place of a folder that is going.
        stdin: changes
          .toSorted((a, b) => Number(a.id !== undefined) - Number(b.id !== undefined))
          .map((change) =>
            change.id === undefined
              ? `0 ${NO_ID}\t${change.path}\0`
              : `${modes.get(change.path) ?? "100644"} ${change.id}\t${change.path}\0`,
          )
          .join(""),
      })
      const commit = yield* text(
        [
          "commit-tree",
          yield* text(["write-tree"], { env }),
          ...(parent === undefined ? [] : ["-p", parent]),
          "-m",
          "Sync paper",
        ],
        {
          env: {
            GIT_AUTHOR_NAME: AUTHOR,
            GIT_AUTHOR_EMAIL: EMAIL,
            GIT_COMMITTER_NAME: AUTHOR,
            GIT_COMMITTER_EMAIL: EMAIL,
          },
        },
      )
      return yield* remote([
        "push",
        "--quiet",
        "--no-verify",
        "--no-signed",
        "--no-follow-tags",
        "--recurse-submodules=no",
        url,
        `${commit}:refs/heads/${at.branch}`,
      ]).pipe(
        Effect.andThen(text(["update-ref", REF, commit])),
        Effect.as(true),
        Effect.catchIf(
          (error) => error.kind === "failed",
          (error) =>
            // A refused push and one that lost a race look alike, and the wording is the server's own.
            head.pipe(
              Effect.flatMap((now) =>
                now.commit === parent
                  ? Effect.fail(
                      OverleafProblem.failure(
                        error.kind,
                        "Overleaf did not accept the changes. A file may be too large, or have a name Overleaf does not allow.",
                      ),
                    )
                  : Effect.succeed(false),
              ),
            ),
        ),
      )
    }),
  }
}
export type Clone = ReturnType<typeof make>

const settings = (hooks: string) =>
  [
    // Empties the list of helpers, so the token is not saved in the user's keychain or files.
    "credential.helper=",
    "credential.username=git",
    "credential.useHttpPath=false",
    "http.sslVerify=true",
    "http.followRedirects=false",
    "http.lowSpeedLimit=1",
    "http.lowSpeedTime=30",
    `core.hooksPath=${hooks}`,
    "core.longpaths=true",
    // Names are checked before they reach the disk; here they must not stop a push that leaves them alone.
    "core.protectNTFS=false",
    "core.protectHFS=false",
    "core.ignorecase=false",
    "core.sparseCheckout=false",
    "push.pushOption=",
    // Nothing runs on after a sync ends.
    "gc.auto=0",
    "maintenance.auto=false",
  ].flatMap((setting) => ["-c", setting])

function credentials(options: Options) {
  const origin = new URL(service.base)
  return {
    GIT_ASKPASS: options.askpass,
    OVERLEAF_GIT_ORIGIN: `${origin.protocol}//git@${origin.host}`,
    OVERLEAF_GIT_TOKEN: options.token,
  }
}

const top = (entry: Overleaf.Skipped) => {
  if (entry.reason !== "hidden") return entry.path
  const parts = entry.path.split("/")
  return parts.slice(0, parts.findIndex((part) => part.startsWith(".")) + 1).join("/")
}

/** What went wrong, from what Git printed in plain English (`LC_ALL=C`). */
export function classify(stderr: string): "token" | "access" | "offline" | "failed" {
  if (/authentication failed|could not read (username|password)|returned error: 401|invalid credentials/i.test(stderr))
    return "token"
  if (/returned error: (403|404)|repository .*not found|access denied|forbidden|not have access/i.test(stderr))
    return "access"
  if (
    /could not resolve|failed to connect|couldn't connect|timed out|connection (was )?(reset|refused|closed)|network is unreachable|operation too slow|ssl|tls|proxy|unable to access/i.test(
      stderr,
    )
  )
    return "offline"
  return "failed"
}

export function parseHead(listing: string): Head {
  const lines = listing.split("\n")
  const refs = new Map(
    lines.flatMap((line) => {
      const match = /^([0-9a-f]{40})\t(\S+)$/.exec(line)
      return match ? [[match[2]!, match[1]!] as const] : []
    }),
  )
  const named = lines.flatMap((line) => /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line)?.[1] ?? [])[0]
  // A server too old to name its main branch: the one HEAD is at.
  const branch =
    named ??
    ["master", "main"].find((name) => refs.has(`refs/heads/${name}`)) ??
    [...refs.keys()]
      .find((name) => name !== "HEAD" && refs.get(name) === refs.get("HEAD"))
      ?.slice("refs/heads/".length) ??
    "master"
  const commit = refs.get(`refs/heads/${branch}`)
  return { branch, ...(commit === undefined ? {} : { commit }) }
}
