export * as ThreadsPlugin from "./threads.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Effect, Schema } from "effect"
import { Agent } from "../agent.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { Job } from "../job.js"
import { Session } from "../session.js"
import { SessionSchema } from "../session/schema.js"
import { SubagentJob } from "../session/subagent-job.js"
import { OrchestratorPlugin } from "./orchestrator.js"
import { ThreadMessage } from "./thread-message.js"

/**
 * Fork-only. Lets the threads of one chat (`OrchestratorPlugin.THREADS`) work together without going through the
 * orchestrator: `list_threads` names the others, and `message_thread` sends one of them a message, which reaches it at
 * its next step or wakes it when it is idle. A woken thread reports to the orchestrator as after any follow-up.
 *
 * A message is a colleague's request, fenced so the model never reads it as the user speaking. Two threads that keep
 * answering each other would spend without anyone asking, so a chat has a budget of messages between its threads that
 * a prompt in the chat or in one of its threads renews.
 */

export const LIST = "list_threads"
export const MESSAGE = "message_thread"

/** Messages the threads of one chat may send each other before someone prompts again. */
export const MAX_MESSAGES = 30

const Row = Schema.Struct({
  sessionID: SessionSchema.ID,
  title: Schema.String,
  type: Schema.String,
  status: Schema.Literals(["running", "idle"]),
})

const MessageInput = Schema.Struct({
  sessionID: SessionSchema.ID.annotate({ description: `The thread to message, from ${LIST} or a <thread-message>.` }),
  message: Schema.String.annotate({
    description:
      "What the other thread needs from you, or what you need from it, in Markdown. It has none of your context, so name files, branches and decisions. Send references, not file contents.",
  }),
})

const LIST_DESCRIPTION =
  "List the other threads of this chat, with their type and whether they are running. Use it to find the thread to message, or to check whether another thread already works on something."

const MESSAGE_DESCRIPTION = [
  "Message another thread of this chat while you keep working.",
  "Use it when your work and that thread's depend on each other: to agree on an interface, hand over a finding, warn about a file you both change, or ask what it already knows. Do not use it for progress or thanks, and do not hand your own task to it.",
  `It arrives at that thread's next step and wakes it when idle. A reply, if one is needed, arrives as a <thread-message>. For the chat itself, use ${OrchestratorPlugin.MESSAGE_PARENT}.`,
].join("\n")

export const Plugin = {
  id: "opencode.threads",
  effect: Effect.fn("ThreadsPlugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const agents = yield* Agent.Service
    const jobs = yield* Job.Service
    const subagents = yield* SubagentJob.Service
    /** Messages sent between the threads of each chat since its last prompt. */
    const sent = new Map<SessionSchema.ID, number>()

    const isThread = (session: SessionSchema.Info) =>
      session.agent !== undefined &&
      OrchestratorPlugin.THREADS.has(session.agent) &&
      !CodeModeAgents.isClosedWorker(session.id, session.metadata)

    /** The calling thread, its chat, and the chat's other threads. */
    const family = Effect.fn("ThreadsPlugin.family")(function* (sessionID: SessionSchema.ID) {
      const self = yield* sessions
        .get(sessionID)
        .pipe(Effect.mapError((error) => new ToolFailure({ message: `Session not found: ${sessionID}`, error })))
      const chat = self.parentID
      if (chat === undefined || !isThread(self))
        return yield* new ToolFailure({ message: "Only a thread of a chat can use this tool." })
      const children = yield* sessions
        .list({ parentID: chat, limit: 1000 })
        .pipe(Effect.mapError((error) => new ToolFailure({ message: "Could not list the threads", error })))
      return { self, chat, others: children.data.filter((item) => item.id !== self.id && isThread(item)) }
    })

    const running = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      return (yield* sessions.active).has(sessionID) || (yield* jobs.get(sessionID))?.status === "running"
    })

    yield* ctx.session.hook("prompt", (event) =>
      Effect.gen(function* () {
        if (sent.size === 0) return
        const session = yield* sessions.get(event.sessionID).pipe(Effect.option)
        sent.delete(event.sessionID)
        if (session._tag === "Some" && session.value.parentID !== undefined) sent.delete(session.value.parentID)
      }),
    )

    // Offered by agent and parent, so a session's tool list changes only when its type does.
    const shape = (event: SessionContext) =>
      Effect.gen(function* () {
        if (event.tools[LIST] === undefined && event.tools[MESSAGE] === undefined) return
        if (OrchestratorPlugin.THREADS.has(event.agent)) {
          const session = yield* sessions.get(event.sessionID).pipe(Effect.option)
          if (session._tag === "Some" && session.value.parentID !== undefined) return
        }
        delete event.tools[LIST]
        delete event.tools[MESSAGE]
      })
    yield* ctx.session.hook("context", shape)
    // The same request, so `generate` calls read the chat's prompt cache.
    yield* ctx.session.hook("generate", shape)

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: LIST,
          options: { codemode: false },
          description: LIST_DESCRIPTION,
          input: Schema.Struct({}),
          output: Schema.Array(Row),
          execute: (_, context) =>
            Effect.gen(function* () {
              const { others } = yield* family(context.sessionID)
              const rows = yield* Effect.forEach(others, (item) =>
                Effect.map(running(item.id), (active) => ({
                  sessionID: item.id,
                  title: item.title ?? "Untitled",
                  type: ThreadMessage.type(item.agent),
                  status: active ? ("running" as const) : ("idle" as const),
                })),
              )
              return {
                output: rows,
                content:
                  rows.length === 0
                    ? "This chat has no other threads."
                    : rows.map((row) => `- ${row.title} (${row.type}, ${row.status}): ${row.sessionID}`).join("\n"),
              }
            }),
        })
        editor.add({
          name: MESSAGE,
          options: { codemode: false },
          description: MESSAGE_DESCRIPTION,
          input: MessageInput,
          output: Schema.Struct({ sessionID: SessionSchema.ID, delivered: Schema.Boolean }),
          execute: (input, context) =>
            Effect.gen(function* () {
              const { self, chat, others } = yield* family(context.sessionID)
              const target = others.find((item) => item.id === input.sessionID)
              if (target === undefined)
                return yield* new ToolFailure({
                  message:
                    input.sessionID === chat
                      ? `That is the chat, not a thread. Use ${OrchestratorPlugin.MESSAGE_PARENT}.`
                      : `${input.sessionID} is not another thread of this chat. Call ${LIST} to see them.`,
                })
              const count = sent.get(chat) ?? 0
              if (count >= MAX_MESSAGES)
                return yield* new ToolFailure({
                  message: `The threads of this chat have sent each other ${MAX_MESSAGES} messages since the last prompt, which is the limit. Go on without a reply, and say in your report what is still open.`,
                })
              sent.set(chat, count + 1)
              const active = yield* running(target.id)
              yield* sessions
                .synthetic({
                  sessionID: target.id,
                  ...ThreadMessage.make({
                    sessionID: self.id,
                    title: self.title,
                    agent: context.agent,
                    message: input.message,
                  }),
                  // As in the subagent tool: the job's resume owns an idle thread's start.
                  ...(active ? {} : { resume: false }),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Could not reach ${target.id}`, error })))
              const agent = yield* agents.resolve(target.agent!)
              yield* subagents.start({
                kind: "subagent",
                parentSessionID: chat,
                childSessionID: target.id,
                agent: agent?.name ?? target.agent!,
                description: target.title ?? "Thread",
              })
              return {
                output: { sessionID: target.id, delivered: true },
                metadata: { sessionID: target.id, ...(target.title === undefined ? {} : { name: target.title }) },
                content: `Delivered to ${target.title ?? target.id}. Keep working on what does not depend on its reply.`,
              }
            }),
        })
      })
      .pipe(Effect.orDie)
  }),
}
