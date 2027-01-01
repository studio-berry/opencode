export * as LoopThread from "./thread.js"

import { Agent } from "@opencode/schema/agent"
import type { Session as SessionSchema } from "@opencode/schema/session"
import { Effect } from "effect"
import { Agent as Agents } from "../../agent.js"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import { Session } from "../../session.js"
import { SessionStore } from "../../session/store.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { OrchestratorPlugin } from "../orchestrator.js"
import { LoopModel } from "./model.js"

const LOOP = Agent.ID.make("loop")

/**
 * Fork-only. `/loop <goal>` in a chat the orchestrator leads: the chat keeps its agent, and the loop runs in a thread
 * under it, which reports back when it goes idle as any subagent does. In a thread, `/loop` runs in place.
 */
export const make = Effect.gen(function* () {
  const sessions = yield* Session.Service
  const store = yield* SessionStore.Service
  const agents = yield* Agents.Service
  const models = yield* Model.Service
  const config = yield* Config.Service
  const jobs = yield* SubagentJob.Service

  return {
    /** Whether the orchestrator leads this session, so a loop started here gets a thread. */
    leads: Effect.fn("LoopThread.leads")(function* (sessionID: SessionSchema.ID) {
      const session = yield* sessions.get(sessionID)
      if (session.parentID !== undefined) return false
      return (yield* agents.select(session.agent)).id === OrchestratorPlugin.ID
    }),
    start: Effect.fn("LoopThread.start")(function* (
      sessionID: SessionSchema.ID,
      goal: string,
      /** Runs on the new thread before its loop starts. */
      prepare: (thread: SessionSchema.ID) => Effect.Effect<void> = () => Effect.void,
    ) {
      const parent = yield* sessions.get(sessionID)
      const available = yield* models.available()
      const agent = yield* agents.resolve(LOOP)
      const own =
        agent &&
        OrchestratorPlugin.startModel({
          agent,
          available,
          experimental: Config.latest(yield* config.entries(), "experimental"),
        })
      const model = OrchestratorPlugin.subagentModel({
        named: own,
        parent: parent.model ?? (yield* store.lastModel(parent.id)),
        available,
      })
      const title = goal.length > 60 ? `${goal.slice(0, 59).trimEnd()}…` : goal
      const child = yield* sessions.create({ parentID: parent.id, title, agent: LOOP, model })
      yield* prepare(child.id)
      yield* sessions
        .command({ sessionID: child.id, command: "loop", text: LoopModel.goalText(goal) })
        .pipe(Effect.tapError(() => sessions.remove(child.id).pipe(Effect.ignore)))
      yield* jobs.start({
        kind: "subagent",
        parentSessionID: parent.id,
        childSessionID: child.id,
        agent: LOOP,
        description: title,
      })
      return child.id
    }),
  }
})
