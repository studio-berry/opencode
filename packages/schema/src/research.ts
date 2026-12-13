export * as Research from "./research.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { optional } from "./schema.js"

/**
 * The research plugin's RPC, and the shapes the server's `/api/experimental/research/runs` routes send. Present only where the
 * server runs the research plugin (the `research` flag). Fields whose shape belongs to the research package (the budget,
 * the integrity verdict, source standing, the answer view) are passed through as JSON and typed there:
 * `Evidence.Budget`, `Integrity.latest`, `Integrity.standing` and `AnswerRender.View` in `@opencode/research`.
 */

export const Effort = Schema.Literals(["fast", "standard", "deep"])
export type Effort = typeof Effort.Type

/** The session metadata key a run started through the API carries its effort under; the protocol is held to it. */
export const EFFORT = "research.effort"

export const StartInput = Schema.Struct({
  question: Schema.String.check(Schema.isMinLength(1)),
  /** The protocol's effort. Left out, the lead chooses it. */
  effort: optional(Effort),
}).annotate({ identifier: "Research.StartInput" })
export interface StartInput extends Schema.Schema.Type<typeof StartInput> {}

export const Started = Schema.Struct({
  /** The run's handle: its lead session's id. `GET /api/experimental/research/runs/:id` also takes the record's run id. */
  id: Schema.String,
  sessionID: Schema.String,
  directory: Schema.String,
}).annotate({ identifier: "Research.Started" })
export interface Started extends Schema.Schema.Type<typeof Started> {}

/** `scoping` before the protocol, `researching` once it is written, `answered` once the run has an answer. */
export const Stage = Schema.Literals(["scoping", "researching", "answered"])

const Owed = Schema.Struct({
  subquestion: optional(Schema.String),
  claim: optional(Schema.String),
  detail: Schema.String,
  close: Schema.String,
})

export const Status = Schema.Struct({
  id: Schema.String,
  /** The lead session, when the server still has it. */
  sessionID: optional(Schema.String),
  /** The record's run id, once the lead has written its protocol. */
  run: optional(Schema.String),
  stage: Stage,
  /** True while the lead session is working. */
  running: Schema.Boolean,
  /** How the lead session's last turn ended. */
  outcome: optional(Schema.Literals(["succeeded", "failed", "interrupted"])),
  question: optional(Schema.String),
  effort: optional(Effort),
  /** The newest answer's id. */
  answer: optional(Schema.String),
  /** Sub-questions by id: answered plus disclosed equals asked once nothing is missing. */
  account: optional(
    Schema.Struct({
      asked: Schema.Array(Schema.String),
      answered: Schema.Array(Schema.String),
      disclosed: Schema.Array(Schema.String),
      missing: Schema.Array(Schema.String),
    }),
  ),
  claims: optional(Schema.Number),
  gaps: optional(Schema.Number),
  open: Schema.Array(Owed),
  unfinished: Schema.Array(Owed),
  /** Minutes, model calls and input tokens against the protocol's limits (`Evidence.Budget`). */
  budget: optional(Schema.Unknown),
  /** What the run's sessions cost, summed as the server keeps it. */
  cost: optional(Schema.Struct({ usd: Schema.Number, sessions: Schema.Number, unread: Schema.Number })),
  /** What the unattended run asked for and was denied, because nobody was present to approve it. */
  denied: Schema.Array(
    Schema.Struct({
      action: Schema.String,
      resources: Schema.Array(Schema.String),
      agent: Schema.String,
      receipt: Schema.String,
    }),
  ),
  /** The integrity check's verdict on the last draft. */
  integrity: optional(Schema.Unknown),
  /** Notices on the sources the run's claims cite. */
  standing: optional(Schema.Unknown),
  /** Each search provider the run called: how many times, and how many works it returned. */
  searched: optional(
    Schema.Array(
      Schema.Struct({ provider: Schema.String, name: Schema.String, calls: Schema.Number, works: Schema.Number }),
    ),
  ),
  /** Screening counts under the protocol, where the research plugin reports them. */
  screening: optional(Schema.Unknown),
  /** The independent review's open findings on the latest answer: the review's id, the finding's number, the answer
   * sentence it is on, and the issue. Left out while none are open. */
  review: optional(
    Schema.Array(
      Schema.Struct({ review: Schema.String, number: Schema.Number, sentence: Schema.Number, issue: Schema.String }),
    ),
  ),
}).annotate({ identifier: "Research.Status" })
export interface Status extends Schema.Schema.Type<typeof Status> {}

export const AnswerFormat = Schema.Literals(["view", "html", "markdown"])
export type AnswerFormat = typeof AnswerFormat.Type

export const AnswerInput = Schema.Struct({ id: Schema.String, format: optional(AnswerFormat) })

export const Answer = Schema.Struct({
  run: Schema.String,
  answer: Schema.String,
  /** The answer view (`AnswerRender.View`), for format `view`. */
  view: optional(Schema.Unknown),
  /** The rendered answer, for format `html` (a standalone document) or `markdown`. */
  text: optional(Schema.String),
}).annotate({ identifier: "Research.Answer" })
export interface Answer extends Schema.Schema.Type<typeof Answer> {}

const errors = {
  /** No run, session or answer has the id, or the directory has no research record. */
  not_found: Schema.toStandardSchemaV1(Schema.Struct({})),
}

export const Definition = Rpc.define({
  id: "opencode.research",
  methods: {
    start: {
      input: Schema.toStandardSchemaV1(StartInput),
      output: Schema.toStandardSchemaV1(Started),
      errors: {
        /** The server could not create the run's session or queue its first message. */
        failed: Schema.toStandardSchemaV1(Schema.Struct({})),
      },
    },
    status: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      output: Schema.toStandardSchemaV1(Status),
      errors,
    },
    answer: {
      input: Schema.toStandardSchemaV1(AnswerInput),
      output: Schema.toStandardSchemaV1(Answer),
      errors,
    },
  },
  events: {},
})
