import { afterEach, describe, expect, test } from "bun:test"
import { Skill } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { instructions } from "../src/agents.js"
import { Evidence } from "../src/evidence.js"
import { refusal, swap } from "../src/method.js"
import {
  choose,
  chosen,
  DEFAULT,
  find,
  listing,
  method,
  of,
  optional,
  parse,
  registry,
  roles,
  skills,
  sources,
} from "../src/skills.js"
import { FILES } from "../src/skill-files.js"
import { Tools } from "../src/tools.js"
import { underCurrent } from "./fixture/harness.js"

// What only the current harness requires.
underCurrent()

/** The pins every receipt carried before the skills moved to SKILL.md files: moving them changes none. */
const BEFORE = {
  "scope-question": "sha256:49310800c0038a4244eed98248e3d3d65e90fe4131ae01536372b82b2be40720",
  "search-strategy": "sha256:5ee686f171e1903dea1d1d8cd0f47c7a484a410877008a49d4b6922efee02732",
  "read-and-quote": "sha256:41e0ac73d54e037f302d2c3736d9ef74213c8504418e26f3727787aadec9b6fd",
  "find-detractors": "sha256:cf645562d2c39040a67ea22616608cd45754679254df72a929df8e70bfffff16",
  "write-from-claims": "sha256:6f8ca8e76cbfa1cee754a349e5ccc868ba896e1cae413b9907cfd36f7ed85ab0",
  "review-answer": "sha256:4d17f841c9a76eeb1658ef81a786aff8f2dd88fd8547f1f98781b32348d3be44",
}

/** A mapping run: the scoping lead in place of scope-question, the other defaults kept. */
const MAPPING = [
  "scoping-review",
  "search-strategy",
  "read-and-quote",
  "find-detractors",
  "write-from-claims",
  "review-answer",
]

describe("the research agents' skills", () => {
  test("every role names skills the plugin ships", () => {
    for (const agent of Object.keys(roles)) expect(of(agent).length).toBeGreaterThan(0)
    expect(of("reader").map((skill) => skill.id)).toEqual(["search-strategy", "read-and-quote"])
    expect(of("build")).toEqual([])
    expect(DEFAULT).toEqual(Object.keys(BEFORE))
  })

  test("are written into the agent's instructions in full", () => {
    const text = method("reader")
    for (const skill of of("reader")) expect(text).toContain(skill.body)
    expect(text).not.toContain(find("write-from-claims")!.body)
    expect(method("build")).toBe("")
  })

  test("are what a call's receipts pin: each skill's text as its one file", () => {
    const pins = sources("writer", "full").map((source) => Skill.prepare(source).pin)
    const writer = find("write-from-claims")!
    expect(pins).toEqual([Skill.prepare({ name: "write-from-claims", files: { "SKILL.md": writer.body } }).pin])
    expect(sources("build", "full")).toEqual([])
  })

  test("keep the pins of every record written before they moved to SKILL.md files", () => {
    for (const [id, digest] of Object.entries(BEFORE)) {
      const [source] = sources(roles.research.includes(id) ? "research" : roleFor(id), "full", [id])
      expect(Skill.prepare(source!).pin).toEqual({ name: id, digest })
    }
  })

  test("the orchestrator leads a run as the research agent, so its receipts pin the lead's skills", () => {
    expect(of("orchestrator").map((skill) => skill.id)).toEqual(["scope-question"])
    expect(method("orchestrator")).toBe(method("research"))
  })
})

function roleFor(id: string) {
  return find(id)!.roles[0]!
}

describe("the skill registry", () => {
  test("lists every folder under skills/ and nothing else", () => {
    const folders = fs
      .readdirSync(path.join(import.meta.dir, "..", "skills"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted()
    expect(registry.map((skill) => skill.id).toSorted()).toEqual(folders)
    expect(skills.map((skill) => skill.id as string)).toEqual(registry.map((skill) => skill.id))
  })

  const file = (front: string, body = "# Method\n\nDo the thing.") => `---\n${front}\n---\n\n${body}\n`

  test("reads a skill's frontmatter, method text and references", () => {
    const skill = parse("map-it", {
      "SKILL.md": file('name: map-it\ndescription: "Map it."\nmetadata:\n  research/roles: research, reader'),
      "references/terms.md": "# Terms\n",
    })
    expect(skill).toMatchObject({
      id: "map-it",
      title: "map-it",
      roles: ["research", "reader"],
      default: false,
      required: false,
      body: "# Method\n\nDo the thing.",
      references: { "references/terms.md": "# Terms" },
    })
  })

  test("reads a Windows checkout's CRLF files as the same skills, under the same pins", () => {
    const crlf = (text: string) => text.replace(/\r?\n/g, "\r\n")
    for (const entry of FILES) {
      const files = Object.fromEntries(Object.entries(entry.files).map(([path, text]) => [path, crlf(text)]))
      expect(Object.values(files)[0]).toContain("\r\n")
      const skill = parse(entry.folder, files)
      expect(skill).toEqual(find(entry.folder)!)
      const digest = BEFORE[entry.folder as keyof typeof BEFORE]
      if (digest === undefined) continue
      const pin = Skill.prepare({ name: skill.id, files: { "SKILL.md": skill.body, ...skill.references } }).pin
      expect(pin).toEqual({ name: skill.id, digest })
    }
    const front = 'name: map-it\ndescription: "Map it."\nmetadata:\n  research/roles: research'
    const lone = parse("map-it", { "SKILL.md": file(front).replace(/\n/g, "\r") })
    expect(lone).toEqual(parse("map-it", { "SKILL.md": file(front) }))
    expect(lone.body).not.toContain("\r")
  })

  test("refuses a skill that tries to add tools or holds anything but text", () => {
    const front = 'name: map-it\ndescription: "Map it."\nmetadata:\n  research/roles: research'
    expect(() => parse("map-it", { "SKILL.md": file(`${front}\nallowed-tools: bash`) })).toThrow(
      "a method skill cannot add tools",
    )
    expect(() => parse("map-it", { "SKILL.md": file(front), "scripts/run.sh": "rm -rf /" })).toThrow(
      "a method skill holds text only",
    )
    expect(() => parse("map-it", { "SKILL.md": file(front.replace("research/roles", "research/tools")) })).toThrow(
      "metadata key research/tools",
    )
    expect(() => parse("map-it", { "SKILL.md": file(front.replace("roles: research", "roles: shell")) })).toThrow(
      "shell is not a research role",
    )
    expect(() => parse("other", { "SKILL.md": file(front) })).toThrow("its folder's name")
    expect(() => parse("map-it", { "SKILL.md": "# no frontmatter\n" })).toThrow("frontmatter")
  })
})

describe("a protocol's choice of skills", () => {
  test("leaving it out chooses the defaults", () => {
    expect(choose(undefined)).toEqual(DEFAULT)
  })

  test("refuses an id no skill has, naming the skills there are", () => {
    expect(() => choose(["scope-question", "vibes"])).toThrow(/no research skill has the id vibes\. The skills are: /)
    expect(() => choose([...DEFAULT, "scope-question"])).toThrow("named twice")
  })

  test("must keep the critic's skill, since the program recognizes the critic's work by its pin", () => {
    expect(() => choose(DEFAULT.filter((id) => id !== "find-detractors"))).toThrow("find-detractors")
    expect(choose(MAPPING)).toEqual(MAPPING)
    // A list replaces the defaults: one that leaves a role without any skill is refused, naming what it could take.
    expect(() => choose(["find-detractors"])).toThrow(/leaves the research, reader, writer, reviewer with no skill/)
    expect(() => choose(["scoping-review", "find-detractors"])).toThrow(/reader, writer, reviewer with no skill/)
  })

  test("a non-default skill changes the lead's prompt and pins, and leaves the other agents' alone", () => {
    expect(method("research", MAPPING)).toContain(find("scoping-review")!.body)
    expect(method("research", MAPPING)).not.toContain(find("scope-question")!.body)
    expect(method("reader", MAPPING)).toBe(method("reader"))
    expect(sources("research", "full", MAPPING).map((source) => source.name)).toEqual(["scoping-review"])
    expect(sources("critic", "full", MAPPING)).toEqual(sources("critic", "full"))
  })

  test("is swapped into an agent's instructions in place of the defaults", () => {
    const system = [{ text: "base prompt" }, { text: instructions("research", "full") }]
    swap(system, "research", MAPPING)
    expect(system[1]!.text).toContain(find("scoping-review")!.body)
    expect(system[1]!.text).not.toContain(find("scope-question")!.body)
    // The defaults leave the request as it is, so its cached prefix holds.
    const kept = [{ text: instructions("reader", "full") }]
    swap(kept, "reader", MAPPING)
    expect(kept[0]!.text).toBe(instructions("reader", "full"))
  })

  test("in the lean arm, the skill tool loads only the skills the run chose for the agent's role", () => {
    expect(optional("research").map((rule) => rule.resource)).toEqual(["scope-question", "scoping-review"])
    expect(refusal("research", "scoping-review", DEFAULT)).toContain("did not choose the skill scoping-review")
    expect(refusal("research", "scoping-review", MAPPING)).toBeUndefined()
    expect(refusal("research", "scope-question", MAPPING)).toContain("Its skills are: scoping-review")
    expect(refusal("build", "scoping-review", DEFAULT)).toBeUndefined()
    expect(refusal("research", "someone-elses-skill", DEFAULT)).toBeUndefined()
  })
})

const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

/** The research tools on a fake host: each tool by its full name, run as `agent` in `session`. */
async function host() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-skills-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  fs.writeFileSync(path.join(directory, "paper.md"), "# Unions\n\nUnion decline explains about a fifth of the rise.\n")
  const tools = new Map<string, { execute: (input: unknown, tool: unknown) => Effect.Effect<any, any> }>()
  const sessions = new Map<string, { parentID?: string }>()
  const ctx = {
    location: { directory, project: { id: "project-1" } },
    permission: {},
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Effect.succeed({
          ...sessions.get(sessionID),
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
      hook: () => Effect.void,
      interrupt: () => Effect.succeed({ interrupted: true }),
    },
    tool: {
      hook: () => Effect.void,
      transform: (edit: (editor: unknown) => void) =>
        Effect.sync(() => {
          edit({
            namespace: () => {},
            add: (tool: { name: string; options: { namespace: string } }) =>
              tools.set(`${tool.options.namespace}_${tool.name}`, tool as never),
          })
        }),
    },
  }
  await Effect.runPromise(Tools.install(ctx as never, () => store) as Effect.Effect<unknown>)
  let n = 0
  const call = (name: string, input: unknown, session: string, agent: string) =>
    Effect.runPromise(
      tools.get(name)!.execute(input, { sessionID: session, agent, id: `call-${(n += 1)}`, messageID: "message-1" }),
    )
  return { store, call, join: (session: string, lead: string) => sessions.set(session, { parentID: lead }) }
}

const PROTOCOL = {
  question: "Why did wage inequality rise?",
  scope: { in: ["United States"], out: [] },
  subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
  criteria: [],
  plan: "Read the labour economics literature.",
  effort: "fast",
}

/** A run on the same question with `skills`, and the pins on the receipts its lead and one reader wrote. */
async function runWith(skills: readonly string[] | undefined) {
  const { store, call, join } = await host()
  const started = await call(
    "research_protocol",
    { ...PROTOCOL, ...(skills === undefined ? {} : { skills }) },
    "lead",
    "research",
  )
  join("reader-1", "lead")
  await call("library_grep", { pattern: "fifth" }, "lead", "research")
  await call("library_grep", { pattern: "fifth" }, "reader-1", "reader")
  return { store, run: started.output.run as string }
}

describe("two runs with different skill sets", () => {
  test("record different pins and can be compared", async () => {
    const plain = await runWith(undefined)
    const mapping = await runWith(MAPPING)
    expect(chosen(plain.store, plain.run)).toEqual(DEFAULT)
    expect(chosen(mapping.store, mapping.run)).toEqual(MAPPING)
    const a = listing(plain.store, plain.run)
    const b = listing(mapping.store, mapping.run)
    // The protocol tool writes the choice out in full, defaults included.
    expect([a.recorded, b.recorded]).toEqual([true, true])
    const names = (list: typeof a) => list.pinned.map((pin) => pin.name)
    // The protocol call itself ran before the run existed, under the defaults; every call in the run pins its choice.
    expect(names(a)).toEqual(["read-and-quote", "scope-question", "search-strategy"])
    expect(names(b)).toEqual(["read-and-quote", "scope-question", "scoping-review", "search-strategy"])
    expect(b.pinned.find((pin) => pin.name === "scope-question")!.receipts).toBe(1)
    expect(b.pinned.find((pin) => pin.name === "read-and-quote")).toEqual(
      a.pinned.find((pin) => pin.name === "read-and-quote"),
    )
  })

  test("a run recorded before runs chose skills reads as the defaults", async () => {
    const { store } = await host()
    const started = Evidence.protocol(
      store,
      {
        program: Tools.PROGRAM,
        key: "old-1",
        context: {
          run: "none",
          session: "lead",
          message: "m",
          call: "c",
          initiator: { voice: "agent", id: "research" },
        },
      },
      { ...PROTOCOL, effort: "fast" },
    )
    expect(chosen(store, started.run)).toEqual(DEFAULT)
    expect(listing(store, started.run).recorded).toBe(false)
  })

  test("a protocol naming an unknown skill is refused and starts no run", async () => {
    const { store, call } = await host()
    await expect(call("research_protocol", { ...PROTOCOL, skills: ["vibes"] }, "lead", "research")).rejects.toThrow(
      "no research skill has the id vibes",
    )
    expect(store.graph().ofKind("protocol")).toEqual([])
  })
})
