import { describe, expect } from "bun:test"
import { Effect } from "effect"
import type { SessionContext } from "@opencode/plugin/effect/session"
import { Bus } from "@opencode/core/bus"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ThreadMessage } from "@opencode/core/plugin/thread-message"
import { ThreadsPlugin } from "@opencode/core/plugin/threads"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { Global } from "@opencode/util/global"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Layer } from "effect"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { executeTool, toolIdentity } from "../lib/tool"

// Runs never start, so what a tool admits stays in the receiving session's inbox.
const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.succeed(
    SessionExecution.Service,
    SessionExecution.Service.of({
      active: Effect.succeed(new Set()),
      isActive: () => Effect.succeed(false),
      resume: () => Effect.void,
      wake: () => Effect.void,
      poke: () => Effect.void,
      interrupt: () => Effect.succeed(false),
      awaitIdle: () => Effect.void,
    }),
  ),
  deps: [],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      Session.node,
      SessionExecution.node,
      LocationServiceMap.node,
      SessionStore.node,
    ]),
    [SessionExecution.node.replace(executionNode), Global.node.replace(tempGlobalLayer), offlineModels],
  ),
)

const setup = Effect.gen(function* () {
  const dir = yield* tmpdirScoped()
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const sessions = yield* Session.Service
  const child = (parentID: Session.ID, agent: string, title: string) =>
    sessions.create({ parentID, agent: Agent.ID.make(agent), title })
  const chat = yield* sessions.create({ location, title: "Checkout", agent: Agent.ID.make("orchestrator") })
  const work = yield* child(chat.id, "build", 'Fix the "export" button')
  const plan = yield* child(chat.id, "plan", "Plan the new cart")
  const helper = yield* child(chat.id, "explore", "Find the callers")
  const elsewhere = yield* sessions.create({ location, title: "Other chat" })
  const stranger = yield* child(elsewhere.id, "build", "Unrelated work")
  const here = (yield* LocationServiceMap.Service).get(location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(here))
  const registry = yield* Tool.Service.pipe(Effect.provide(here))
  const hooks = yield* PluginHooks.Service.pipe(Effect.provide(here))
  const run = (sessionID: Session.ID, agent: string, name: string, input: Record<string, unknown>) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      agent: Agent.ID.make(agent),
      call: { type: "tool-call", id: `call-${name}`, name, input },
    })
  const inbox = (sessionID: Session.ID) => Effect.orDie(sessions.inbox(sessionID))
  return { sessions, chat, work, plan, helper, stranger, hooks, run, inbox }
})

describe("ThreadsPlugin", () => {
  it.live("lists the chat's other threads, without helpers or other chats", () =>
    Effect.gen(function* () {
      const { work, plan, run } = yield* setup
      const result = yield* run(work.id, "build", ThreadsPlugin.LIST, {})
      expect(result.output).toEqual([{ sessionID: plan.id, title: "Plan the new cart", type: "Plan", status: "idle" }])
    }),
  )

  it.live("delivers a thread's message to another thread as its own, never as the user's", () =>
    Effect.gen(function* () {
      const { work, plan, run, inbox } = yield* setup
      const result = yield* run(work.id, "build", ThreadsPlugin.MESSAGE, {
        sessionID: plan.id,
        message: "I renamed `total` to `sum`.",
      })
      expect(result).toMatchObject({
        status: "completed",
        output: { sessionID: plan.id, delivered: true },
        metadata: { sessionID: plan.id, name: "Plan the new cart" },
      })
      const items = yield* inbox(plan.id)
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        type: "synthetic",
        delivery: "steer",
        payload: {
          description: 'Message from Fix the "export" button',
          metadata: {
            source: ThreadMessage.SOURCE,
            sessionID: work.id,
            title: 'Fix the "export" button',
            agent: "build",
          },
        },
      })
      const text = (items[0] as { payload: { text: string } }).payload.text
      expect(text).toStartWith(
        `<thread-message sessionID="${work.id}" title="Fix the &quot;export&quot; button" type="Work">\nI renamed \`total\` to \`sum\`.\n</thread-message>\n`,
      )
      expect(text).toContain("not the user")
    }),
  )

  it.live("reaches only another thread of the same chat", () =>
    Effect.gen(function* () {
      const { chat, work, helper, stranger, run, inbox } = yield* setup
      const send = (from: Session.ID, agent: string, sessionID: Session.ID) =>
        run(from, agent, ThreadsPlugin.MESSAGE, { sessionID, message: "hello" })
      for (const target of [chat.id, work.id, helper.id, stranger.id]) {
        expect((yield* send(work.id, "build", target)).status).toBe("error")
        expect(yield* inbox(target)).toHaveLength(0)
      }
      expect((yield* send(chat.id, "orchestrator", work.id)).status).toBe("error")
      expect((yield* send(helper.id, "explore", work.id)).status).toBe("error")
      expect(yield* inbox(work.id)).toHaveLength(0)
    }),
  )

  it.live("stops threads that keep messaging each other until someone prompts again", () =>
    Effect.gen(function* () {
      const { sessions, chat, work, plan, run } = yield* setup
      const send = run(work.id, "build", ThreadsPlugin.MESSAGE, { sessionID: plan.id, message: "again" })
      for (let sent = 0; sent < ThreadsPlugin.MAX_MESSAGES; sent++) expect((yield* send).status).toBe("completed")
      const refused = yield* send
      expect(refused.error?.message).toContain("which is the limit")
      yield* sessions.prompt({ sessionID: chat.id, text: "Carry on", resume: false })
      expect((yield* send).status).toBe("completed")
    }),
  )

  it.live("offers the tools to threads only", () =>
    Effect.gen(function* () {
      const { chat, work, plan, helper, hooks } = yield* setup
      const offered = (sessionID: Session.ID, agent: string) =>
        Effect.gen(function* () {
          const event = {
            sessionID,
            agent: Agent.ID.make(agent),
            model: { id: "m", providerID: "p" },
            system: [],
            messages: [],
            options: {},
            tools: {
              read: { description: "", input: {} },
              [ThreadsPlugin.LIST]: { description: "", input: {} },
              [ThreadsPlugin.MESSAGE]: { description: "", input: {} },
            },
          } as unknown as SessionContext
          yield* hooks.trigger("session", "context", event)
          return Object.keys(event.tools)
        })
      expect(yield* offered(work.id, "build")).toEqual(["read", ThreadsPlugin.LIST, ThreadsPlugin.MESSAGE])
      expect(yield* offered(plan.id, "plan")).toEqual(["read", ThreadsPlugin.LIST, ThreadsPlugin.MESSAGE])
      expect(yield* offered(helper.id, "explore")).toEqual(["read"])
      expect(yield* offered(chat.id, "orchestrator")).toEqual(["read"])
      // `default_agent: build` leads a chat on a thread agent, which is still no thread.
      expect(yield* offered(chat.id, "build")).toEqual(["read"])
    }),
  )

  it.live("marks the orchestrator's follow-up to a thread as its own, and keeps a helper's as a prompt", () =>
    Effect.gen(function* () {
      const { chat, work, helper, run, inbox } = yield* setup
      const steer = (agent: string, sessionID: Session.ID) =>
        run(chat.id, "orchestrator", SubagentTool.name, {
          agent,
          sessionID,
          description: "Follow up",
          prompt: "Skip the tests",
        })
      expect((yield* steer("build", work.id)).status).toBe("completed")
      expect((yield* steer("explore", helper.id)).status).toBe("completed")
      const [message] = yield* inbox(work.id)
      expect(message).toMatchObject({
        type: "synthetic",
        payload: {
          metadata: { source: ThreadMessage.SOURCE, sessionID: chat.id, title: "Checkout", agent: "orchestrator" },
        },
      })
      expect((message as { payload: { text: string } }).payload.text).toContain("message_parent")
      expect((yield* inbox(helper.id)).map((item) => item.type)).toEqual(["user"])
    }),
  )
})
