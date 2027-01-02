export * as Overleaf from "./overleaf.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"

/**
 * The overleaf plugin's RPC: paper folders of the project the call's location is in, each linked to one Overleaf project
 * and synced both ways through Overleaf's Git integration. The access token is one for the whole server; it goes in and
 * never comes back out.
 */

const Empty = Schema.Struct({})
/** The person's input was refused, or a new link could not be made. The message says why, in words to show them. */
const invalid = { invalid: Schema.toStandardSchemaV1(Empty) }
/** A file changed since the caller read it; `version` in the caller's input no longer matches. */
const conflict = { conflict: Schema.toStandardSchemaV1(Empty) }
const missing = { not_found: Schema.toStandardSchemaV1(Empty) }

/** What one side did to a file since the last sync. */
export const Change = Schema.Literals(["changed", "deleted"])

/** A file both sides changed in different ways. Both copies stay as they are until the person picks. */
export const Conflict = Schema.Struct({
  /** Relative to the paper's folder, with forward slashes. */
  path: Schema.String,
  mine: Change,
  theirs: Change,
  /** Names both copies as compared. Send it back with the choice, so a later change is never overwritten unseen. */
  version: Schema.String,
}).annotate({ identifier: "Overleaf.Conflict" })
export interface Conflict extends Schema.Schema.Type<typeof Conflict> {}

export const SkipReason = Schema.Literals([
  /** What LaTeX writes when it compiles, or an editor's leftovers. */
  "build",
  /** The name starts with a dot. */
  "hidden",
  /** A link or another kind of entry that is not a plain file. */
  "link",
  /** Over 50 MB. */
  "large",
  /** A name that is not valid on every system. */
  "name",
  /** Another name differs from it only in upper and lower case, or is a folder on the other side. */
  "clash",
  "unreadable",
])
export type SkipReason = typeof SkipReason.Type

export const Skipped = Schema.Struct({ path: Schema.String, reason: SkipReason }).annotate({
  identifier: "Overleaf.Skipped",
})
export interface Skipped extends Schema.Schema.Type<typeof Skipped> {}

/** Why the last sync stopped before its end. */
export const Problem = Schema.Struct({
  kind: Schema.Literals([
    /** No token, or Overleaf refused it. */
    "token",
    /** The token works, but not for this project: no Git integration in the plan, or no access. */
    "access",
    "offline",
    /** Git is not installed on the server's computer. */
    "git",
    /** The paper's folder is gone or cannot be read or written. */
    "folder",
    /** One side has no files at all any more, so nothing was deleted on the other. */
    "empty",
    /** Files kept changing during the sync. The rest syncs next time. */
    "busy",
    "failed",
  ]),
  /** In words to show the person. */
  message: Schema.String,
}).annotate({ identifier: "Overleaf.Problem" })
export interface Problem extends Schema.Schema.Type<typeof Problem> {}

export const Paper = Schema.Struct({
  /** The Overleaf project's id. */
  id: Schema.String,
  /** Relative to the project, with forward slashes. `.` is the project's own folder. */
  folder: Schema.String,
  /** The project's page on Overleaf. */
  url: Schema.String,
  /** Sync each time a chat in this project finishes a turn. */
  auto: Schema.Boolean,
  syncing: Schema.Boolean,
  /** When the last sync that reached its end did so. Left out before the first. */
  synced: optional(NonNegativeInt),
  /** Files the last sync changed or deleted here. */
  pulled: NonNegativeInt,
  /** Files the last sync changed or deleted on Overleaf. */
  pushed: NonNegativeInt,
  conflicts: Schema.Array(Conflict),
  /** At most 200 of the entries left out; `skippedTotal` counts them all. */
  skipped: Schema.Array(Skipped),
  skippedTotal: NonNegativeInt,
  problem: optional(Problem),
  /** The folder that holds local copies a sync deleted or replaced. Left out while there are none. */
  kept: optional(Schema.String),
}).annotate({ identifier: "Overleaf.Paper" })
export interface Paper extends Schema.Schema.Type<typeof Paper> {}

export const State = Schema.Struct({
  /** False when the project's files are on another computer, where papers cannot be linked. */
  available: Schema.Boolean,
  /** True when a token is saved. */
  token: Schema.Boolean,
  papers: Schema.Array(Paper),
}).annotate({ identifier: "Overleaf.State" })
export interface State extends Schema.Schema.Type<typeof State> {}

export const Choice = Schema.Literals([
  "mine",
  "theirs",
  /** Keeps the local file and saves Overleaf's next to it. Only when neither side deleted the file. */
  "both",
])
export type Choice = typeof Choice.Type

const Named = Schema.Struct({ id: Schema.String })

export const Definition = Rpc.define({
  id: "opencode.overleaf",
  methods: {
    state: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(State) },
    /** Saves the token, or replaces the one there. The next sync tells whether Overleaf accepts it. */
    saveToken: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ token: Schema.String })),
      output: Schema.toStandardSchemaV1(State),
      errors: invalid,
    },
    removeToken: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(State) },
    /**
     * Links a folder of the project, made if it is not there, and syncs it once. Fails without linking when Overleaf
     * cannot be reached or refuses. A problem later in that first sync is in the answer, like any other sync's.
     */
    link: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ folder: Schema.String, url: Schema.String })),
      output: Schema.toStandardSchemaV1(Paper),
      errors: invalid,
    },
    update: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String, auto: Schema.Boolean })),
      output: Schema.toStandardSchemaV1(Paper),
      errors: missing,
    },
    /** Syncs now and answers when done. It goes on when the caller stops waiting. */
    sync: {
      input: Schema.toStandardSchemaV1(Named),
      output: Schema.toStandardSchemaV1(Paper),
      errors: missing,
    },
    /** Settles one conflict and syncs. `conflict` means either copy changed since; the paper then has the new state. */
    resolve: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ id: Schema.String, path: Schema.String, version: Schema.String, choice: Choice }),
      ),
      output: Schema.toStandardSchemaV1(Paper),
      errors: { ...invalid, ...conflict, ...missing },
    },
    /** Forgets the link. The folder and the Overleaf project stay as they are. */
    unlink: {
      input: Schema.toStandardSchemaV1(Named),
      output: Schema.toStandardSchemaV1(State),
      errors: missing,
    },
  },
  events: {},
})
