import { describe, expect } from "bun:test"
import { Effect, Layer, Option, Schedule, Schema } from "effect"
import { Message, type TextRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "../../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { ChecklistPlugin } from "@opencode/core/plugin/checklist"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Checklist } from "@opencode/schema/checklist"
import { UNATTENDED, type SessionMetadata } from "@opencode/schema/session-metadata"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { languageModel } from "../../../ai/test/lib/model"

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("Done.", "work") })
const it = testEffect(
  Layer.merge(
    llmLayer,
    AppNodeBuilder.build(LayerNode.group([Session.node, LocationServiceMap.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      Watcher.node.replace(Watcher.configured({ enabled: false })),
      LayerNodePlatform.aiClient.replace(llmLayer),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "checklist",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 200_000, output: 32_000 },
                },
              ),
            ),
        }),
      ),
    ]),
  ),
)

const model = Model.Ref.make({ id: Model.ID.make("checklist"), providerID: Provider.ID.make("test") })
const DRAFT =
  '{"title":"I will fix the parser.","steps":[{"content":"Read the parser","done":true},{"content":"Fix it"},{"content":"Report back"}]}'

describe("checklist plugin", () => {
  it.live("drafts a list after two steps with tools and closes it from finished work", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const llm = yield* script({ rounds: 3, draft: DRAFT, reviews: ['{"done":[2,3],"current":null}'] })
      yield* prompt(session.id, "Fix the parser")

      expect(llm.asked()).toEqual(["draft", "review"])
      // Its own questions offer the chat's tools, so they read the chat's prompt cache.
      expect(llm.tools()).toHaveLength(1)
      expect(yield* list(session.id)).toMatchObject({
        title: "I will fix the parser.",
        steps: [
          { content: "Read the parser", status: "completed" },
          { content: "Fix it", status: "completed" },
          { content: "Report back", status: "completed" },
        ],
      })
      // The model is told about the list it did not write, once.
      expect(yield* notices(session.id)).toHaveLength(1)
    }),
  )

  it.live("asks nothing for a quick question", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const llm = yield* script({ rounds: 1, draft: DRAFT, reviews: [] })
      yield* prompt(session.id, "Which files are here?")
      expect(llm.asked()).toEqual([])
      expect(yield* list(session.id)).toBeUndefined()
    }),
  )

  it.live("keeps steps open that only failed calls stand behind", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const llm = yield* script({
        rounds: 3,
        tool: { name: "read", input: { path: "missing.ts" } },
        draft: DRAFT,
        reviews: ['{"done":[1,2,3],"current":null}'],
      })
      yield* prompt(session.id, "Fix the parser")
      expect(llm.asked()).toEqual(["draft", "review"])
      // The reply that ended the turn backs one step; nothing backs the others.
      expect((yield* list(session.id))?.steps.map((step) => step.status)).toEqual([
        "completed",
        "in_progress",
        "pending",
      ])
    }),
  )

  it.live("does not let todowrite complete steps before any work", () =>
    Effect.gen(function* () {
      const session = yield* project()
      yield* script({
        rounds: 1,
        tool: {
          name: "todowrite",
          input: {
            title: "I will ship it.",
            todos: ["Build", "Test", "Ship"].map((content) => ({ content, status: "completed" })),
          },
        },
        draft: DRAFT,
        reviews: [],
      })
      yield* prompt(session.id, "Ship it")
      expect(yield* list(session.id)).toMatchObject({
        title: "I will ship it.",
        steps: [{ status: "in_progress" }, { status: "pending" }, { status: "pending" }],
      })
      const messages = JSON.stringify(
        yield* Session.Service.use((s) => s.messages({ sessionID: session.id, order: "asc" })),
      )
      expect(messages).toContain("Still open, because no tool call has succeeded")
    }),
  )

  it.live("clears a finished list on the next prompt", () =>
    Effect.gen(function* () {
      const session = yield* project()
      yield* script({ rounds: 3, draft: DRAFT, reviews: ['{"done":[2,3]}'] })
      yield* prompt(session.id, "Fix the parser")
      expect(yield* list(session.id)).toBeDefined()
      yield* script({ rounds: 0, draft: DRAFT, reviews: [] })
      yield* prompt(session.id, "Thanks")
      expect(yield* list(session.id)).toBeUndefined()
    }),
  )

  it.live("stops asking after two unusable replies", () =>
    Effect.gen(function* () {
      const session = yield* project()
      const llm = yield* script({ rounds: 20, draft: DRAFT, reviews: ["Going well.", "Still going well."] })
      yield* prompt(session.id, "Fix the parser")
      expect(llm.asked()).toEqual(["draft", "review", "review"])
      expect((yield* list(session.id))?.steps[1]?.status).toBe("in_progress")
    }),
  )

  for (const scenario of [
    { name: "a helper", input: { agent: Agent.ID.make("general"), child: true }, offered: false },
    { name: "a thread", input: { agent: Agent.ID.make("build"), child: true }, offered: true },
    { name: "an unattended session", input: { metadata: { [UNATTENDED]: true } }, offered: false },
  ])
    it.live(`${scenario.offered ? "covers" : "leaves out"} ${scenario.name}`, () =>
      Effect.gen(function* () {
        const session = yield* project(scenario.input)
        const llm = yield* script({ rounds: 3, draft: DRAFT, reviews: ['{"done":[2,3]}'] })
        yield* prompt(session.id, "Fix the parser")
        expect(llm.asked()).toEqual(scenario.offered ? ["draft", "review"] : [])
        expect(llm.offered()).toBe(scenario.offered)
        expect((yield* list(session.id)) !== undefined).toBe(scenario.offered)
      }),
    )

  it.live("removes the list with its session", () =>
    Effect.gen(function* () {
      const session = yield* project()
      yield* script({ rounds: 3, draft: DRAFT, reviews: ['{"done":[]}'] })
      yield* prompt(session.id, "Fix the parser")
      expect(yield* list(session.id)).toBeDefined()
      yield* Session.Service.use((sessions) => sessions.remove(session.id))
      yield* list(session.id).pipe(
        Effect.repeat({ until: (value) => value === undefined, schedule: Schedule.spaced("10 millis") }),
        Effect.timeout("10 seconds"),
      )
    }),
  )
})

/** Answers with `rounds` tool calls and then text; drafts and reviews from their own scripts. */
const script = Effect.fnUntraced(function* (input: {
  rounds: number
  tool?: { name: string; input: unknown }
  draft: string
  reviews: ReadonlyArray<string>
}) {
  const asked: string[] = []
  const reviews = [...input.reviews]
  const seen = { calls: 0, offered: false, tools: new Set<string>() }
  const llm = yield* TestLLM.Test
  yield* llm.serve((request: TextRequest) => {
    const last = Message.text(request.messages.at(-1)!)
    seen.tools.add(request.tools.map((tool) => tool.name).join(","))
    if (last.includes("Write the task checklist")) {
      asked.push("draft")
      return TestLLM.text(input.draft, "draft")
    }
    if (last.includes("Check the task checklist")) {
      asked.push("review")
      return TestLLM.text(reviews.shift() ?? "{}", "review")
    }
    seen.offered = request.tools.some((tool) => tool.name === "todowrite")
    if (seen.calls >= input.rounds) return TestLLM.text("Done.", "work")
    const tool = input.tool ?? { name: "glob", input: { pattern: "*" } }
    return TestLLM.toolCall(`call-${seen.calls++}`, tool.name, tool.input)
  })
  return { asked: () => asked, offered: () => seen.offered, tools: () => [...seen.tools].filter(Boolean) }
})

const prompt = Effect.fnUntraced(function* (sessionID: Session.ID, text: string) {
  const sessions = yield* Session.Service
  yield* sessions.prompt({ sessionID, text })
  yield* sessions.wait(sessionID)
})

const notices = (sessionID: Session.ID) =>
  Session.Service.use((sessions) => sessions.messages({ sessionID, order: "asc" })).pipe(
    Effect.map((messages) =>
      messages.filter((message) => message.type === "synthetic" && message.metadata?.source === "checklist"),
    ),
  )

const decode = Schema.decodeUnknownOption(Checklist.Plan)
const list = (sessionID: Session.ID) =>
  KV.Service.use((kv) => PluginHost.storage(kv, ChecklistPlugin.Plugin.id).get(`session:${sessionID}`)).pipe(
    Effect.map((value) => Option.getOrUndefined(decode(value))),
  )

const project = Effect.fnUntraced(function* (
  input: { agent?: Agent.ID; child?: boolean; metadata?: SessionMetadata } = {},
) {
  const tmp = yield* tmpdirScoped()
  const sessions = yield* Session.Service
  const location = { directory: AbsolutePath.make(tmp.path) }
  const top = { location, title: "Checklist session", agent: Agent.ID.make("build"), model, metadata: input.metadata }
  const parent = yield* sessions.create(top)
  if (!input.child) return parent
  return yield* sessions.create({ parentID: parent.id, title: "Child", agent: input.agent ?? top.agent, model })
})
