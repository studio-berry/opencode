export * as Publishing from "./publishing.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"

/**
 * The publishing plugin's RPC: putting the project the call's location is in on GitHub, in a private repository, and
 * keeping it up to date. It works through the person's own `gh` sign-in and never sees or keeps a token. It uploads
 * committed work only: it never commits, never force-pushes, and never makes a public repository.
 */

const Empty = Schema.Struct({})
/** The request was refused. The message says why, in words to show the person. */
const invalid = { invalid: Schema.toStandardSchemaV1(Empty) }
/** The project changed since the check the caller names, or the check is too old. Check again. */
const conflict = { conflict: Schema.toStandardSchemaV1(Empty) }

export const Owner = Schema.Struct({
  login: Schema.String,
  kind: Schema.Literals(["person", "organization"]),
}).annotate({ identifier: "Publishing.Owner" })
export interface Owner extends Schema.Schema.Type<typeof Owner> {}

export const Account = Schema.Struct({
  /** `missing`: `gh` is not installed. `unreachable`: `gh` could not ask GitHub, so nothing is known. */
  state: Schema.Literals(["missing", "signed_out", "unreachable", "signed_in"]),
  login: optional(Schema.String),
  /** Where the person can create repositories, themselves first. Empty unless signed in. */
  owners: Schema.Array(Owner),
  /** What the person runs in a terminal to sign in. It is never run for them. */
  command: Schema.String,
  /** Set while projects opened for the first time are published by themselves, under this owner. */
  newProjects: optional(Schema.Struct({ owner: Schema.String })),
}).annotate({ identifier: "Publishing.Account" })
export interface Account extends Schema.Schema.Type<typeof Account> {}

export const Result = Schema.Literals([
  "done",
  /** New files or commits look like they hold secrets. */
  "secrets",
  /** A file is over GitHub's size limit. */
  "large",
  /** The project was too large to check in full. */
  "unchecked",
  /** There is nothing committed to upload yet. */
  "no_commits",
  /** No branch is checked out. */
  "no_branch",
  /** The owner already has a repository with this name. */
  "name_taken",
  /** The person cannot create repositories under the chosen owner. */
  "owner",
  "missing",
  "signed_out",
  "unreachable",
  /** The repository on GitHub has commits this project does not. */
  "behind",
  /** GitHub refused the upload, by a rule of the repository or its own secret scan. */
  "refused",
  /** One of the project's own git hooks stopped the upload. */
  "hook",
  /** The repository is public now, so nothing is sent to it. */
  "public",
  /** The git remote is gone or names another repository. */
  "remote_changed",
  "timeout",
  "failed",
])
export type Result = typeof Result.Type

export const Last = Schema.Struct({
  /** `publish` and `push` were asked for, `sync` followed a chat turn, `new` published a new project by itself. */
  action: Schema.Literals(["publish", "push", "sync", "new"]),
  result: Result,
  time: NonNegativeInt,
}).annotate({ identifier: "Publishing.Last" })
export interface Last extends Schema.Schema.Type<typeof Last> {}

export const Project = Schema.Struct({
  /** `github` has a GitHub remote; `other` has only remotes elsewhere. `unsupported` is not on this computer. */
  state: Schema.Literals(["unsupported", "not_git", "no_commits", "no_remote", "github", "other"]),
  /** Left out when no branch is checked out. */
  branch: optional(Schema.String),
  /** The GitHub repository the project goes to, or was cloned from. */
  repository: optional(
    Schema.Struct({
      owner: Schema.String,
      name: Schema.String,
      url: Schema.String,
      /** The git remote's name. */
      remote: Schema.String,
      /** Left out when GitHub could not be asked. */
      visibility: optional(Schema.Literals(["private", "public"])),
      /** Commits only here, and only on GitHub, as of the last contact. Left out before the first one. */
      ahead: optional(NonNegativeInt),
      behind: optional(NonNegativeInt),
    }),
  ),
  /** Set once the project was published here, or an existing repository is kept up to date. */
  publication: optional(
    Schema.Struct({
      /** False when the repository was created but the upload has not succeeded. Publish again to finish it. */
      uploaded: Schema.Boolean,
      /** Whether commits are uploaded after each chat turn. */
      sync: Schema.Boolean,
    }),
  ),
  /** True while an upload runs. `changed` follows when it ends. */
  working: Schema.Boolean,
  last: optional(Last),
  /** A repository name made from the folder's. */
  suggestedName: Schema.String,
}).annotate({ identifier: "Publishing.Project" })
export interface Project extends Schema.Schema.Type<typeof Project> {}

export const Large = Schema.Struct({
  path: Schema.String,
  bytes: NonNegativeInt,
  /** False when only older commits have the file. They are uploaded too. */
  current: Schema.Boolean,
}).annotate({ identifier: "Publishing.Large" })
export interface Large extends Schema.Schema.Type<typeof Large> {}

export const Secret = Schema.Struct({
  path: Schema.String,
  /** What the file's name, or for `token` and `private_key` its text, looks like. The text itself is never sent. */
  kind: Schema.Literals(["environment", "private_key", "credentials", "token"]),
  /** False when only older commits have it. They are uploaded too. */
  current: Schema.Boolean,
}).annotate({ identifier: "Publishing.Secret" })
export interface Secret extends Schema.Schema.Type<typeof Secret> {}

export const Check = Schema.Struct({
  /** Names exactly what was checked. Send it back with `publish` or `push`. */
  fingerprint: Schema.String,
  /** What an upload would send: every commit, or for a published project those GitHub does not have. */
  commits: NonNegativeInt,
  /** Different files in those commits, those deleted since included. */
  files: NonNegativeInt,
  /** Their size as git stores it, close to the size of the upload. */
  bytes: NonNegativeInt,
  /** Files GitHub refuses for their size. Any of them blocks the upload. */
  large: Schema.Array(Large),
  /** Files that look secret and were not accepted before. An upload needs `acknowledged`. */
  secrets: Schema.Array(Secret),
  /** Findings beyond the ones listed. */
  more: NonNegativeInt,
  /** False when the project was too large to check in full. An upload needs `acknowledged`. */
  complete: Schema.Boolean,
}).annotate({ identifier: "Publishing.Check" })
export interface Check extends Schema.Schema.Type<typeof Check> {}

export const Definition = Rpc.define({
  id: "opencode.publishing",
  methods: {
    /** Who `gh` is signed in as. Kept for a minute unless `refresh` asks again. */
    account: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ refresh: optional(Schema.Boolean) })),
      output: Schema.toStandardSchemaV1(Account),
    },
    /** Publishes projects opened for the first time from now on under `owner`. Without `owner`, stops doing so. */
    saveNewProjects: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ owner: optional(Schema.String) })),
      output: Schema.toStandardSchemaV1(Account),
      errors: invalid,
    },
    project: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Project) },
    /** Lists what an upload would send. Sends nothing. */
    check: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(Check),
      errors: invalid,
    },
    /**
     * Creates the private repository and uploads the checked commit of the current branch. An upload that fails, or
     * outlasts the call, shows in the returned project. Publishing again under the same name finishes it.
     */
    publish: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          owner: Schema.String,
          name: Schema.String,
          fingerprint: Schema.String,
          /** The person saw the check's secrets, or that it is incomplete, and uploads anyway. */
          acknowledged: optional(Schema.Boolean),
        }),
      ),
      output: Schema.toStandardSchemaV1(Project),
      errors: { ...invalid, ...conflict },
    },
    /** Uploads the checked commit to the repository the project is published in. */
    push: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ fingerprint: Schema.String, acknowledged: optional(Schema.Boolean) }),
      ),
      output: Schema.toStandardSchemaV1(Project),
      errors: { ...invalid, ...conflict },
    },
    /** Turns uploads after each chat turn on or off. A project with a private GitHub remote needs no publishing first. */
    saveSync: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ enabled: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(Project),
      errors: invalid,
    },
    /** Forgets the project's publishing and stops uploads. The repository and the git remote stay. */
    disconnect: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Project) },
  },
  events: {
    /** The project's state here changed: an upload began or ended. Read it again with `project`. */
    changed: { schema: Empty },
  },
})
