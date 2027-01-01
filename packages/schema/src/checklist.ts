export * as Checklist from "./checklist.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

export const Status = Schema.Literals(["pending", "in_progress", "completed", "cancelled"])
export type Status = typeof Status.Type

export interface Step extends Schema.Schema.Type<typeof Step> {}
export const Step = Schema.Struct({
  content: Schema.String,
  status: Status,
  /** When work on it began, epoch milliseconds. */
  started: optional(Schema.Number),
  /** When it was completed or cancelled, epoch milliseconds. */
  ended: optional(Schema.Number),
}).annotate({ identifier: "Checklist.Step" })

/** What is stored for a Session. */
export interface Plan extends Schema.Schema.Type<typeof Plan> {}
export const Plan = Schema.Struct({
  /** One sentence on what the whole list achieves. */
  title: optional(Schema.String),
  steps: Schema.Array(Step),
  updated: Schema.Number,
}).annotate({ identifier: "Checklist.Plan" })

/** The tool call or background work running now. */
export interface Activity extends Schema.Schema.Type<typeof Activity> {}
export const Activity = Schema.Struct({
  tool: Schema.String,
  /** What the call says it does, or what it works on, such as a file name. */
  detail: optional(Schema.String),
  /** Whether `detail` is a phrase that reads on its own, such as a command's description. */
  described: Schema.Boolean,
  started: Schema.Number,
}).annotate({ identifier: "Checklist.Activity" })

/**
 * `running` while the Session's model works, `background` while it waits for work it started, such as a subagent, and
 * `stopped` otherwise. A list an earlier server process left unfinished reads as `stopped`.
 */
export const Phase = Schema.Literals(["running", "background", "stopped"])
export type Phase = typeof Phase.Type

export interface State extends Schema.Schema.Type<typeof State> {}
export const State = Schema.Struct({
  ...Plan.fields,
  phase: Phase,
  activity: optional(Activity),
}).annotate({ identifier: "Checklist.State" })

/**
 * The task checklist's RPC. Clients read a Session's list with `get` and keep it current from `changed`, which is
 * published in the Session's Location on every change, with null once the list is cleared.
 */
export const Definition = Rpc.define({
  id: "opencode.checklist",
  methods: {
    get: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.NullOr(State)),
    },
  },
  events: {
    changed: {
      schema: Schema.toStandardSchemaV1(Schema.Struct({ sessionID: Schema.String, checklist: Schema.NullOr(State) })),
    },
  },
})
