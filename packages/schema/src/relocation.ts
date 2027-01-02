export * as Relocation from "./relocation.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"

/**
 * The relocation plugin's RPC: moving the server's data folder (chats, credentials, logs) to another place, such as a
 * larger disk. Every program keeps finding the folder at its usual path, where the move leaves a link.
 *
 * The folder cannot move while the server uses it, so `schedule` only writes the move down and the next start of the
 * server makes it, before it opens anything. The original is renamed and kept until `deleteOld` is called for it.
 */

const Empty = Schema.Struct({})
/** The request was refused. The message says why, in words to show the person. */
const invalid = { invalid: Schema.toStandardSchemaV1(Empty) }

/** Why a folder cannot take the data. */
export const Refusal = Schema.Literals([
  /** The path is not absolute. */
  "relative",
  /** The data is already there. */
  "current",
  /** The folder and the current one contain each other. */
  "inside",
  /** It is inside one of the server's other own folders, such as its cache. */
  "reserved",
  /** It is inside a project or a repository, whose agents and commits would reach the data. */
  "project",
  /** There is already something at the path. */
  "occupied",
  /** It is a disk's top folder, which cannot be replaced. */
  "disk",
  /** The folder cannot be made or written to. */
  "unwritable",
  /** The disk cannot keep files private to their owner. */
  "permissions",
  /** The disk ignores letter case and the data has names that differ only by it. */
  "case",
  /** A database does not work there. */
  "database",
  /** The usual path cannot link to it. */
  "link",
  /** Less free space than the data and a tenth more. */
  "space",
])
export type Refusal = typeof Refusal.Type

/** What to know before moving there. It does not stop the move. */
export const Warning = Schema.Literals(["network", "removable"])
export type Warning = typeof Warning.Type

export const Plan = Schema.Struct({
  /** The folder that would hold the data. */
  target: Schema.String,
  /** The folder that holds it now. */
  current: Schema.String,
  /** True when `target` is the usual path, so the move undoes an earlier one. */
  home: Schema.Boolean,
  bytes: NonNegativeInt,
  files: NonNegativeInt,
  /** Free space at the target. Left out when it could not be read. */
  free: optional(NonNegativeInt),
  /** Left out when it could not be told. */
  sameDisk: optional(Schema.Boolean),
  /** Empty when the move can be scheduled. Each message is in words to show the person. */
  refusals: Schema.Array(Schema.Struct({ code: Refusal, message: Schema.String })),
  warnings: Schema.Array(Warning),
}).annotate({ identifier: "Relocation.Plan" })
export interface Plan extends Schema.Schema.Type<typeof Plan> {}

export const Status = Schema.Struct({
  /** `scheduled` until the next start; then `done` or `failed` until another move is scheduled. */
  state: Schema.Literals(["none", "scheduled", "done", "failed"]),
  /** The path every program uses. */
  usual: Schema.String,
  /** The folder that holds the data now. */
  current: Schema.String,
  /** What put the folder where it is: the usual path, a move made here, a link someone else made, or XDG_DATA_HOME. */
  decided: Schema.Literals(["usual", "moved", "link", "environment"]),
  /** Where the scheduled, finished or failed move goes. */
  target: optional(Schema.String),
  /** Why the move failed, or why a scheduled one has not been made yet, in words to show the person. */
  reason: optional(Schema.String),
  /** When the move finished or failed. */
  time: optional(NonNegativeInt),
  /** The folders earlier moves left behind, newest first. */
  old: Schema.Array(Schema.Struct({ path: Schema.String, bytes: NonNegativeInt })),
}).annotate({ identifier: "Relocation.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}

export const Definition = Rpc.define({
  id: "opencode.relocation",
  events: {},
  methods: {
    status: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(Status),
    },
    /** Checks a folder. It writes a few small files next to it and removes them again. */
    plan: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ target: Schema.String })),
      output: Schema.toStandardSchemaV1(Plan),
      errors: invalid,
    },
    /** Checks the folder again and writes the move down for the next start, in place of one that has not begun. */
    schedule: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ target: Schema.String })),
      output: Schema.toStandardSchemaV1(Status),
      errors: invalid,
    },
    cancel: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(Status),
      errors: invalid,
    },
    /** Deletes one of `status.old` for good, after checking that the data in use is not it. */
    deleteOld: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ path: Schema.String })),
      output: Schema.toStandardSchemaV1(Status),
      errors: invalid,
    },
  },
})
