export * as ChecklistModel from "./model.js"

import { Checklist } from "@opencode/schema/checklist"
import { Option, Schema } from "effect"

export const MIN_STEPS = 3
export const MAX_STEPS = 10
const MAX_CONTENT = 160
const MAX_DETAIL = 100

export interface Proposal {
  readonly content: string
  readonly status: Checklist.Status
}

export interface Reconciled {
  readonly steps: ReadonlyArray<Checklist.Step>
  /** Steps proposed as completed that stay open, because no finished work backs them. */
  readonly held: ReadonlyArray<string>
  /** Whether a step was completed or cancelled, which uses up the work counted so far. */
  readonly closed: boolean
}

export const finished = (steps: ReadonlyArray<Checklist.Step>) =>
  steps.every((step) => step.status === "completed" || step.status === "cancelled")

const same = (left: string, right: string) => normalize(left) === normalize(right)
const normalize = (text: string) => text.trim().toLowerCase().replace(/\s+/g, " ")

/**
 * Lays a proposed list over the current one. A step becomes completed only against `work`, the number of calls that
 * succeeded since a step last closed: one call can back one step. Steps past that stay open and are reported in
 * `held`, so a model that marks its whole plan done, or marks a step done before doing it, does not get it shown.
 * While anything is left, one step is always in progress.
 */
export function reconcile(
  current: ReadonlyArray<Checklist.Step>,
  proposed: ReadonlyArray<Proposal>,
  work: number,
  now: number,
): Reconciled {
  const held: string[] = []
  const unclaimed = [...current]
  const steps = proposed.map((item): Checklist.Step => {
    const at = unclaimed.findIndex((step) => same(step.content, item.content))
    const before = at === -1 ? undefined : unclaimed.splice(at, 1)[0]
    if (before?.status === item.status) return before
    if (item.status === "pending") return { content: item.content, status: "pending" }
    const started = before?.status === "in_progress" ? before.started : undefined
    if (item.status === "in_progress") return { content: item.content, status: "in_progress", started: now }
    if (item.status === "cancelled")
      return { content: item.content, status: "cancelled", ...(started === undefined ? {} : { started }), ended: now }
    if (work <= 0) {
      held.push(item.content)
      return before ?? { content: item.content, status: "pending" }
    }
    work--
    return { content: item.content, status: "completed", ...(started === undefined ? {} : { started }), ended: now }
  })
  const closed = steps.some((step) => step.ended === now && !current.includes(step))
  if (steps.some((step) => step.status === "in_progress")) return { steps, held, closed }
  const next = steps.findIndex((step) => step.status === "pending")
  return {
    steps: steps.map((step, index) => (index === next ? { ...step, status: "in_progress", started: now } : step)),
    held,
    closed,
  }
}

const Draft = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  steps: Schema.Array(Schema.Struct({ content: Schema.String, done: Schema.optionalKey(Schema.Boolean) })),
})
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Draft))

const Review = Schema.Struct({
  done: Schema.Array(Schema.Int),
  current: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  replaced: Schema.optionalKey(Schema.Boolean),
})
const decodeReview = Schema.decodeUnknownOption(Schema.fromJsonString(Review))

// Small models often wrap the JSON in a code fence or a sentence.
const json = (text: string) => text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)

export const line = (text: string, max = MAX_CONTENT) => {
  const flat = text.trim().replace(/\s+/g, " ")
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** A drafted list, or undefined when the reply is unusable or says the task has too few steps to list. */
export function parseDraft(text: string) {
  const draft = Option.getOrUndefined(decodeDraft(json(text)))
  const steps = (draft?.steps ?? []).flatMap((step): Proposal[] => {
    const content = line(step.content)
    return content ? [{ content, status: step.done ? "completed" : "pending" }] : []
  })
  if (draft === undefined || steps.length < MIN_STEPS) return undefined
  return { title: line(draft.title ?? "") || undefined, steps: steps.slice(0, MAX_STEPS) }
}

/** What a review says about `steps`, as a proposal. A review only closes steps and moves the current one. */
export function parseReview(text: string, steps: ReadonlyArray<Checklist.Step>) {
  const review = Option.getOrUndefined(decodeReview(json(text)))
  if (review === undefined) return undefined
  const current = steps[(review.current ?? 0) - 1]
  const moves = current?.status === "pending" && !review.done.includes(review.current ?? 0)
  return {
    replaced: review.replaced === true,
    steps: steps.map((step, index): Proposal => {
      if (step.status === "completed" || step.status === "cancelled") return step
      if (review.done.includes(index + 1)) return { content: step.content, status: "completed" }
      if (moves) return { content: step.content, status: step === current ? "in_progress" : "pending" }
      return step
    }),
  }
}

/** The list as the model reads it, numbered from 1 as `parseReview` counts. */
export const render = (steps: ReadonlyArray<Checklist.Step>) =>
  steps.map((step, index) => `${index + 1}. [${step.status.replace("_", " ")}] ${step.content}`).join("\n")

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

/** What a call says it does, or else what it works on. */
export function activity(tool: string, input: unknown, started: number): Checklist.Activity {
  const fields = Option.getOrElse(decodeFields(input), () => ({}) as Readonly<Record<string, unknown>>)
  const field = (name: string) => {
    const value = fields[name]
    return typeof value === "string" && value.trim() ? line(value, MAX_DETAIL) : undefined
  }
  const description = field("description")
  if (description) return { tool, detail: description, described: true, started }
  const detail = field("path")?.split(/[\\/]/).at(-1) || field("command") || field("query") || field("pattern")
  return { tool, ...(detail ? { detail } : {}), described: false, started }
}
