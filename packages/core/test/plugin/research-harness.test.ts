import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { TestLLM } from "../../../ai/test/lib/testing"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { Context, Effect, Layer } from "effect"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { researchApp } from "../lib/research"

// The same scripted lead under each harness setting, through core's session runner: it does all of the work itself and
// submits the answer. The minimal harness accepts it; the current one sends it to the writer, and its writer to a critic.

const e2e = testEffect(Layer.empty)
const VARIABLE = "OPENCODE_RESEARCH_HARNESS"
const TRUTH = "The orchard yield was 16.8 tonnes per hectare in 2023."

/** Tool names in a request, namespaces flattened as the model sees them. */
const names = (
  tools: ReadonlyArray<{ readonly name: string; readonly type?: string; readonly tools?: any }>,
): string[] =>
  tools.flatMap((tool) =>
    tool.type === "namespace" ? names(tool.tools).map((name) => `${tool.name}_${name}`) : [tool.name],
  )

const play = (setting: "current" | "minimal") =>
  Effect.gen(function* () {
    const before = process.env[VARIABLE]
    process.env[VARIABLE] = setting
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (before === undefined) delete process.env[VARIABLE]
        else process.env[VARIABLE] = before
      }),
    )
    const directory = (yield* tmpdirScoped("opencode-research-harness-")).path
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "paper.md"), `# Orchards\n\n${TRUTH}\n`))
    const { app, llm, location } = yield* researchApp(directory)
    const sessions = Context.get(app, Session.Service)
    let count = 0
    const use = (name: string, input: unknown) => TestLLM.toolCall(`call-${(count += 1)}`, name, input)
    const find = (pattern: RegExp, text: string) => {
      const found = pattern.exec(text)
      if (found === null) throw new Error(`no ${pattern} in: ${text}`)
      return found[1]!
    }
    let claim = ""
    const compose = () => use("research_answer", { sentences: [{ text: TRUTH, claim }] })
    const steps: Record<string, ((text: string) => ReturnType<typeof use>)[]> = {
      research: [
        () =>
          use("research_protocol", {
            question: "What was the orchard yield in 2023?",
            scope: { in: [], out: [] },
            subquestions: [{ id: "whole", text: "What was the orchard yield in 2023?" }],
            criteria: [],
            plan: "Read the paper.",
            effort: "deep",
          }),
        () => use("library_add", { file: "paper.md" }),
        () => use("library_sources", {}),
        (text) => use("evidence_quote", { address: `${find(/\b([a-z0-9]{4,12})\b(?=[^\n]*n\.d\.)/, text)}:1/p1/s1` }),
        (text) =>
          use("evidence_claim", {
            text: TRUTH,
            subquestion: "whole",
            evidence: [{ fragment: find(/(fragment-[0-9a-f]{16})/, text), role: "supports" }],
          }),
        (text) => {
          claim = find(/(claim-[0-9a-f]{16})/, text)
          return use("research_status", {})
        },
        compose,
      ],
      writer: [compose],
    }
    const results: { readonly agent: string; readonly failed: boolean; readonly text: string }[] = []
    yield* llm.serve((request) => {
      const agent = request.model.id
      const message = request.messages.at(-1)
      if (message?.role === "tool") {
        const result = (message.content as unknown as { result: { type: string; value: unknown } }[]).at(-1)!.result
        const { value } = result
        const text = Array.isArray(value)
          ? value.map((part: { text?: string }) => part.text ?? "").join("\n")
          : typeof value === "string"
            ? value
            : JSON.stringify(value)
        results.push({ agent, failed: result.type === "error", text })
      }
      return (
        steps[agent]?.shift()?.(results.at(-1)?.text ?? "") ?? TestLLM.text("Done.", `${agent}-done-${(count += 1)}`)
      )
    })
    const lead = yield* sessions.create({
      location,
      agent: Agent.ID.make("research"),
      model: Model.Ref.make({ id: Model.ID.make("lead"), providerID: Provider.ID.make("test") }),
      metadata: { unattended: true },
    })
    yield* sessions.prompt({ sessionID: lead.id, text: "Research this question." })
    yield* sessions.wait(lead.id)
    if (setting === "current") {
      const writer = yield* sessions.create({ parentID: lead.id, agent: Agent.ID.make("writer") })
      yield* sessions.prompt({ sessionID: writer.id, text: "Compose the answer." })
      yield* sessions.wait(writer.id)
    }
    const requests = yield* llm.requests()
    const first = requests.find((request) => request.model.id === "research")!
    return { results, first: JSON.stringify(first), tools: names(first.tools as never) }
  })

describe("the harness setting, through the session runner", () => {
  e2e.live(
    "minimal: the lead works alone, hears the clock, and its answer is accepted with no critic",
    () =>
      Effect.gen(function* () {
        const { results, first, tools } = yield* play("minimal")
        expect(results.filter((item) => item.failed)).toEqual([])
        expect(results).toHaveLength(7)
        for (const item of results.slice(0, -1))
          expect(item.text).toContain("Clock: 0 of 60 minutes used. Searching and reading end at minute 54.")
        expect(results[5]!.text).toContain("critic not required")
        expect(results[5]!.text).toContain("nothing is open")
        const answer = results.at(-1)!.text
        expect(answer).toContain(TRUTH)
        expect(answer).toContain("This run did not require a critic")
        expect(answer).not.toContain("Clock:")
        expect(first).toContain("you decide how to use it")
        expect(first).not.toContain("Work by these skills.")
        expect(tools).toContain("subagent")
        expect(tools).toContain("research_answer")
        expect(tools).not.toContain("shell")
      }),
    60_000,
  )

  e2e.live(
    "current: the same lead is sent to the writer, and the writer to a critic, with no clock",
    () =>
      Effect.gen(function* () {
        const { results, first } = yield* play("current")
        const failed = results.filter((item) => item.failed)
        expect(failed.map((item) => item.agent)).toEqual(["research", "writer"])
        expect(failed[0]!.text).toContain("Only the writer composes")
        expect(failed[1]!.text).toContain("the critic has not judged")
        expect(results.some((item) => item.text.includes("Clock:"))).toBe(false)
        expect(results[5]!.text).toContain("has no critic's pass")
        expect(first).toContain("Work by these skills.")
      }),
    60_000,
  )
})
