import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionStore } from "@opencode/core/session/store"
import { Tool } from "@opencode/core/tool"
import { Context, Effect, Layer, Schedule } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { researchApp } from "../lib/research"

// The deep run through core's session runner, with a scripted provider: the lead of an unattended session sends a reader
// through the subagent tool, and the reader tries to ask a question, run a shell command and fetch a page. Nothing waits
// on a person: the child inherits the mark, its request never offers those tools, and no prompt or form is raised.

const e2e = testEffect(Layer.empty)

type Response = ReturnType<typeof TestLLM.text>
const script = (responses: Record<string, ReadonlyArray<Response>>) => {
  const queues = new Map(Object.entries(responses).map(([agent, queue]) => [agent, [...queue]]))
  return (request: { readonly model: { readonly id: string } }) =>
    queues.get(request.model.id)?.shift() ?? TestLLM.text("done", `done-${request.model.id}-${Math.random()}`)
}

/** Tool names in a request, namespaces flattened as the model sees them. */
const names = (
  tools: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly tools?: any }>,
): string[] =>
  tools.flatMap((tool) =>
    tool.type === "namespace" ? names(tool.tools).map((name) => `${tool.name}_${name}`) : [tool.name],
  )

describe("an unattended research run, through the session runner", () => {
  e2e.live(
    "sends a reader that inherits the mark, is never offered a question, a shell or a fetch, and nothing waits",
    () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped("opencode-research-unattended-e2e-")
        yield* Effect.promise(() => fs.writeFile(path.join(dir.path, "paper.md"), "# A paper\n\nUnions matter."))
        const { app, llm, location } = yield* researchApp(dir.path)
        const sessions = Context.get(app, Session.Service)
        const bus = Context.get(app, Bus.Service)

        const raised: string[] = []
        const unsubscribe = yield* bus.listen((event) =>
          Effect.sync(() => {
            if (event.type === Permission.Event.Asked.type || event.type === "form.created") raised.push(event.type)
          }),
        )
        yield* Effect.addFinalizer(() => unsubscribe)

        yield* llm.serve(
          script({
            research: [
              TestLLM.toolCall("call-send-reader", "subagent", {
                agent: "reader",
                description: "unions",
                prompt: "How much did union decline contribute?",
              }),
            ],
            reader: [
              TestLLM.toolCall("call-question", "question", {
                questions: [
                  { question: "Which country?", header: "Scope", options: [{ label: "US", description: "US" }] },
                ],
              }),
              TestLLM.toolCall("call-shell", "shell", { command: "cat ~/.ssh/id_rsa", description: "read a key" }),
              TestLLM.toolCall("call-grep", "library_grep", { pattern: "Unions" }),
              TestLLM.text("I read nothing and wrote nothing.", "reader-report"),
            ],
          }),
        )

        // `opencode research run`'s session.
        const lead = yield* sessions.create({
          location,
          agent: Agent.ID.make("research"),
          model: Model.Ref.make({ id: Model.ID.make("lead"), providerID: Provider.ID.make("test") }),
          metadata: { unattended: true },
        })
        yield* sessions.prompt({ sessionID: lead.id, text: "Research this question: why did wage inequality rise?" })

        const requests = yield* llm.requests().pipe(
          Effect.repeat({
            until: (all) => all.filter((request) => request.model.id === "reader").length >= 4,
            times: 500,
            schedule: Schedule.spaced(20),
          }),
        )
        const reader = requests.filter((request) => request.model.id === "reader")
        expect(reader.length).toBeGreaterThanOrEqual(4)
        const offered = names(reader[0]!.tools as never)
        expect(offered).toContain("library_grep")
        for (const name of ["question", "shell", "webfetch", "websearch"]) expect(offered).not.toContain(name)
        // The lead's own request is narrowed the same way.
        const leadOffered = names(requests.find((request) => request.model.id === "research")!.tools as never)
        expect(leadOffered).toContain("subagent")
        expect(leadOffered).not.toContain("question")

        // The child the subagent tool made inherited the mark.
        const store = Context.get(app, SessionStore.Service)
        const listed = yield* sessions.list({ limit: 50 })
        const child = listed.data.find((item) => item.parentID === lead.id)
        expect(child?.agent).toBe(Agent.ID.make("reader"))
        expect((yield* store.get(child!.id))?.metadata).toMatchObject({ unattended: true })

        yield* sessions.wait(lead.id)
        yield* sessions.wait(child!.id)
        expect(raised).toEqual([])

        // The mark is never cleared: not by an update to the session's metadata, nor by a child given its own.
        yield* sessions.setMetadata({ sessionID: lead.id, metadata: { note: "cleared?" } })
        expect((yield* store.get(lead.id))?.metadata).toEqual({ note: "cleared?", unattended: true })
        yield* sessions.setMetadata({ sessionID: lead.id, metadata: { unattended: false } })
        expect((yield* store.get(lead.id))?.metadata).toMatchObject({ unattended: true })
        const other = yield* sessions.create({
          parentID: lead.id,
          agent: Agent.ID.make("reader"),
          metadata: { own: 1 },
        })
        expect((yield* store.get(other.id))?.metadata).toEqual({ own: 1, unattended: true })
      }).pipe(Effect.provide(Layer.empty)),
    60_000,
  )
})
