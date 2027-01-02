import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Add, Find, Rating, Skill } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import type { Permission } from "@opencode/schema/permission"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Ratings } from "../src/ratings.js"
import { Agents } from "../src/agents.js"
import { sources } from "../src/skills.js"
import { Missing } from "../src/missing.js"
import { Team } from "../src/team.js"
import { Tools } from "../src/tools.js"
import { Harness } from "../src/harness.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

// Issue #22: the writer sees claims and cards, never a reader's prose; every reader, critic and writer works in a
// fresh context; every receipt pins the skills its agent was given.

setDefaultTimeout(30_000)

const PAPER = [
  "# Union decline",
  "",
  "Union decline explains about a fifth of the rise in wage inequality. The rest comes from changes in the returns to education.",
  "",
  "Some argue unions mattered little. They point to trade instead.",
].join("\n")

const plan = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: ["Europe"] },
  subquestions: [
    { id: "unions", text: "How much did union decline contribute?" },
    { id: "trade", text: "How much did trade contribute?" },
  ],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast" as const,
}

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

/** Last matching rule wins, as core evaluates an agent's rules; the research rules use `*` or a whole name. */
const effect = (rules: readonly Permission.Rule[], action: string) =>
  rules.findLast((rule) => rule.action === "*" || rule.action === action)?.effect ?? "ask"

/** Every action core and the research plugin give an agent a tool by. */
const ACTIONS = [
  "shell",
  "read",
  "edit",
  "patch",
  "glob",
  "grep",
  "webfetch",
  "websearch",
  "subagent",
  "execute",
  "skill",
  "question",
  "message_parent",
  "todowrite",
  "library",
  "evidence",
  "research",
  "research_protocol",
]

/** The research agents as Agents.install leaves them, over core's orchestrator. */
function agents() {
  const all = new Map<string, { id: string; system?: string; permissions: Permission.Rule[]; [key: string]: unknown }>()
  all.set("orchestrator", { id: "orchestrator", system: "", permissions: [] })
  const editor = {
    get: (id: string) => all.get(id),
    update: (id: string, edit: (agent: any) => void) => {
      const agent = all.get(id) ?? { id, permissions: [] }
      all.set(id, agent)
      edit(agent)
    },
  }
  Agents.install(editor as never, "/project")
  return { all, editor }
}

describe("the writer's toolset", () => {
  test("its rules allow the research tools and deny everything else; only a lead may start a run", () => {
    const { all } = agents()
    const writer = all.get("writer")!.permissions
    expect(ACTIONS.filter((action) => effect(writer, action) !== "deny")).toEqual(["research"])
    for (const agent of ["reader", "critic"]) {
      const rules = all.get(agent)!.permissions
      expect(effect(rules, "subagent")).toBe("deny")
      expect(effect(rules, "research_protocol")).toBe("deny")
      expect(effect(rules, "library")).toBe("allow")
    }
    expect(effect(all.get("research")!.permissions, "research_protocol")).toBe("allow")
    expect(effect(all.get("orchestrator")!.permissions, "research_protocol")).toBe("allow")
  })

  test("config rules appended to every agent do not reach the writer once it is sealed", () => {
    const { all, editor } = agents()
    // What core's config plugin does after the research plugin: a user's `permission` block, for every agent.
    for (const agent of all.values())
      agent.permissions.push(
        { action: "*", resource: "*", effect: "allow" },
        { action: "read", resource: "*", effect: "allow" },
        { action: "webfetch", resource: "*", effect: "allow" },
      )
    expect(effect(all.get("writer")!.permissions, "read")).toBe("allow")
    Team.seal(editor as never)
    expect(ACTIONS.filter((action) => effect(all.get("writer")!.permissions, action) !== "deny")).toEqual(["research"])
    // Only the writer is sealed: the config still reaches the reader.
    expect(effect(all.get("reader")!.permissions, "read")).toBe("allow")
  })

  test("the tools the `research` permission covers are exactly the writer's and the reviewer's", async () => {
    const run = await harness()
    const covered = [...run.tools.values()]
      .filter((tool) => tool.options.permission === "research")
      .map((tool) => `research_${tool.name}`)
    expect(covered.toSorted()).toEqual([...new Set([...Team.WRITER_TOOLS, ...Team.REVIEWER_TOOLS])].toSorted())
    expect(run.tools.get("protocol").options.permission).toBe("research_protocol")
  })

  test("the writer's model request carries only its tools, whatever the rules let through", async () => {
    const run = await harness()
    const offered = Object.fromEntries(
      ["execute", "read", "webfetch", "shell", "library_read", "evidence_quote", ...Team.WRITER_TOOLS].map((name) => [
        name,
        { description: name, input: {} },
      ]),
    )
    const writer = { agent: "writer", messages: [], tools: { ...offered } }
    await run.context(writer)
    expect(Object.keys(writer.tools).toSorted()).toEqual([...Team.WRITER_TOOLS].toSorted())
    const generated = { agent: "writer", tools: { ...offered } }
    await run.generate(generated)
    expect(Object.keys(generated.tools).toSorted()).toEqual([...Team.WRITER_TOOLS].toSorted())
    const reader = { agent: "reader", messages: [], tools: { ...offered } }
    await run.context(reader)
    expect(Object.keys(reader.tools)).toEqual(Object.keys(offered))
  })

  test("a call outside the writer's tools is refused, inside a Code Mode program too", async () => {
    const run = await harness()
    for (const tool of ["read", "webfetch", "execute", "library_read", "library_grep", "evidence_quote", "subagent"])
      expect(await run.allowed({ tool, agent: "writer", codemode: tool === "library_read" })).toBe(false)
    for (const tool of Team.WRITER_TOOLS) expect(await run.allowed({ tool, agent: "writer" })).toBe(true)
    expect(await run.allowed({ tool: "library_read", agent: "reader" })).toBe(true)
  })
})

describe("the writer's brief", () => {
  test("is written by the program from the claim ids the lead named; the lead's prose is dropped", async () => {
    const run = await harness()
    const team = await run.team()
    const other = "claim-0123456789abcdef"
    const input = {
      agent: "writer",
      description: "Compose the answer",
      prompt: `Reader 1 concluded that unions explain most of the rise and wrote ${team.claim}. Also use ${other}. Reader 1 said: "Some argue unions mattered little."`,
    }
    const event = { tool: "subagent", agent: "research", sessionID: "ses-lead", input }
    expect(await run.before(event)).toBe(true)
    const prompt = (event.input as { prompt: string }).prompt
    expect(prompt).toContain(`Claims, in the order the lead gave them: ${team.claim}`)
    expect(prompt).toContain("Question: Why did wage inequality rise?")
    expect(prompt).toContain("- trade: How much did trade contribute?")
    expect(prompt).toContain("Out of scope: Europe")
    // Not the reader's conclusions, not a claim of another run, not anything else the lead wrote.
    expect(prompt).not.toContain("most of the rise")
    expect(prompt).not.toContain("Some argue")
    expect(prompt).not.toContain(other)
    // The run's gap is there in the program's words, with the id a sentence names it by.
    const gaps = Missing.states(run.store, run.store.graph(), team.run)
    expect(gaps).toHaveLength(1)
    expect(prompt).toContain(`- ${gaps[0]!.gap.objectId}: Not found: tariff schedule. Searched 1 of 1 readable source`)
    expect(prompt).not.toContain("No source here measures trade.")
    expect(Team.brief(run.store.graph(), team.run, input.prompt, gaps)).toBe(prompt)
  })

  test("a follow-up to the same writer is rewritten too", async () => {
    const run = await harness()
    const team = await run.team()
    const input = {
      agent: "writer",
      description: "Fix it",
      sessionID: "ses-writer",
      prompt: `Reader 1 says unions explain most of it; redo ${team.claim}.`,
    }
    const event = { tool: "subagent", agent: "research", sessionID: "ses-lead", input }
    expect(await run.before(event)).toBe(true)
    expect((event.input as { prompt: string }).prompt).toBe(
      Team.brief(run.store.graph(), team.run, input.prompt, Missing.states(run.store, run.store.graph(), team.run)),
    )
    expect((event.input as { prompt: string }).prompt).not.toContain("most of it")
  })

  test("is refused when the run cannot be worked out, rather than passing the lead's text on", async () => {
    const run = await harness()
    const event = {
      tool: "subagent",
      agent: "research",
      sessionID: "ses-missing",
      input: { agent: "writer", description: "Compose", prompt: "Reader 1 said X." },
    }
    expect(await run.refusal(event)).toContain("Could not tell which research run")
  })

  test("is refused when the lead names no claim of a run that holds claims", async () => {
    const run = await harness()
    await run.team()
    const event = {
      tool: "subagent",
      agent: "research",
      sessionID: "ses-lead",
      input: { agent: "writer", description: "Compose", prompt: "Reader 1 found unions explain a fifth. Write it up." },
    }
    expect(await run.before(event)).toBe(false)
  })

  test("a run with no claims gets a brief that sends the writer to its gaps", async () => {
    const run = await harness()
    const started = await run.execute("protocol", plan, "ses-lead", "research")
    const text = Team.brief(run.store.graph(), started.output.run, "Write it up.")
    expect(text).toContain("The run holds no claims")
  })

  test("outside a research run, the subagent call is left as it is", async () => {
    const run = await harness()
    const input = { agent: "writer", description: "Compose", prompt: "Write a poem." }
    const event = { tool: "subagent", agent: "build", sessionID: "ses-lead", input }
    expect(await run.before(event)).toBe(true)
    expect(event.input).toBe(input)
  })
})

describe("fresh contexts", () => {
  test("no session is switched into a reader, critic or writer; a follow-up to the same agent is allowed", async () => {
    const run = await harness()
    const team = await run.team()
    // The prompt names a claim, so only the session check can refuse the writer.
    const send = (agent: string, sessionID: string) =>
      run.refusal({
        tool: "subagent",
        agent: "research",
        sessionID: "ses-lead",
        input: { agent, description: "x", prompt: `Read on; compose from ${team.claim}.`, sessionID },
      })
    expect(await send("writer", "ses-reader")).toContain("A writer starts in a fresh context")
    expect(await send("critic", "ses-reader")).toContain("A critic starts in a fresh context")
    expect(await send("reader", "ses-general")).toContain("A reader starts in a fresh context")
    expect(await send("reader", "ses-reader")).toBeUndefined()
    expect(await send("writer", "ses-writer")).toBeUndefined()
    // A session started fresh, with no sessionID, and an agent outside the team are not checked.
    expect(await send("reader", "")).toBeUndefined()
    expect(await send("general", "ses-reader")).toBeUndefined()
  })
})

describe("what the writer reads", () => {
  test("research_claims gives the claim's words and its quotes, not what the reader read around them", async () => {
    const run = await harness()
    const team = await run.team()
    const claims = await run.execute("claims", {}, "ses-writer", "writer")
    expect(claims.content).toContain("Union decline explains about a fifth of the rise")
    expect(claims.content).toContain(`claim ${team.claim} (unions)`)
    // Each cited source's grade comes from its card, never from an agent's memory (#59).
    expect(claims.content).toMatch(/^- source \S+: grade /m)
    // The reader read the whole section; the sentences it did not quote never reach the writer.
    expect(team.read).toContain("Some argue unions mattered little.")
    expect(claims.content).not.toContain("Some argue unions mattered little.")
    expect(claims.content).not.toContain("trade instead")
  })

  test("in a run, only the writer composes the answer", async () => {
    const run = await harness()
    const team = await run.team()
    const sentences = { sentences: [{ text: "Union decline explains about a fifth of the rise.", claim: team.claim }] }
    for (const [session, agent] of [
      ["ses-lead", "research"],
      ["ses-reader", "reader"],
    ])
      await expect(run.execute("answer", sentences, session, agent)).rejects.toThrow("Only the writer composes")
    const answered = await run.execute("answer", sentences, "ses-writer", "writer")
    expect(answered.content).toContain("Union decline explains about a fifth of the rise.")
  })

  test("a server on the minimal harness tells the lead of a run begun under the current one how to finish it", async () => {
    const run = await harness()
    const team = await run.team()
    process.env[Harness.VARIABLE] = "minimal"
    try {
      await run.install()
      const sentences = {
        sentences: [{ text: "Union decline explains about a fifth of the rise.", claim: team.claim }],
      }
      await expect(run.execute("answer", sentences, "ses-lead", "research")).rejects.toThrow(
        `the server must run with ${Harness.VARIABLE}=current`,
      )
    } finally {
      process.env[Harness.VARIABLE] = "current"
    }
  })
})

describe("skill pins", () => {
  test("every receipt a tool call writes pins the calling agent's skills, and another agent's call pins none", async () => {
    const run = await harness()
    const team = await run.team()
    await run.execute("answer", { sentences: [{ text: "A fifth.", claim: team.claim }] }, "ses-writer", "writer")
    const graph = run.store.graph()
    const pinsOf = (agent: string) => Skill.sorted(sources(agent).map((source) => Skill.prepare(source).pin))
    const receipts = graph.ofKind("receipt").map((entry) => entry.revision)
    // A receipt is written by the program; the agent whose call it records is the context's initiator.
    const byAgent = Map.groupBy(receipts, (receipt) =>
      receipt.context === "none" ? "none" : receipt.context.initiator.id,
    )
    expect([...byAgent.keys()].toSorted()).toEqual(["build", "critic", "reader", "research", "writer"])
    for (const [agent, written] of byAgent)
      for (const receipt of written) {
        if (receipt.kind !== "receipt") throw new Error("expected a receipt")
        // The ratings an answer is composed under also pin the rubric they were made by (#59).
        const rating = receipt.body.step.kind === "tool" && receipt.body.step.tool === Ratings.TOOL
        expect(receipt.body.skills).toEqual(
          rating
            ? Skill.sorted([...sources(agent), Rating.source()].map((source) => Skill.prepare(source).pin))
            : pinsOf(agent),
        )
      }
    expect(
      receipts.some(
        (receipt) =>
          receipt.kind === "receipt" && receipt.body.step.kind === "tool" && receipt.body.step.tool === Ratings.TOOL,
      ),
    ).toBe(true)
    expect(pinsOf("writer")).toHaveLength(1)
    expect(pinsOf("build")).toEqual([])
    expect(run.store.verify().ok).toBe(true)
  })
})

const none = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

/**
 * The research plugin's tools and team guard over a fake host: sessions with a parent and an agent, and every hook a
 * list, dispatched by name. A project holds one paper.
 */
async function harness() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-team-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  fs.writeFileSync(path.join(directory, "paper.md"), PAPER)
  const sessions = new Map<string, { parentID?: string; agent?: string; tokens: typeof none }>([
    ["ses-lead", { agent: "research", tokens: none }],
    ["ses-reader", { parentID: "ses-lead", agent: "reader", tokens: none }],
    ["ses-writer", { parentID: "ses-lead", agent: "writer", tokens: none }],
    ["ses-critic", { parentID: "ses-lead", agent: "critic", tokens: none }],
    ["ses-general", { parentID: "ses-lead", agent: "general", tokens: none }],
  ])
  const hooks = new Map<string, ((event: any) => Effect.Effect<void, unknown>)[]>()
  const on = (name: string, callback: (event: any) => Effect.Effect<void, unknown>) =>
    Effect.sync(() => void hooks.set(name, [...(hooks.get(name) ?? []), callback]))
  const tools = new Map<string, any>()
  const ctx = {
    location: { directory, project: { id: "project-1" } },
    permission: { assert: () => Effect.void },
    session: {
      get: ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        return session === undefined ? Effect.fail(new Error(`no session ${sessionID}`)) : Effect.succeed(session)
      },
      hook: (name: string, callback: (event: any) => Effect.Effect<void, unknown>) => on(`session.${name}`, callback),
    },
    tool: {
      hook: (name: string, callback: (event: any) => Effect.Effect<void, unknown>) => on(`tool.${name}`, callback),
      transform: (edit: (editor: any) => void) =>
        Effect.sync(() => edit({ namespace: () => {}, add: (tool: { name: string }) => tools.set(tool.name, tool) })),
    },
  }
  /** Installs the tools as the process is set now, as a server started on the same record would. */
  const install = () => Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
  await install()
  await Effect.runPromise(Team.install(ctx as never, () => store) as Effect.Effect<unknown>)
  let calls = 0
  const trigger = (name: string, event: unknown) =>
    Effect.runPromise(Effect.forEach(hooks.get(name) ?? [], (hook) => hook(event), { discard: true }))
  const execute = (name: string, input: unknown, sessionID: string, agent: string) =>
    Effect.runPromise(
      tools.get(name).execute(input, { sessionID, agent, id: `call-${(calls += 1)}`, messageID: "m" }) as Effect.Effect<
        any,
        unknown
      >,
    )
  const refusal = (event: { tool: string; agent: string; sessionID: string; input: unknown }) =>
    // The event itself, as core passes it, so a hook that replaces its input is seen.
    trigger(
      "tool.execute.before",
      Object.assign(event, { codemode: false, messageID: "m", id: "call", ...event }),
    ).then(
      () => undefined,
      (error: { message?: string }) => String(error?.message ?? error),
    )
  /**
   * A run as a lead, a reader and the critic leave it: a protocol, one claim on `unions` whose evidence the critic
   * judged enough, and a gap on `trade`.
   */
  const team = async () => {
    const started = (await execute("protocol", plan, "ses-lead", "research")).output as { run: string }
    const added = await Add.add(
      store,
      { file: path.join(directory, "paper.md") },
      {
        program: Tools.PROGRAM,
        context: {
          run: "none",
          session: "ses-setup",
          message: "m",
          call: "c",
          initiator: { voice: "agent", id: "build" },
        },
        allow: () => false,
      },
    )
    const short = Find.outline(store, added.source).short
    const read = (await execute("read", { address: short }, "ses-reader", "reader")).content as string
    const quote = await execute("quote", { address: `${short}:1/p1/s1` }, "ses-reader", "reader")
    const claim = await execute(
      "claim",
      {
        text: "Union decline explains about a fifth of the rise in wage inequality.",
        evidence: [{ fragment: quote.output.fragment, role: "supports" }],
        subquestion: "unions",
      },
      "ses-reader",
      "reader",
    )
    const grep = await execute("grep", { pattern: "tariff" }, "ses-reader", "reader")
    await execute(
      "gap",
      {
        subquestion: "trade",
        missing: "No source here measures trade.",
        searched: [grep.output.receipt],
        close: "Add trade studies.",
        wordings: ["tariff schedule", "customs duty"],
      },
      "ses-reader",
      "reader",
    )
    await execute(
      "thin",
      {
        subquestion: "unions",
        claims: [claim.output.claim],
        verdict: "enough",
        reason: "The full text states the decomposition.",
      },
      "ses-critic",
      "critic",
    )
    return { run: started.run, claim: claim.output.claim as string, read }
  }
  return {
    store,
    tools,
    install,
    execute,
    team,
    context: (event: { agent: string; tools: Record<string, unknown> }) => trigger("session.context", event),
    /** Runs every `execute.before` hook, as core does before a call; false when one refuses it. */
    before: (event: { tool: string; agent: string; sessionID: string; input: unknown }) =>
      refusal(event).then((message) => message === undefined),
    /** The message a refused call gets, or undefined when every hook let it through. */
    refusal,
    generate: (event: { agent: string; tools: Record<string, unknown> }) => trigger("session.generate", event),
    allowed: (event: { tool: string; agent: string; codemode?: boolean }) =>
      trigger("tool.execute.before", { sessionID: "ses-writer", messageID: "m", id: "call", input: {}, ...event }).then(
        () => true,
        () => false,
      ),
  }
}

describe("the lead's subagents", () => {
  test("the research lead may send its team and no other agent, such as one from the user's own config", () => {
    const lead = agents().all.get("research")!.permissions
    const sends = (agent: string) =>
      lead.findLast(
        (rule) =>
          (rule.action === "*" || rule.action === "subagent") && (rule.resource === "*" || rule.resource === agent),
      )?.effect
    expect(["reader", "critic", "writer"].map(sends)).toEqual(["allow", "allow", "allow"])
    expect(["researcher", "general", "explore"].map(sends)).toEqual(["deny", "deny", "deny"])
  })
})
