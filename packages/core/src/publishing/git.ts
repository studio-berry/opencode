export * as PublishingGit from "./git.js"

import type { Publishing } from "@opencode/schema/publishing"
import type { FSUtil } from "@opencode/util/fs-util"
import type { AppProcess } from "@opencode/util/process"
import { type Duration, Effect } from "effect"
import { ChildProcess } from "effect/process"
import path from "path"
import { gitExecutable } from "../util/git-executable.js"
import { which } from "../util/which.js"
import { PublishingGitHub } from "./github.js"

/** The git side of publishing: what the project's repository looks like, and the upload itself. */

export interface Options {
  readonly timeout?: Duration.Input
  readonly maxOutputBytes?: number
  readonly env?: Record<string, string>
}

export interface Remote {
  readonly name: string
  readonly github?: { readonly owner: string; readonly name: string }
}

export interface Facts {
  /** The git folder every worktree of this clone shares. Names the clone in the store. */
  readonly key: string
  /** The commit checked out. Left out before the first one. */
  readonly head?: string
  readonly branch?: string
  readonly remotes: readonly Remote[]
}

// Nobody is there to answer a prompt. Messages stay in English, for `push` to read, without changing the locale that
// the project's hooks run in.
const ENV = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
  LANGUAGE: "en",
}

const REMOTE_NAME = "github"

export const tracking = (remote: string, branch: string) => `refs/remotes/${remote}/${branch}`

export const make = (run: AppProcess.Interface["run"], fs: FSUtil.Interface, cwd: string) => {
  const command = (args: readonly string[], env?: Record<string, string>) =>
    ChildProcess.make(gitExecutable(), args, { cwd, stdin: "ignore", extendEnv: true, env: { ...ENV, ...env } })
  const git = (args: readonly string[], options?: Options) =>
    run(command(args, options?.env), {
      timeout: options?.timeout ?? "15 seconds",
      maxOutputBytes: options?.maxOutputBytes ?? 1024 * 1024,
      maxErrorBytes: 64 * 1024,
    }).pipe(
      Effect.map((result) => ({
        exitCode: result.exitCode,
        text: result.stdout.toString("utf8"),
        errors: result.stderr.toString("utf8"),
        truncated: result.stdoutTruncated,
      })),
      // The error names the command and what git printed, which can hold an address with credentials.
      Effect.mapError((error) =>
        String(error.cause).includes("Timed out") ? ("timeout" as const) : ("failed" as const),
      ),
    )
  const line = (args: readonly string[]) =>
    git(args).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.text.trim() || undefined : undefined)),
      Effect.orElseSucceed(() => undefined),
    )

  const remotes = git(["config", "-z", "--get-regexp", "^remote\\..*\\.(push)?url$"]).pipe(
    Effect.map((result) => {
      const addresses = new Map<string, string[]>()
      for (const item of result.text.split("\0")) {
        const match = /^remote\.([^\n]*)\.(?:push)?url\n([^]*)$/i.exec(item)
        if (match) addresses.set(match[1]!, [...(addresses.get(match[1]!) ?? []), match[2]!])
      }
      return [...addresses].map(([name, urls]): Remote => {
        // Git pushes to every address a remote has, so it counts as GitHub's only when all lead to one repository.
        const [first, ...others] = urls.map(PublishingGitHub.parse)
        const one = first !== undefined && others.every((other) => other && PublishingGitHub.same(other, first))
        return { name, ...(one ? { github: first } : {}) }
      })
    }),
    Effect.orElseSucceed(() => [] as Remote[]),
  )

  return {
    git,
    command,

    /** None when the folder is not in a git repository with files. */
    facts: Effect.gen(function* () {
      const [common, head, branch, found] = yield* Effect.all(
        [
          line(["rev-parse", "--show-toplevel", "--git-common-dir"]),
          line(["rev-parse", "--quiet", "--verify", "HEAD^{commit}"]),
          line(["symbolic-ref", "--quiet", "--short", "HEAD"]),
          remotes,
        ],
        { concurrency: "unbounded" },
      )
      const directory = common?.split(/\r?\n/)[1]
      if (directory === undefined) return undefined
      return {
        key: yield* fs.resolve(path.resolve(cwd, directory)),
        head,
        branch,
        remotes: found,
      } satisfies Facts
    }),

    commit: (ref: string) => line(["rev-parse", "--quiet", "--verify", `${ref}^{commit}`]),

    /** Commits only here and only on GitHub, as of the last contact. None before the first one. */
    distance: (remote: string, branch: string) =>
      line(["rev-list", "--left-right", "--count", `${tracking(remote, branch)}...HEAD`]).pipe(
        Effect.map((text) => {
          const [behind, ahead] = (text ?? "").split(/\s+/).map(Number)
          return ahead === undefined || behind === undefined ? undefined : { ahead, behind }
        }),
      ),

    /** The name of a remote for `repository`: the one there is, else a free one. */
    remoteFor: (repository: { readonly owner: string; readonly name: string }, current: readonly Remote[]) => {
      const existing = current.find((item) => item.github && PublishingGitHub.same(item.github, repository))
      if (existing) return { name: existing.name, exists: true }
      const taken = new Set(current.map((item) => item.name.toLowerCase()))
      // Not `origin`: the project's id comes from that remote, so a new one would part its chats from its settings.
      const names = [
        REMOTE_NAME,
        ...Array.from({ length: current.length + 1 }, (_, index) => `${REMOTE_NAME}-${index + 2}`),
      ]
      return { name: names.find((name) => !taken.has(name))!, exists: false }
    },

    addRemote: (name: string, repository: { readonly owner: string; readonly name: string }) =>
      git(["remote", "add", name, `${PublishingGitHub.url(repository)}.git`]).pipe(
        Effect.map((result) => result.exitCode === 0),
        Effect.orElseSucceed(() => false),
      ),

    /**
     * Uploads one commit, so nothing committed after the check goes with it. Never forced: a branch that moved on
     * GitHub makes it fail.
     */
    push: Effect.fnUntraced(function* (input: {
      readonly remote: string
      readonly branch: string
      readonly head: string
      readonly timeout: Duration.Input
    }) {
      const program = which("gh")
      const helper = program?.replaceAll("\\", "/").replaceAll("'", "'\\''")
      return yield* git(
        [
          // The empty entry drops every other helper for GitHub, so the upload runs as the account the person was shown.
          ...(helper === undefined
            ? []
            : [
                "-c",
                "credential.https://github.com.helper=",
                "-c",
                `credential.https://github.com.helper=!'${helper}' auth git-credential`,
              ]),
          "push",
          "--porcelain",
          // Only the checked commit goes: no tags, and no other repository.
          "--no-follow-tags",
          "--recurse-submodules=no",
          input.remote,
          `${input.head}:refs/heads/${input.branch}`,
        ],
        { timeout: input.timeout },
      ).pipe(
        Effect.map((result) => (result.exitCode === 0 ? ("done" as const) : reason(result.text, result.errors))),
        Effect.catch((error) => Effect.succeed<Publishing.Result>(error)),
      )
    }),
  }
}
export type Git = ReturnType<typeof make>

function reason(output: string, errors: string): Publishing.Result {
  const refused = output.split("\n").find((item) => item.startsWith("!"))
  if (refused?.includes("[remote rejected]")) return "refused"
  if (refused?.includes("[rejected]")) return "behind"
  if (/authentication failed|could not read (username|password)|permission denied|error: 40[13]/i.test(errors))
    return "signed_out"
  if (/could not resolve host|unable to access|could not connect|connection (timed out|refused|reset)/i.test(errors))
    return "unreachable"
  // A hook that says no leaves only git's last line; every other failure is `fatal` or names the branch.
  if (refused === undefined && !/^fatal:/m.test(errors) && /failed to push some refs/.test(errors)) return "hook"
  return "failed"
}
