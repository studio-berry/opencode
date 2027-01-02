export * as ChecklistPlugin from "./checklist.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionContext, SessionIdleBackground } from "@opencode/plugin/effect/session"
import type { ToolHooks } from "@opencode/plugin/effect/tool"
import { Checklist } from "@opencode/schema/checklist"
import { unattended } from "@opencode/schema/session-metadata"
import { Cause, Clock, Duration, Effect, Option, Schema, Stream } from "effect"
import { Config } from "../config.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Permission } from "../permission.js"
import { Session } from "../session.js"
import { TodoTool } from "../tool/plugin/todo.js"
import { ChecklistModel } from "./checklist/model.js"
import { THREADS } from "./orchestrator.js"
import DRAFT from "./checklist/draft.txt"
import REMINDER from "./checklist/reminder.txt"
import REVIEW from "./checklist/review.txt"
import DESCRIPTION from "./checklist/todowrite.txt"

/**
 * Fork-only. Keeps a checklist of a chat's work for the clients to show, without relying on the model to remember it.
 *
 * The model may write the list with `todowrite`. When it has worked for `DRAFT_AFTER` steps without one, this plugin
 * asks it for a list; when a list has gone `REVIEW_AFTER` steps without a change, and when a turn ends, it asks which
 * steps are finished. Every change goes through `ChecklistModel.reconcile`, so a step shows as completed only when a
 * tool call has succeeded for it since the last one closed.
 */

/** Steps with tool calls before a list is drafted. Quick questions end sooner. */
export const DRAFT_AFTER = 2
/** Steps with tool calls since the list last changed before it is reviewed. */
export const REVIEW_AFTER = 2
/** Unusable or failed replies in a row before the plugin stops asking until the next prompt. */
export const MAX_FAILURES = 2
export const ASK_TIMEOUT = Duration.seconds(60)

const PREFIX = "session:"
const decode = Schema.decodeUnknownOption(Checklist.Plan)

export const Input = Schema.Struct({
  title: Schema.optionalKey(Schema.String).annotate({ description: "One sentence on what you will do for the user" }),
  todos: TodoTool.Input.fields.todos,
})

/** What this process has seen of a Session's current work. */
interface Run {
  phase: Checklist.Phase
  /** Calls that succeeded since a step last closed. */
  work: number
  /** Whether a tool ran since the last step boundary. */
  called: boolean
  /** Steps with tool calls since the user's last prompt. */
  steps: number
  /** Steps with tool calls since the list last changed. */
  unchanged: number
  /** Whether a draft was asked for since the user's last prompt. */
  drafted: boolean
  failures: number
  /** The list changed without the model's own call, so the model has not seen it. */
  unseen: boolean
  calls: Map<string, Checklist.Activity>
  background: Checklist.Activity | undefined
}

const fresh = (): Run => ({
  phase: "stopped",
  work: 0,
  called: false,
  steps: 0,
  unchanged: 0,
  drafted: false,
  failures: 0,
  unseen: false,
  calls: new Map(),
  background: undefined,
})

export const Plugin = {
  id: "opencode.checklist",
  effect: Effect.fn("ChecklistPlugin")(function* (ctx: Context) {
    const config = yield* Config.Service
    if (Config.latest(yield* config.entries(), "experimental")?.checklist === false) return
    const permission = yield* Permission.Service
    const locks = yield* KeyedMutex.make<string>()
    const runs = new Map<string, Run>()

    const run = (sessionID: string) => {
      const found = runs.get(sessionID) ?? fresh()
      runs.set(sessionID, found)
      return found
    }

    // Top chats and threads. Other child sessions are short helpers and get no list.
    // Nobody watches an unattended run, and its cost and prompt must stay as they are.
    const eligible = (sessionID: Session.ID) =>
      ctx.session.get({ sessionID }).pipe(
        Effect.map(
          (session) =>
            !unattended(session.metadata) &&
            (session.parentID === undefined || (session.agent !== undefined && THREADS.has(session.agent))),
        ),
        Effect.orElseSucceed(() => false),
      )

    const read = (sessionID: string) =>
      ctx.storage.get(PREFIX + sessionID).pipe(Effect.map((value) => Option.getOrUndefined(decode(value))))

    const state = (sessionID: string, plan: Checklist.Plan | undefined): Checklist.State | null => {
      if (plan === undefined) return null
      const current = runs.get(sessionID)
      const activity = current && ([...current.calls.values()].at(-1) ?? current.background)
      return { ...plan, phase: current?.phase ?? "stopped", ...(activity ? { activity } : {}) }
    }

    const rpc = yield* ctx.rpc
      .register(Checklist.Definition, {
        get: (input) => read(input.sessionID).pipe(Effect.map((plan) => state(input.sessionID, plan))),
      })
      .pipe(Effect.orDie)

    const publish = Effect.fnUntraced(function* (sessionID: string, plan: Checklist.Plan | undefined) {
      yield* rpc.events
        .emit("changed", { sessionID, checklist: state(sessionID, plan) })
        .pipe(Effect.catchCause((cause) => Effect.logWarning("failed to publish a checklist", { sessionID, cause })))
    })

    /** Publishes what is running, for a Session that has a list. */
    const refresh = (sessionID: string) =>
      read(sessionID).pipe(Effect.flatMap((plan) => (plan ? publish(sessionID, plan) : Effect.void)))

    const clear = Effect.fnUntraced(
      function* (sessionID: string) {
        yield* ctx.storage.remove(PREFIX + sessionID)
        yield* publish(sessionID, undefined)
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const apply = Effect.fnUntraced(
      function* (sessionID: string, title: string | undefined, proposed: ReadonlyArray<ChecklistModel.Proposal>) {
        const before = yield* read(sessionID)
        const current = run(sessionID)
        const now = yield* Clock.currentTimeMillis
        const next = ChecklistModel.reconcile(before?.steps ?? [], proposed, current.work, now)
        const named = title ?? before?.title
        const plan = { ...(named ? { title: named } : {}), steps: next.steps, updated: now }
        if (next.closed) current.work = 0
        current.unchanged = 0
        yield* ctx.storage.set(PREFIX + sessionID, plan)
        yield* publish(sessionID, plan)
        return { ...next, changed: JSON.stringify(before?.steps) !== JSON.stringify(next.steps) }
      },
      (effect, sessionID) => locks.withLock(sessionID)(effect),
    )

    const ask = <A>(sessionID: Session.ID, prompt: string, parse: (text: string) => A | undefined) =>
      ctx.session.generate({ sessionID, prompt }).pipe(
        Effect.timeout(ASK_TIMEOUT),
        Effect.map((reply) => parse(reply.text)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("failed to ask for a checklist", { sessionID, cause }).pipe(Effect.as(undefined)),
        ),
      )

    const draft = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const current = run(sessionID)
      current.drafted = true
      const drafted = yield* ask(sessionID, DRAFT, ChecklistModel.parseDraft)
      // The user may have been given a list meanwhile, by a call in another client.
      if (drafted === undefined || (yield* read(sessionID))) return
      const work = current.work
      const closed = (yield* apply(sessionID, drafted.title, drafted.steps)).steps.filter((step) => step.ended).length
      // The calls so far were made before there were steps to back, so what the first ones did not need still counts.
      current.work = work - closed
      current.unseen = true
    })

    const review = Effect.fnUntraced(function* (sessionID: Session.ID, plan: Checklist.Plan) {
      const current = run(sessionID)
      if (current.failures >= MAX_FAILURES) return
      current.unchanged = 0
      const reviewed = yield* ask(
        sessionID,
        REVIEW.replace("${checklist}", () => ChecklistModel.render(plan.steps)),
        (text) => ChecklistModel.parseReview(text, plan.steps),
      )
      if (reviewed === undefined) {
        current.failures++
        return
      }
      current.failures = 0
      if (reviewed.replaced) return yield* clear(sessionID)
      if ((yield* apply(sessionID, undefined, reviewed.steps)).changed) current.unseen = true
    })

    const quietly = <E, R>(sessionID: string, effect: Effect.Effect<void, E, R>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("failed to keep the checklist", { sessionID, cause }),
        ),
      )

    /** Counts a step that called tools, once. */
    const count = (current: Run) => {
      if (!current.called) return
      current.called = false
      current.steps++
      current.unchanged++
    }

    yield* ctx.tool
      .transform((editor) => {
        // The experimental `todo` flag's plain version may have registered the same name.
        editor.remove(TodoTool.name)
        editor.add({
          name: TodoTool.name,
          options: { codemode: false },
          description: DESCRIPTION,
          input: Input,
          output: TodoTool.Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              yield* permission.assert({
                action: TodoTool.name,
                resources: ["*"],
                save: ["*"],
                ...Permission.invocation(context),
              })
              const proposed = input.todos.flatMap((todo) => {
                const content = ChecklistModel.line(todo.content)
                return content ? [{ content, status: todo.status }] : []
              })
              if (proposed.length === 0) {
                yield* clear(context.sessionID)
                return { output: { todos: [] }, content: TodoTool.summarize([]), metadata: { todos: [] } }
              }
              const next = yield* apply(
                context.sessionID,
                input.title === undefined ? undefined : ChecklistModel.line(input.title) || undefined,
                proposed,
              )
              run(context.sessionID).unseen = false
              const todos = next.steps.map((step) => ({ content: step.content, status: step.status }))
              return {
                output: { todos },
                content: [
                  TodoTool.summarize(todos),
                  ...(next.held.length > 0
                    ? [
                        `Still open, because no tool call has succeeded for it yet: ${next.held.map((step) => JSON.stringify(step)).join(", ")}. Do the step, then mark it completed.`,
                      ]
                    : []),
                ].join("\n"),
                metadata: { todos },
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to update todos", error }))),
        })
      })
      .pipe(Effect.orDie)

    const shape = (event: SessionContext) =>
      Effect.gen(function* () {
        if (event.tools[TodoTool.name] === undefined) return
        if (!(yield* eligible(event.sessionID))) delete event.tools[TodoTool.name]
      })
    yield* ctx.session.hook("context", shape)
    yield* ctx.session.hook("generate", shape)

    // A finished list stays up until the user asks for something else.
    yield* ctx.session.hook("prompt", (event) =>
      quietly(
        event.sessionID,
        Effect.gen(function* () {
          const current = run(event.sessionID)
          current.steps = 0
          current.drafted = false
          current.failures = 0
          const plan = yield* read(event.sessionID)
          if (plan && ChecklistModel.finished(plan.steps)) yield* clear(event.sessionID)
        }),
      ),
    )

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        if (event.tool === TodoTool.name) return
        const started = yield* Clock.currentTimeMillis
        run(event.sessionID).calls.set(event.id, ChecklistModel.activity(event.tool, event.input, started))
        yield* quietly(event.sessionID, refresh(event.sessionID))
      }),
    )

    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.tool === TodoTool.name) return
        const current = run(event.sessionID)
        current.calls.delete(event.id)
        current.called = true
        if (succeeded(event)) current.work++
        yield* quietly(event.sessionID, refresh(event.sessionID))
      }),
    )

    yield* ctx.session.hook("experimental.step", (event) =>
      quietly(
        event.sessionID,
        Effect.gen(function* () {
          const sessionID = event.sessionID
          const current = run(sessionID)
          count(current)
          if (!(yield* eligible(sessionID))) return
          const before = yield* read(sessionID)
          if (before === undefined && !current.drafted && current.steps >= DRAFT_AFTER) yield* draft(sessionID)
          if (before && !ChecklistModel.finished(before.steps) && current.unchanged >= REVIEW_AFTER)
            yield* review(sessionID, before)
          const plan = yield* read(sessionID)
          if (!current.unseen || plan === undefined) return
          current.unseen = false
          event.messages.push({
            text: REMINDER.replace("${tool}", TodoTool.name).replace("${checklist}", () =>
              ChecklistModel.render(plan.steps),
            ),
            metadata: { source: "checklist" },
          })
        }),
      ),
    )

    yield* ctx.session.hook("experimental.idle", (event) =>
      quietly(
        event.sessionID,
        Effect.gen(function* () {
          const sessionID = event.sessionID
          const current = run(sessionID)
          const worked = current.unchanged > 0 || current.called
          count(current)
          if (!(yield* eligible(sessionID))) return
          const waiting = event.background.filter((item) => item.sessionID === sessionID)
          const plan = yield* read(sessionID)
          // An agent that hands its work to subagents ends its turn after one step.
          if (plan === undefined && waiting.length > 0 && !current.drafted && current.steps > 0) yield* draft(sessionID)
          if (plan && worked && !ChecklistModel.finished(plan.steps)) {
            // The reply that ends a turn is itself the result of steps such as "Report what was found".
            if (waiting.length === 0) current.work++
            yield* review(sessionID, plan)
          }
          const left = yield* read(sessionID)
          current.background =
            left && !ChecklistModel.finished(left.steps) && waiting[0]
              ? background(waiting[0], yield* Clock.currentTimeMillis)
              : undefined
        }),
      ),
    )

    yield* ctx.event
      .subscribe({
        types: [
          "session.execution.started",
          "session.execution.succeeded",
          "session.execution.interrupted",
          "session.execution.failed",
          "session.revert.committed",
          "session.deleted",
        ],
      })
      .pipe(
        Stream.runForEach((event) => {
          const sessionID = event.data.sessionID
          return quietly(
            sessionID,
            Effect.gen(function* () {
              if (event.type === "session.deleted") {
                runs.delete(sessionID)
                return yield* ctx.storage.remove(PREFIX + sessionID)
              }
              // The list describes work the history no longer holds.
              if (event.type === "session.revert.committed") {
                runs.delete(sessionID)
                return yield* clear(sessionID)
              }
              const current = run(sessionID)
              current.calls.clear()
              if (event.type === "session.execution.started") {
                current.phase = "running"
                current.background = undefined
                return yield* refresh(sessionID)
              }
              if (event.type !== "session.execution.succeeded") current.background = undefined
              current.phase = current.background ? "background" : "stopped"
              yield* refresh(sessionID)
              if (event.type !== "session.execution.succeeded") return
              // Starting a subagent proves nothing; its finished run does.
              const parentID = (yield* ctx.session.get({ sessionID })).parentID
              if (parentID === undefined) return
              const parent = run(parentID)
              parent.work++
              parent.unchanged++
            }),
          )
        }),
        Effect.forkScoped({ startImmediately: true }),
      )
  }),
}

/** Whether a call finished work: not one that failed, exited with an error, or only started something. */
function succeeded(event: ToolHooks["execute.after"]) {
  if (event.status !== "completed" || event.tool === "subagent") return false
  // A script's own calls each count, so the script counts only when it made none.
  if (event.script !== undefined) return event.script.result.ok && event.script.calls.length === 0
  const metadata = event.result.metadata
  if (metadata === undefined) return true
  if (metadata.status === "running" || metadata.timeout === true) return false
  return typeof metadata.exit !== "number" || metadata.exit === 0
}

function background(work: SessionIdleBackground, started: number): Checklist.Activity {
  if (work.kind === "subagent") return { tool: "subagent", detail: work.description, described: true, started }
  if (work.kind === "shell") return ChecklistModel.activity("shell", { command: work.command }, started)
  return { tool: work.kind, described: false, started }
}
