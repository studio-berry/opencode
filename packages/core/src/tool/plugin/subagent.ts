export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { CodeModeAgents } from "../../codemode/agents.js"
import { Config } from "../../config.js"
import { Job } from "../../job.js"
import { Model } from "../../model.js"
import { Permission } from "../../permission.js"
import { LoopModel } from "../../plugin/loop/model.js"
import { OrchestratorPlugin } from "../../plugin/orchestrator.js"
import { ThreadMessage } from "../../plugin/thread-message.js"
import { Session } from "../../session.js"
import { SessionSchema } from "../../session/schema.js"
import { SessionStore } from "../../session/store.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentJob } from "../../session/subagent-job.js"

export const name = "subagent"

export const backgroundResult = (sessionID: SessionSchema.ID) => ({
  sessionID,
  status: "running" as const,
  output: [
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it goes idle.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "The type of specialized agent to use for this task. If the user asks for a subagent by a name that is not one of the available subagents, they most likely mean a model: pick a suitable agent and pass the name through the model parameter instead.",
  }),
  description: Schema.String.annotate({ description: "A short 3-5 word label for the task, displayed to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent to perform" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'NEVER set this unless the user explicitly asks for a particular model or variant. It must be a chat model; image and decision models can\'t run subagents. The value is written as "providerID/modelID", or "providerID/modelID#variant" to include a variant, or "small" for the configured small model. Do not guess the ID: look the model up with the models tool, filtering to your own provider first.',
  }),
  effort: Schema.optionalKey(Schema.Literals(OrchestratorPlugin.EFFORTS)).annotate({
    description: OrchestratorPlugin.EFFORT_DESCRIPTION,
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description: "Send a follow-up to an existing subagent, running or finished. Omit to start a new one.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literal("running"),
  output: Schema.String,
})
export const description = [
  "Spawns an agent in a child session to work on the specified task.",
  'Subagents always run in the background: the call returns immediately with a sessionID, and you receive a `<background-result kind="subagent">` message when the child goes idle.',
  "Keep working on non-overlapping tasks, or briefly tell the user what you launched and end your response. Do not sleep, poll, or proactively check on the child's progress.",
  "New child sessions start with fresh context, so include all relevant context and instructions when you don't pass a sessionID.",
  "Pass the returned sessionID to continue that specific child conversation. A follow-up to a running child joins its current run.",
].join("\n")

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const store = yield* SessionStore.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service

    // Fork-only: "small" names the small tier (`experimental.small_model`), as `experimental.agent_tiers` does.
    const resolveModel = (input: string, from: Model.Ref | undefined) =>
      input === OrchestratorPlugin.SMALL_TIER
        ? Effect.flatMap(config.entries(), (entries) => {
            const configured = Config.latest(entries, "experimental")?.small_model
            if (configured === undefined)
              return Effect.fail(
                new ToolFailure({
                  message:
                    'No small model is configured. Omit model to use your own, or set "experimental.small_model".',
                }),
              )
            const ref = OrchestratorPlugin.small(configured)
            // A small model the user set in config is their selection, whatever the session runs on.
            return resolveModelRef(models, `${ref.providerID}/${ref.id}`, undefined)
          })
        : resolveModelRef(models, input, from)

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) =>
            Effect.gen(function* () {
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              const limit = yield* SubagentDepth.reached(parent, sessions, config).pipe(
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                ),
              )
              if (limit !== undefined)
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${limit}). Increase "experimental.subagent_depth" to allow nested subagents.`,
                })
              const agent = yield* agents.resolve(input.agent)
              if (agent === undefined) return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}` })
              // Fork-only: the orchestrator also starts threads on the primary agents it lists.
              if (!OrchestratorPlugin.startable(agent, context.agent))
                return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  ...Permission.invocation(context),
                })
                .pipe(Effect.mapError((error) => new ToolFailure({ message: `Subagent denied: ${agent.id}`, error })))

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              // A Code Mode agent() child is closed when its call returns and can't be prompted again; refuse it
              // before switching its agent or model so a closed child is left as it was.
              if (
                existing !== undefined &&
                (CodeModeAgents.isClosedWorker(existing.id, existing.metadata) ||
                  CodeModeAgents.isStopping(existing.id))
              )
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is a closed Code Mode agent() child and can't be continued. Start a new subagent instead (omit sessionID).`,
                })
              // A session that never named a model keeps its subagents on the one its last step ran on.
              const from = parent.model ?? (yield* store.lastModel(parent.id))
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model, from)
              const available = yield* models.available()
              const own = OrchestratorPlugin.ownModel({
                agent,
                available,
                experimental: Config.latest(yield* config.entries(), "experimental"),
              })
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                const named = override ?? (switched ? own : undefined)
                const current = existing.model ?? (yield* store.lastModel(existing.id))
                const model =
                  named === undefined && input.effort === undefined
                    ? undefined
                    : OrchestratorPlugin.subagentModel({
                        named,
                        parent: current,
                        available,
                        effort: input.effort,
                      })
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const model = OrchestratorPlugin.subagentModel({
                named: override ?? own,
                parent: from,
                available,
                effort: input.effort,
              })
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                  })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new ToolFailure({
                          message:
                            error._tag === "Session.FolderNotFoundError"
                              ? error.message
                              : `Parent session not found: ${context.sessionID}`,
                          error,
                        }),
                    ),
                  ))

              // A child that is not draining yet must be admitted without waking: the job's resume
              // owns the start, so the period cannot run before its boundary is registered.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              yield* context.progress({ sessionID: child.id, status: "running" })

              // Fork-only: a loop is more than its agent, so a thread that becomes one starts through `/loop`.
              const loop = agent.id === "loop" && existing?.agent !== agent.id
              if (loop)
                yield* sessions
                  .command({ sessionID: child.id, command: "loop", text: LoopModel.goalText(input.prompt) })
                  .pipe(
                    Effect.tapError(() =>
                      existing === undefined ? sessions.remove(child.id).pipe(Effect.ignore) : Effect.void,
                    ),
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Failed to start the loop: ${error.message}`, error }),
                    ),
                  )

              // Fork-only: the user reads a thread, so what the orchestrator writes there is marked as its own.
              const steer =
                existing !== undefined &&
                context.agent === OrchestratorPlugin.ID &&
                OrchestratorPlugin.THREADS.has(agent.id)
              if (!loop && steer)
                yield* sessions
                  .synthetic({
                    sessionID: child.id,
                    ...ThreadMessage.make(
                      { sessionID: parent.id, title: parent.title, agent: context.agent, message: input.prompt },
                      { steer },
                    ),
                    ...(running ? {} : { resume: false }),
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Failed to message thread: ${child.id}`, error }),
                    ),
                  )
              if (!loop && !steer)
                yield* sessions
                  .prompt({
                    sessionID: child.id,
                    text:
                      existing === undefined
                        ? ["You are a subagent spawned by another session.", input.prompt].join("\n")
                        : input.prompt,
                    ...(running ? {} : { resume: false }),
                  })
                  .pipe(
                    Effect.mapError(
                      (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                    ),
                  )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              yield* subagents.start(recovery)
              return backgroundResult(child.id)
            }).pipe(
              Effect.map((output) => ({
                output,
                content: output.output,
                metadata: { sessionID: output.sessionID, status: output.status },
              })),
            ),
        }),
      )
      .pipe(Effect.orDie)

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const selected = yield* agents.resolve(event.agent)
        if (!selected) return
        const available = (yield* agents.list())
          .filter(
            (agent) =>
              OrchestratorPlugin.startable(agent, event.agent) &&
              !agent.hidden &&
              Permission.evaluate(name, agent.id, selected.permissions).effect !== "deny",
          )
          .toSorted((a, b) => a.id.localeCompare(b.id))
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}

/** A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model. */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
  from?: Model.Ref,
) {
  return yield* Model.resolveRef(models, input, from).pipe(
    Effect.mapError((error) => new ToolFailure({ message: error.reason })),
  )
})
