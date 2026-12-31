export * as PublishingGitHub from "./github.js"

import type { Publishing } from "@opencode/schema/publishing"
import type { AppProcess } from "@opencode/util/process"
import { Effect, Option, Schema } from "effect"
import { ChildProcess } from "effect/process"
import { which } from "../util/which.js"

/**
 * GitHub through the person's own `gh`. `gh` keeps the sign-in; no token passes through here. What `gh` prints on
 * failure is only matched, never shown or logged.
 */

const HOST = "github.com"
export const SIGN_IN = "gh auth login"

/** Why GitHub was not asked, or said no. `status` is its HTTP answer, when there was one. */
export type Failure = { readonly result: Publishing.Result; readonly status?: number; readonly taken?: boolean }

const Viewer = Schema.fromJsonString(
  Schema.Struct({
    data: Schema.Struct({
      viewer: Schema.Struct({
        login: Schema.String,
        // Null when the sign-in may not list organizations.
        organizations: Schema.NullOr(
          Schema.Struct({
            nodes: Schema.Array(
              Schema.NullOr(Schema.Struct({ login: Schema.String, viewerCanCreateRepositories: Schema.Boolean })),
            ),
          }),
        ),
      }),
    }),
  }),
)
const Repository = Schema.fromJsonString(Schema.Struct({ private: Schema.Boolean }))

const QUERY = `query{viewer{login organizations(first:100){nodes{login viewerCanCreateRepositories}}}}`

export const NAME = /^[A-Za-z0-9._-]{1,100}$/
/** Why GitHub would refuse a repository name, or change it, or none. */
export const refuseName = (name: string) =>
  !NAME.test(name) || /^\.+$/.test(name) || /\.(git|wiki)$/i.test(name)
    ? "Use up to 100 letters, digits, dots, hyphens and underscores, and do not end the name with .git or .wiki."
    : undefined

/** The nearest name GitHub takes. */
export const suggestName = (folder: string) => {
  const name = folder
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 100)
  return name === "" || refuseName(name) !== undefined ? "project" : name
}

export const url = (repository: { readonly owner: string; readonly name: string }) =>
  `https://${HOST}/${repository.owner}/${repository.name}`

/** The repository a git remote's address names, or none when it is not on GitHub. Drops any credentials in it. */
export const parse = (remote: string) => {
  const match =
    /^(?:https?:\/\/|ssh:\/\/|git:\/\/)(?:[^/@]*@)?(?:www\.|ssh\.)?github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(
      remote,
    ) ?? /^(?:[^/@:]*@)?github\.com:\/?([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(remote)
  return match === null ? undefined : { owner: match[1]!, name: match[2]! }
}

export const same = (
  a: { readonly owner: string; readonly name: string },
  b: { readonly owner: string; readonly name: string },
) => a.owner.toLowerCase() === b.owner.toLowerCase() && a.name.toLowerCase() === b.name.toLowerCase()

export const make = (run: AppProcess.Interface["run"], cwd: string) => {
  const api = Effect.fnUntraced(function* (args: readonly string[]) {
    const program = which("gh")
    if (program === null) return yield* Effect.fail<Failure>({ result: "missing" })
    const result = yield* run(
      ChildProcess.make(program, ["api", "--hostname", HOST, ...args], {
        cwd,
        stdin: "ignore",
        extendEnv: true,
        env: { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_DEBUG: undefined, NO_COLOR: "1" },
      }),
      { timeout: "15 seconds", maxOutputBytes: 1024 * 1024, maxErrorBytes: 64 * 1024 },
    ).pipe(Effect.mapError((): Failure => ({ result: "unreachable" })))
    const status = /\(HTTP (\d{3})\)/.exec(result.stderr.toString("utf8"))?.[1]
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.toString("utf8"),
      status: status === undefined ? undefined : Number(status),
    }
  })

  const failure = (answer: {
    readonly exitCode: number
    readonly stdout: string
    readonly status?: number
  }): Failure => {
    // `gh` exits with 4 when there is no sign-in at all.
    if (answer.exitCode === 4 || answer.status === 401) return { result: "signed_out" }
    if (answer.status === undefined) return { result: "unreachable" }
    return { result: "refused", status: answer.status, taken: /already exists/i.test(answer.stdout) }
  }

  const repository = (args: readonly string[]) =>
    api(args).pipe(
      Effect.flatMap((answer) => {
        if (answer.exitCode !== 0) return Effect.fail(failure(answer))
        const decoded = Schema.decodeUnknownOption(Repository)(answer.stdout)
        if (Option.isNone(decoded)) return Effect.fail<Failure>({ result: "failed" })
        return Effect.succeed({ private: decoded.value.private })
      }),
    )

  return {
    account: api(["graphql", "-f", `query=${QUERY}`]).pipe(
      Effect.flatMap((answer) => {
        // GitHub can answer in part and still exit with an error, for a sign-in without access to organizations.
        const decoded = Schema.decodeUnknownOption(Viewer)(answer.stdout)
        if (Option.isNone(decoded)) return Effect.fail(failure(answer))
        const viewer = decoded.value.data.viewer
        return Effect.succeed({
          login: viewer.login,
          owners: [
            { login: viewer.login, kind: "person" as const },
            ...(viewer.organizations?.nodes ?? []).flatMap((node) =>
              node?.viewerCanCreateRepositories === true ? [{ login: node.login, kind: "organization" as const }] : [],
            ),
          ],
        })
      }),
    ),
    repository: (input: { readonly owner: string; readonly name: string }) =>
      repository([`repos/${input.owner}/${input.name}`]),
    /** Creates a private, empty repository. The answer says whether GitHub made it private. */
    create: (owner: Publishing.Owner, name: string) =>
      repository([
        "--method",
        "POST",
        owner.kind === "person" ? "user/repos" : `orgs/${owner.login}/repos`,
        "-f",
        `name=${name}`,
        "-F",
        "private=true",
        "-F",
        "auto_init=false",
      ]),
  }
}
export type GitHub = ReturnType<typeof make>
