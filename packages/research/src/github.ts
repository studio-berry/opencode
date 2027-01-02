export * as GitHub from "./github.js"

import type { Store } from "@opencode/research-store"
import { Option, Schema } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { AnswerFiles } from "./answer-files.js"

/**
 * Publishes the record to a GitHub repository, and checks the record against what was published there.
 *
 * GitHub is the outside witness the record cannot be for itself. `verify` cannot see that the newest commits were
 * removed, or that the whole record was written again; a head digest already pushed to GitHub shows both.
 *
 * The files go over git, the rest over GitHub's REST API: https://docs.github.com/en/rest/repos/repos
 */

/** Where GitHub answers. Tests put a local server and a directory of bare repositories here. */
export interface Host {
  readonly api: string
  readonly git: string
}

export interface Access {
  readonly token: string
  readonly host?: Host
  readonly signal?: AbortSignal
}

export interface Repository {
  readonly owner: string
  readonly name: string
}

/** A head as GitHub holds it: the outside pin that `Store.Reader.digestAt` is compared with. */
export interface Head {
  readonly headSeq: number
  readonly headDigest: string
}

export interface Published extends Head {
  readonly repository: string
  readonly url: string
  readonly private: boolean
  /** Whether this publish made the repository. */
  readonly created: boolean
  /** Whether there was anything new to push. */
  readonly changed: boolean
  /** The git commit that holds the head. */
  readonly commit: string
}

const HOST: Host = { api: "https://api.github.com", git: "https://github.com" }
const API_VERSION = "2026-03-10"
/** GitHub refuses a push that holds a larger file. */
const MAX_FILE_BYTES = 100 * 1024 * 1024

const Info = Schema.Struct({
  full_name: Schema.String,
  html_url: Schema.String,
  private: Schema.Boolean,
  default_branch: Schema.String,
})
type Info = typeof Info.Type
const User = Schema.Struct({ login: Schema.String })
const HashAlgorithm = Schema.Struct({ hash_algorithm: Schema.String })
const Manifest = Schema.Struct({ headSeq: Schema.Number, headDigest: Schema.String })
const Failure = Schema.Struct({
  message: Schema.String,
  errors: Schema.optional(Schema.Array(Schema.Struct({ message: Schema.optional(Schema.String) }))),
})

/** The repository `text` names: `owner/repo`, or its github.com address. */
export function parse(text: string): Repository {
  const [, owner, name] =
    /^(?:https:\/\/github\.com\/|git@github\.com:)?([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(text.trim()) ?? []
  if (owner === undefined || name === undefined || name === "." || name === "..")
    throw new Error(`${text} is not a GitHub repository; name one as owner/repo`)
  return { owner, name }
}

/** The sign-in the terminal has: `GH_TOKEN` or `GITHUB_TOKEN`, in the GitHub CLI's order, else the GitHub CLI's own. */
export async function signIn() {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN
  if (token) return token
  const missing = "sign in to GitHub first: run gh auth login, or set GH_TOKEN"
  if (Bun.which("gh") === null) throw new Error(missing)
  const asked = await run(["gh", "auth", "token", "--hostname", "github.com"], {})
  if (asked.code !== 0 || asked.stdout === "") throw new Error(missing)
  return asked.stdout
}

/**
 * Pushes the record, as `research export` writes it, to `repository`, in one git commit that names the record's head.
 * A repository that does not exist is created: SHA-256, and private unless `public` is set. One that exists must be
 * SHA-256, hold nothing or an earlier publish of this record, and, when it is public, be named with `public`.
 *
 * Never forces a push, and never changes a repository's visibility. The export is built in a temporary directory, so
 * no copy stays behind and any machine that has the record can publish it.
 */
export async function publish(
  input: Access & { readonly reader: Store.Reader; readonly repository: Repository; readonly public?: boolean },
): Promise<Published> {
  if (input.reader.head() === undefined) throw new Error("the record is empty, so there is nothing to publish")
  const found = await find(input, input.repository)
  if (found !== undefined && !found.private && input.public !== true)
    throw new Error(
      `${found.full_name} is public, and the record holds the research question, quoted passages and whole source files. Publish it there only if all of that may be public, with --public`,
    )
  if (found !== undefined && (await hashOf(input, found)) !== "sha256")
    throw new Error(
      `${found.full_name} is a SHA-1 repository, and a record is published only to a SHA-256 one: git cannot push between the two, and GitHub cannot convert a repository. Name one that does not exist yet, and it is created with SHA-256`,
    )

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-publish-"))
  try {
    const git = (...args: string[]) => runGit(input, directory, args)
    const remote = (info: Info) => git("remote", "add", "origin", `${(input.host ?? HOST).git}/${info.full_name}.git`)
    await git("init", "--quiet", "--object-format=sha256")
    // Fails now when git has no name and email to commit with, not after a repository was created.
    await git("var", "GIT_COMMITTER_IDENT")
    if (found !== undefined) await remote(found)
    const tip = found === undefined ? undefined : await fetchTip(git, found)
    if (found !== undefined && tip !== undefined) {
      const earlier = await headOf(input, found, tip)
      if (earlier === undefined)
        throw new Error(
          `${found.full_name} already holds other files and no published record. Name an empty repository, or one that does not exist yet`,
        )
      const problem = mismatch(input.reader, earlier, found.full_name)
      if (problem !== undefined) throw new Error(`${problem}. Nothing was published`)
    }

    const exported = input.reader.exportTo(directory)
    if (!exported.verified.ok)
      throw new Error(
        `the record has ${exported.verified.problems.length} problems, so nothing was published; opencode research verify lists them`,
      )
    AnswerFiles.write(input.reader, directory)
    refuseLarge(directory)

    const info = found ?? (await create(input, input.repository, input.public === true))
    if (found === undefined) {
      if ((await hashOf(input, info)) !== "sha256")
        throw new Error(
          `GitHub made ${info.full_name} a SHA-1 repository although SHA-256 was asked for, so nothing was pushed to it. SHA-256 repositories are a preview that GitHub may have changed; the empty repository is yours to delete`,
        )
      await remote(info)
    }
    // Forced, because a person's global ignore rules could leave out files the bundle needs. Files that only GitHub has,
    // such as a licence added there, stay.
    await git("add", "--force", "--ignore-removal", ".")
    // `git commit` would download every unchanged file to check that it exists.
    const tree = await git("write-tree", "--missing-ok")
    const head = { headSeq: exported.headSeq, headDigest: exported.headDigest }
    const result = {
      ...head,
      repository: info.full_name,
      url: info.html_url,
      private: info.private,
      created: found === undefined,
    }
    if (tip !== undefined && tree === (await git("rev-parse", `${tip}^{tree}`)))
      return { ...result, changed: false, commit: tip }
    const commit = await git("commit-tree", tree, ...(tip === undefined ? [] : ["-p", tip]), "-m", message(head))
    // Not forced: GitHub refuses it when anything was pushed since `tip` was read and checked.
    await git("push", "--quiet", "origin", `${commit}:refs/heads/${info.default_branch}`)
    return { ...result, changed: true, commit }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
  }
}

/** Compares the record with the head published to `repository`: `problem` says why it is not this record's history. */
export async function check(
  input: Access & { readonly reader: Store.Reader; readonly repository: Repository },
): Promise<Head & { readonly repository: string; readonly problem?: string }> {
  const info = await find(input, input.repository)
  if (info === undefined)
    throw new Error(
      `${input.repository.owner}/${input.repository.name} does not exist, or this GitHub sign-in cannot see it`,
    )
  const head = await headOf(input, info, info.default_branch)
  if (head === undefined) throw new Error(`${info.full_name} holds no published record`)
  return { ...head, repository: info.full_name, problem: mismatch(input.reader, head, info.full_name) }
}

function mismatch(reader: Store.Reader, published: Head, repository: string) {
  const own = reader.digestAt(published.headSeq)
  if (own === published.headDigest) return undefined
  if (own === undefined)
    return `${repository} holds commit ${published.headSeq} of a record, and this one ends at commit ${reader.head()?.seq ?? 0}: its newest commits were removed, or another copy added more`
  return `commit ${published.headSeq} is ${published.headDigest} in ${repository} and ${own} here: this is another record, or its history was rewritten`
}

function message(head: Head) {
  return `Publish the research record at commit ${head.headSeq}\n\nResearch-Head: ${head.headSeq} ${head.headDigest}`
}

function refuseLarge(directory: string) {
  const large = fs
    .readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter((file) => fs.statSync(file).size > MAX_FILE_BYTES)
    .map((file) => path.relative(directory, file))
  if (large.length === 0) return
  throw new Error(
    `GitHub refuses files over 100 MiB, and the export holds ${large.length}: ${large.join(", ")}. Nothing was published`,
  )
}

async function find(access: Access, repository: Repository) {
  const response = await request(access, `/repos/${repository.owner}/${repository.name}`)
  if (response.status === 404) return undefined
  return decode(Info, response, "read the repository")
}

async function create(access: Access, repository: Repository, visible: boolean): Promise<Info> {
  const user = decode(User, await request(access, "/user"), "read who is signed in")
  const own = user.login.toLowerCase() === repository.owner.toLowerCase()
  const response = await request(access, own ? "/user/repos" : `/orgs/${repository.owner}/repos`, {
    body: {
      name: repository.name,
      description: "A research record. Check it with: node verify.mjs",
      // GitHub's own default is a public repository.
      private: !visible,
      hash_algorithm: "sha256",
    },
  })
  return decode(Info, response, `create ${repository.owner}/${repository.name}`)
}

/** Asked before a push, because git reports two hash algorithms only in the middle of one. */
async function hashOf(access: Access, info: Info) {
  const response = await request(access, `/repos/${info.full_name}/hash-algorithm`)
  return decode(HashAlgorithm, response, "read the repository's hash algorithm").hash_algorithm
}

/**
 * The last commit on the repository's default branch, with its file list in the index, or `undefined` for an empty
 * repository. Files that did not change are neither downloaded nor pushed again.
 */
async function fetchTip(git: (...args: string[]) => Promise<string>, info: Info) {
  const branch = `refs/heads/${info.default_branch}`
  if ((await git("ls-remote", "origin", branch)) === "") return undefined
  await git("fetch", "--quiet", "--depth=1", "--filter=blob:none", "origin", branch)
  await git("read-tree", "FETCH_HEAD")
  return git("rev-parse", "FETCH_HEAD")
}

/** The head in the manifest published at `ref`, or `undefined` when there is none. */
async function headOf(access: Access, info: Info, ref: string): Promise<Head | undefined> {
  const response = await request(
    access,
    `/repos/${info.full_name}/contents/manifest.json?ref=${encodeURIComponent(ref)}`,
    { accept: "application/vnd.github.raw+json" },
  )
  if (response.status === 404) return undefined
  return decode(Manifest, response, `read the record published in ${info.full_name}`)
}

interface Answered {
  readonly status: number
  readonly text: string
}

async function request(
  access: Access,
  route: string,
  options: { readonly accept?: string; readonly body?: unknown } = {},
): Promise<Answered> {
  const response = await fetch(`${(access.host ?? HOST).api}${route}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers: {
      Accept: options.accept ?? "application/vnd.github+json",
      Authorization: `Bearer ${access.token}`,
      "User-Agent": "opencode",
      "X-GitHub-Api-Version": API_VERSION,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: access.signal,
  })
  if (response.status === 401)
    throw new Error("GitHub refused the sign-in: it has expired or was revoked. Sign in again")
  return { status: response.status, text: await response.text() }
}

function decode<S extends Schema.Codec<unknown, unknown>>(schema: S, response: Answered, doing: string): S["Type"] {
  const ok = response.status >= 200 && response.status < 300
  const value = ok ? Schema.decodeUnknownOption(Schema.fromJsonString(schema))(response.text) : Option.none()
  if (Option.isSome(value)) return value.value
  const failure = Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(Failure))(response.text))
  const reasons = [failure?.message, ...(failure?.errors ?? []).map((item) => item.message)].filter(Boolean)
  throw new Error(
    `GitHub could not ${doing}: ${reasons.join("; ") || "it sent an answer this build cannot read"} (HTTP ${response.status})`,
  )
}

/**
 * Git with the token handed over through a credential helper that answers for this host only, so it is in no address,
 * argument or git configuration, and the person's own helpers neither prompt nor store it.
 */
async function runGit(access: Access, directory: string, args: readonly string[]) {
  const helper = `credential.${(access.host ?? HOST).git}.helper`
  const answer = `!f() { test "$1" = get && echo username=x-access-token && echo "password=$OPENCODE_GITHUB_TOKEN"; }; f`
  const result = await run(["git", "-c", `${helper}=`, "-c", `${helper}=${answer}`, ...args], {
    cwd: directory,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", OPENCODE_GITHUB_TOKEN: access.token },
    signal: access.signal,
  })
  if (result.code === 0) return result.stdout
  throw new Error(`git ${args[0]} failed: ${result.stderr || `exit code ${result.code}`}`)
}

async function run(
  command: string[],
  options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv; readonly signal?: AbortSignal },
) {
  const child = Bun.spawn(command, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout: stdout.trim(), stderr: stderr.trim(), code }
}
