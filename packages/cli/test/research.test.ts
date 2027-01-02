import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Canonical, ResearchRecord } from "@opencode/research-record"
import { Layout, Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { OPENCODE_VERSION } from "../src/version"
import { runsSince } from "../src/commands/handlers/research/shared"
import { report } from "../src/commands/handlers/research/researcher"
import { Add, Find, Receipt } from "@opencode/research-library"
import { Evidence } from "../../research/src/evidence"
import { sources } from "../../research/src/skills"
import { isolatedEnv } from "./fixture/environment"

const made: string[] = []
afterEach(() => made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true })))

function directory() {
  const created = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-research-cli-"))
  made.push(created)
  return created
}

async function cli(root: string, args: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, "run", path.join(import.meta.dir, "../src/index.ts"), ...args], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root, env),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

// Each spawn boots the CLI, so the read-only commands share one record and one test.
describe("opencode research", () => {
  test("verifies and exports an existing record, and refuses a directory that has none without creating one", async () => {
    const root = directory()
    const project = path.join(root, "project")
    const store = Store.open(project, { projectId: "project-1" })
    store.commit({
      revisions: [
        ResearchRecord.create({
          projectId: "project-1",
          kind: "claim",
          schema: "claim@1",
          objectId: "claim-1",
          parent: "none",
          author: { voice: "researcher", id: "me" },
          context: "none",
          body: { text: "Union density fell.", scope: "", addresses: "none" },
        }),
      ],
    })
    store.close()

    const verified = await cli(root, ["research", "verify", "--directory", project])
    expect({ exitCode: verified.exitCode, last: verified.stdout.trim().split("\n").at(-1) }).toEqual({
      exitCode: 0,
      last: "the record verifies",
    })

    const out = path.join(root, "bundle")
    const exported = await cli(root, ["research", "export", out, "--directory", project])
    expect(exported.exitCode).toBe(0)
    expect(fs.existsSync(path.join(out, "verify.mjs"))).toBe(true)
    expect(exported.stdout).toContain("no answers to render")

    // The store's own reason, in one line, and a folder left as it was.
    const occupied = await cli(root, ["research", "export", project, "--directory", project])
    expect(occupied.exitCode).toBe(1)
    expect(occupied.stderr).toContain(`${project} is not empty and holds no export this build can update`)
    expect(occupied.stderr).not.toMatch(/^\s+at /m)
    expect(fs.readdirSync(project)).toEqual([".research"])

    const missing = path.join(root, "typo")
    const refused = await cli(root, ["research", "verify", "--directory", missing])
    expect(refused.exitCode).toBe(1)
    expect(refused.stderr + refused.stdout).toContain("no research record")
    // One line for the user, not a stack trace.
    expect(refused.stderr).not.toMatch(/^\s+at /m)
    expect(fs.existsSync(path.join(missing, ".research"))).toBe(false)
    // Four CLI boots, each about 8s of start-up on Windows, so this needs more than the package's 30s.
  }, 90_000)

  // The exit codes are documented in packages/research/CLI.md: 0 done, 1 could not, 2 the record failed a check.
  test("exit 2 when the record fails verify, export or replay, and 1 for an unknown id or away from a terminal", async () => {
    const root = directory()
    const project = path.join(root, "project")
    const store = Store.open(project, { projectId: "project-1" })
    store.commit({ revisions: [claim()] })
    ;["{}", "[]"].forEach((text) => store.admit(new TextEncoder().encode(text)))
    store.commit({ revisions: [receipt()] })
    store.close()

    const shown = await cli(root, ["research", "show", "claim-1", "--directory", project])
    expect({ exitCode: shown.exitCode, kind: JSON.parse(shown.stdout).kind }).toEqual({ exitCode: 0, kind: "claim" })
    const unknown = await cli(root, ["research", "show", "claim-404", "--directory", project])
    expect(unknown.exitCode).toBe(1)
    expect(unknown.stderr + unknown.stdout).toContain("no object has the id claim-404")

    // The receipt's step reruns a tool the command line cannot run, so it is unverifiable, never a pass.
    const replayed = await cli(root, ["research", "replay", "--directory", project])
    expect({ exitCode: replayed.exitCode, last: replayed.stdout.trim().split("\n").at(-1) }).toEqual({
      exitCode: 2,
      last: "1 steps, 0 mismatches, 1 unverifiable",
    })

    // A ruling counts only when confirmed at a terminal, and a spawned CLI has none.
    const adopted = await cli(root, ["research", "adopt", "claim-1", "--directory", project])
    expect(adopted.exitCode).toBe(1)

    const db = new Database(Layout.of(project).database)
    db.run(`UPDATE commits SET request = '${Canonical.digest(["forged"])}' WHERE seq = 1`)
    db.close()
    const verified = await cli(root, ["research", "verify", "--directory", project])
    expect({ exitCode: verified.exitCode, last: verified.stdout.trim().split("\n").at(-1) }).toEqual({
      exitCode: 2,
      last: `${verified.stdout.trim().split("\n").length - 2} problems`,
    })
    const exported = await cli(root, ["research", "export", path.join(root, "bundle"), "--directory", project])
    expect(exported.exitCode).toBe(2)
    expect(fs.existsSync(path.join(root, "bundle", "verify.mjs"))).toBe(true)
  }, 120_000)

  test("export renders each answer in Markdown and HTML with each sentence's tier, with no model", async () => {
    const root = directory()
    const project = path.join(root, "project")
    const store = Store.open(project, { projectId: "project-1" })
    const actor = (session: string, run = "none", key = `key-${(keys += 1)}`): Evidence.Call => ({
      program: "research@2.3.0",
      key,
      context: { run, session, message: "message-1", call: key, initiator: { voice: "agent", id: "reader" } },
    })
    let keys = 0
    const file = path.join(root, "paper.md")
    fs.writeFileSync(file, "# Unions\n\nUnion density fell from 35% to 11% between 1979 and 2019.\n")
    const added = await Add.add(store, { file }, { ...actor("session-reader"), allow: () => false })
    const short = Find.outline(store, added.source).short
    const started = Evidence.protocol(store, actor("session-lead"), {
      question: "Did union density fall?",
      scope: { in: [], out: [] },
      subquestions: [{ id: "density", text: "How far did density fall?" }],
      criteria: [],
      plan: "Read.",
      effort: "fast",
    })
    const quoted = Evidence.quote(store, actor("session-reader", started.run), { address: `${short}:1/p1/s1` })
    const claimed = Evidence.claim(store, actor("session-reader", started.run), {
      text: "Union density fell from 35% to 11%.",
      evidence: [{ fragment: quoted.fragment, role: "supports" }],
      subquestion: "density",
    })
    // The critic judges the sub-question's evidence enough: its receipt pins the critic's skills.
    const critic = actor("session-critic", started.run)
    Evidence.thin(
      store,
      {
        ...critic,
        skills: sources("critic"),
        context: { ...critic.context, initiator: { voice: "agent", id: "critic" } },
      },
      {
        subquestion: "density",
        claims: [claimed.claim],
        verdict: "enough",
        reason: "The full text states both figures.",
      },
    )
    const answered = Evidence.answer(store, actor("session-writer", started.run), {
      sentences: [{ text: "Density fell from 35% to 11%.", claim: claimed.claim }, { text: "Unions will recover." }],
    })
    store.close()

    const out = path.join(root, "bundle")
    const exported = await cli(root, ["research", "export", out, "--directory", project])
    expect(exported.exitCode).toBe(0)
    // Ids print short, as commit ids do: the first 8 digits of their random part.
    const shortOf = (id: string) => id.slice(id.lastIndexOf("-") + 1, id.lastIndexOf("-") + 9)
    expect(exported.stdout).toContain(`answer ${shortOf(answered.answer)} (run ${shortOf(started.run)})`)
    expect(exported.stdout).toContain("sentences 1 quoted, 1 unsupported")
    const html = fs.readFileSync(path.join(out, "answers", `${answered.answer}.html`), "utf8")
    expect(html).toMatch(
      /<a class="chip chip-quoted" href="#note-1"[^>]*><span class="chip-slot">1<\/span><span class="chip-label">quoted<\/span><\/a>/,
    )
    expect(html).toContain('Unions will recover.</span> <span class="chip chip-unsupported"')
    expect(fs.readFileSync(path.join(out, "answers", `${answered.answer}.md`), "utf8")).toBe(answered.markdown)
    // The rendered answers sit beside the bundle without upsetting its check.
    const checked = Bun.spawnSync(["node", path.join(out, "verify.mjs")])
    expect(checked.exitCode).toBe(0)
  }, 90_000)

  test("run exits 1 when the server's research flag is off, before it makes a session", async () => {
    const root = directory()
    // A server without the research plugin lists no research agent.
    const prompted: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/api/info")
          return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [], paths: { tmp: os.tmpdir() } })
        if (url.pathname === "/api/plugin") return Response.json({ data: [{ id: "opencode.skill" }] })
        if (url.pathname === "/api/agent") return Response.json({ data: [{ id: "build" }, { id: "plan" }] })
        prompted.push(url.pathname)
        return new Response("not found", { status: 404 })
      },
    })
    try {
      const registration = path.join(root, "state", "opencode", "service-local.json")
      fs.mkdirSync(path.dirname(registration), { recursive: true })
      fs.writeFileSync(
        registration,
        JSON.stringify({ version: OPENCODE_VERSION, url: server.url.toString(), pid: process.pid, password: "secret" }),
      )
      const off = await cli(root, ["research", "run", "why did union density fall?"])
      expect(off.exitCode).toBe(1)
      expect(off.stderr + off.stdout).toContain("the server has no research agent")
      // It stops before a session is made or prompted.
      expect(prompted).toEqual([])
    } finally {
      server.stop(true)
    }
  }, 90_000)
})

describe("research run's check", () => {
  test("a run started since the command began has balanced its sub-questions only when it ended in an answer", () => {
    const store = Store.open(directory(), { projectId: "project-1" })
    try {
      const actor = (run: string, key: string, session = run) => ({
        program: "research@2.3.0",
        key,
        context: { run, session, message: "m", call: key, initiator: { voice: "agent" as const, id: "research" } },
      })
      const tool = (name: string) => ({
        tool: name,
        version: "1",
        replay: "stored" as const,
        input: {},
        output: {},
        schema: { input: `${name}-input@1`, output: `${name}-output@1` },
      })
      Receipt.commit(store, actor("run-old", "k0"), "2026-12-01T00:00:00.000Z", tool("research.protocol"), [])
      const since = new Date("2026-12-05T00:00:00.000Z")
      Receipt.commit(store, actor("run-done", "k1"), "2026-12-05T01:00:00.000Z", tool("research.protocol"), [])
      Receipt.commit(store, actor("run-done", "k2"), "2026-12-05T01:30:00.000Z", tool("research.answer"), [])
      Receipt.commit(store, actor("run-open", "k3"), "2026-12-05T02:00:00.000Z", tool("research.protocol"), [])
      // A lead that rewrites its protocol starts a new run; the replaced one is not reported as unanswered.
      Receipt.commit(store, actor("run-first", "k4", "lead"), "2026-12-05T03:00:00.000Z", tool("research.protocol"), [])
      Receipt.commit(
        store,
        actor("run-second", "k5", "lead"),
        "2026-12-05T03:10:00.000Z",
        tool("research.protocol"),
        [],
      )
      Receipt.commit(store, actor("run-second", "k6", "lead"), "2026-12-05T03:20:00.000Z", tool("research.answer"), [])
      expect(runsSince(store.graph(), since)).toEqual([
        { run: "run-done", answered: true },
        { run: "run-open", answered: false },
        { run: "run-second", answered: true },
      ])
    } finally {
      store.close()
    }
  })
})

function claim() {
  return ResearchRecord.create({
    projectId: "project-1",
    kind: "claim",
    schema: "claim@1",
    objectId: "claim-1",
    parent: "none",
    author: { voice: "researcher", id: "me" },
    context: "none",
    body: { text: "Union density fell.", scope: "", addresses: "none" },
  })
}

function receipt() {
  const blob = (text: string) => ({ digest: Canonical.blobDigest(new TextEncoder().encode(text)), schema: "none" })
  return ResearchRecord.create({
    projectId: "project-1",
    kind: "receipt",
    schema: "receipt@1",
    objectId: "receipt-1",
    parent: "none",
    author: { voice: "program", id: "research@2.3.0" },
    context: {
      run: "run-1",
      session: "session-1",
      message: "message-1",
      call: "call-1",
      initiator: { voice: "agent", id: "reader" },
    },
    body: {
      at: { started: "2026-11-15T10:00:00Z", ended: "2026-11-15T10:00:01Z" },
      step: {
        kind: "tool",
        tool: "library.find",
        version: "1",
        replay: "rerun",
        input: blob("{}"),
        output: blob("[]"),
      },
      written: [],
      skills: [],
      lenses: [],
      outcome: { status: "ok" },
    },
  })
}

describe("research add's report", () => {
  test("bytes already held say so in words a build script can look for, and nothing reads as newly added (#154)", async () => {
    const root = directory()
    const store = Store.open(root, { projectId: "project-1" })
    try {
      const file = path.join(root, "page.html")
      fs.writeFileSync(file, "<html><head><title>Down for maintenance</title></head><body>Down.</body></html>")
      const actor = researcherActor()
      const first = await Add.add(store, { file }, actor)
      expect(report(first)[0]).toStartWith("added: source ")
      const again = await Add.add(store, { file }, actor)
      expect(again.status).toBe("existing")
      const lines = report(again)
      expect(lines[0]).toStartWith("already in the library: source ")
      expect(lines.join("\n")).not.toContain("no text extracted")
    } finally {
      store.close()
    }
  })
})

function researcherActor(): Add.Options {
  return {
    program: `opencode@${OPENCODE_VERSION}`,
    context: {
      run: "none",
      session: "none",
      message: "none",
      call: "none",
      initiator: { voice: "researcher", id: "r" },
    },
    allow: () => false,
    standing: false,
    render: false,
    ocr: false,
  }
}
