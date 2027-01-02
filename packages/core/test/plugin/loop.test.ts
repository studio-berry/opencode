import { describe, expect } from "bun:test"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Fiber, Layer, Queue, Stream } from "effect"
import { AIError } from "@opencode/ai/effect"
import type { Tool } from "@opencode/schema/tool"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { AgentPlugin } from "@opencode/core/plugin/agent"
import { LoopPlugin } from "@opencode/core/plugin/loop"
import { LoopModel } from "@opencode/core/plugin/loop/model"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { ShellSelect } from "@opencode/core/shell/select"
import { Project } from "@opencode/core/project"
import { AppProcess } from "@opencode/util/process"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdirScoped } from "../fixture/tmpdir"
import { location } from "../fixture/location"
import { testEffect } from "../lib/effect"
import { agentHost, host } from "./host"

// The lead's session is not one the orchestrator leads, so /loop runs in it; tool-subagent.test.ts covers loop threads.
const threads = Layer.mergeAll(
  Layer.mock(Session.Service, { get: (id) => Effect.succeed({ id, agent: "build" } as never), revert: {} as never }),
  Layer.mock(Model.Service, {}),
  Layer.mock(SessionStore.Service, {}),
  Layer.mock(SubagentJob.Service, {}),
  Config.testLayer(),
)

const it = testEffect(
  Layer.merge(
    threads,
    AppNodeBuilder.build(
      LayerNode.group([Agent.node, Bus.node, Location.node, AppProcess.node, ShellSelect.node, Flag.node]),
      [
        Flag.node.replace(Flag.testLayer()),
        Global.node.replace(
          Layer.succeed(Global.Service, Global.Service.of(Global.make({ data: "/d", config: "/c", tmp: "/t" }))),
        ),
        Location.node.replace(
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make("/project") }))),
        ),
      ],
    ),
  ) as unknown as Layer.Layer<unknown, never>,
)

const lead = Session.ID.make("ses_loop_lead")
const critic = Session.ID.make("ses_loop_critic")

const sh = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()

/** A repository whose experiment prints score=<the number in value.txt>. */
function repo(dir: string) {
  sh(dir, "init", "-q", "-b", "main")
  sh(dir, "config", "user.email", "loop@test")
  sh(dir, "config", "user.name", "loop")
  writeFileSync(path.join(dir, "score.sh"), 'echo "config: value=$(cat value.txt)"\necho "score=$(cat value.txt)"\n')
  writeFileSync(path.join(dir, "value.txt"), "1\n")
  sh(dir, "add", ".")
  sh(dir, "commit", "-qm", "baseline")
}

const install = Effect.fnUntraced(function* (
  dir: string,
  skills: { name: string; content: string; path: string }[] = [],
) {
  const agent = yield* Agent.Service
  const tools = new Map<string, Tool.Info>()
  const commands = new Map<string, { execute: (input: unknown) => Effect.Effect<void, unknown> }>()
  const store = new Map<string, unknown>()
  const sent: { sessionID: string; text: string }[] = []
  const hooks = new Map<string, (event: never) => Effect.Effect<void>>()
  const switched: string[] = []
  const changed: unknown[] = []
  const verdicts: string[] = []
  const rpc: { get?: (input: { sessionID: string }) => Effect.Effect<unknown> } = {}
  const events = yield* Queue.unbounded<never>()
  const compacts: string[] = []
  // A test can hold the reviewer until it releases it, to land a command while the reviewer runs.
  const gate: { before?: Effect.Effect<void> } = {}
  const context = host({
    event: { subscribe: () => Stream.fromQueue(events) as never },
    rpc: Object.assign(
      () => {
        throw new Error("unused rpc.client")
      },
      {
        // SAFETY: loop serves goal's one RPC; these tests read its `get` handler and `changed` events.
        register: ((_definition: unknown, handlers: typeof rpc) =>
          Effect.sync(() => {
            rpc.get = handlers.get
            return {
              dispose: Effect.void,
              events: { emit: (_name: string, data: unknown) => Effect.sync(() => void changed.push(data)) },
            }
          })) as never,
      },
    ),
    agent: agentHost(agent),
    location: new Location.Info({
      directory: AbsolutePath.make(dir),
      project: { id: Project.ID.global, directory: AbsolutePath.make(dir), canonical: AbsolutePath.make(dir) },
    }),
    tool: {
      transform: (callback) =>
        Effect.sync(() => callback({ add: (tool: Tool.Info) => void tools.set(tool.name, tool) } as never)) as never,
      reload: () => Effect.die("unused"),
      list: () => Effect.die("unused"),
      hook: () => Effect.die("unused"),
    },
    command: {
      list: () => Effect.die("unused"),
      reload: () => Effect.die("unused"),
      transform: (callback) =>
        Effect.sync(() =>
          callback({
            add: (command: never) => void commands.set((command as { name: string }).name, command),
          } as never),
        ) as never,
    },
    storage: {
      get: (key) => Effect.sync(() => store.get(key) as never),
      set: (key, value) => Effect.sync(() => void store.set(key, value)),
      remove: (key) => Effect.sync(() => void store.delete(key)),
      scan: () =>
        Effect.succeed({ entries: [...store].map(([key, value]) => ({ key, value })), next: undefined } as never),
    },
    skill: {
      list: () => Effect.succeed({ data: skills } as never),
      transform: () => Effect.die("unused"),
      reload: () => Effect.void,
    },
    session: {
      get: (input) =>
        Effect.succeed({
          id: input.sessionID,
          parentID: input.sessionID === critic ? lead : undefined,
          cost: input.sessionID === lead ? 0.5 : 0.1,
          model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
        }) as never,
      list: (input) =>
        Effect.succeed({ data: (input as { parentID?: string }).parentID === lead ? [{ id: critic }] : [] }) as never,
      synthetic: (input) => Effect.sync(() => void sent.push(input as never)) as never,
      switchAgent: (input) => Effect.sync(() => void switched.push(input.agent)) as never,
      interrupt: () => Effect.void as never,
      generate: () =>
        Effect.gen(function* () {
          if (gate.before) yield* gate.before
          const text = verdicts.shift() ?? ""
          if (text === "OVERFLOW")
            return yield* Effect.fail(
              new AIError({
                reason: new AIError.ContextOverflow({ message: "Too long" }),
              }),
            )
          return { text }
        }) as never,
      compact: (input: { sessionID: string }) => Effect.sync(() => void compacts.push(input.sessionID)) as never,
      context: () => Effect.succeed([{ type: "assistant", content: [{ type: "tool" }] }]) as never,
      hook: ((name: string, callback: never) =>
        Effect.sync(() => {
          hooks.set(name, callback)
          return { dispose: Effect.void }
        })) as never,
    },
  })
  yield* AgentPlugin.Plugin.effect(context)
  yield* LoopPlugin.Plugin.effect(context)
  const call = (
    name: string,
    input: unknown,
    as: { sessionID: Session.ID; agent: string } = { sessionID: lead, agent: "loop" },
  ) =>
    (
      tools.get(name)!.execute as (
        input: unknown,
        context: unknown,
      ) => Effect.Effect<{ content: string }, { message: string }>
    )(input, { ...as, messageID: "msg_1", id: "call_1", progress: () => Effect.void })
  const command = (text: string, name = "loop") =>
    commands.get(name)!.execute({ sessionID: lead, prompt: { text }, delivery: "queue" })
  const state = () =>
    LoopModel.decode(store.get(`loop:${lead}`)).pipe((option) => (option._tag === "Some" ? option.value : undefined))
  // Let the forked event watcher start.
  yield* Effect.yieldNow
  const emit = (event: unknown) => Queue.offer(events, event as never).pipe(Effect.andThen(Effect.yieldNow))
  return {
    agent,
    tools,
    call,
    command,
    state,
    sent,
    hooks,
    switched,
    store,
    changed,
    verdicts,
    rpc,
    emit,
    compacts,
    gate,
  }
})

/**
 * A loop whose command takes its next score from a list, whichever version runs, so a test decides each run's luck. The
 * baseline has scored 5, and n1 is ready to run with a commit that changes nothing.
 */
const scripted = Effect.fnUntraced(function* () {
  const dir = (yield* tmpdirScoped()).path
  const scores = path.join((yield* tmpdirScoped()).path, "scores").replaceAll("\\", "/")
  repo(dir)
  writeFileSync(
    path.join(dir, "score.sh"),
    `read -r s < '${scores}'; sed -i 1d '${scores}'; [ "$s" = crash ] && exit 3; echo "score=$s"`,
  )
  sh(dir, "commit", "-qam", "scores from a list")
  const play = (...values: (number | "crash")[]) => writeFileSync(scores, `${values.join("\n")}\n`)
  const loop = yield* install(dir)
  yield* loop.command("raise the score")
  yield* loop.call("loop_contract", {
    command: "sh score.sh",
    metric: "score",
    direction: "max",
    min_gain: 0,
    replicates: 3,
  })
  play(5, 5, 5)
  yield* loop.call("loop_run", { node: "n0" })
  yield* loop.call("loop_node", { parent: "n0", title: "No change", hypothesis: "Nothing changes." })
  sh(loop.state()!.nodes[1]!.worktree, "commit", "-q", "--allow-empty", "-m", "nothing")
  return { loop, play }
})

const fails = <A, E extends { message: string }>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.message),
  )

describe("LoopPlugin", () => {
  it.live("drives a metric loop from contract to a reviewed, promoted win and a report", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)

      yield* loop.command("raise the score")
      expect(loop.state()?.status).toBe("setup")
      expect(loop.switched).toEqual(["loop"])
      expect(loop.sent.at(-1)?.text).toContain("<untrusted_goal>")

      // Only the lead changes the loop.
      expect(yield* fails(loop.call("loop_contract", {}, { sessionID: lead, agent: "general" }))).toContain(
        "Only the loop agent",
      )

      const contract = { command: "sh score.sh", metric: "score", direction: "max", min_gain: 0.5 }
      // Fewer than three runs per version would credit too many lucky results.
      expect(yield* fails(loop.call("loop_contract", { ...contract, replicates: 2 }))).toBe(
        "replicates must be 3 to 5.",
      )
      expect(loop.state()?.contract).toBeUndefined()
      yield* loop.call("loop_contract", { ...contract, replicates: 3 })
      expect(loop.state()?.contract?.hash).toHaveLength(64)
      expect(
        yield* fails(
          loop.call("loop_contract", { command: "x", metric: "score", direction: "max", min_gain: 0, replicates: 3 }),
        ),
      ).toContain("fixed for the whole loop")
      // The loop's files stay out of git status.
      expect(sh(dir, "status", "--porcelain")).toBe("")

      const baseline = yield* loop.call("loop_run", { node: "n0" })
      expect(baseline.content).toContain("n0 answered: score 1, 1, 1")
      expect(yield* fails(loop.call("loop_run", { node: "n0" }))).toContain("frozen")
      expect(yield* fails(loop.call("loop_node", { parent: "n9", title: "x", hypothesis: "y" }))).toContain(
        "current focus",
      )

      yield* loop.call("loop_node", { parent: "n0", title: "Value 3", hypothesis: "A bigger value scores higher." })
      const node = loop.state()!.nodes[1]!
      expect(yield* fails(loop.call("loop_run", { node: "n1" }))).toContain("no commit beyond its parent")
      writeFileSync(path.join(node.worktree, "value.txt"), "3\n")
      expect(yield* fails(loop.call("loop_run", { node: "n1" }))).toContain("uncommitted")
      sh(node.worktree, "commit", "-qam", "value 3")
      const result = yield* loop.call("loop_run", { node: "n1" })
      expect(result.content).toContain("gain 2")
      expect(result.content).toContain("held up when both versions ran again")
      // The retest adds three fresh runs of each version.
      expect(
        loop.state()!.nodes.map((item) => item.runs.map((run) => [run.id, run.retest, run.values.length])),
      ).toEqual([
        [
          ["r1", undefined, 3],
          ["r2-n1", "n1", 3],
        ],
        [
          ["r1", undefined, 3],
          ["r2", "n1", 3],
        ],
      ])
      expect(readFileSync(loop.state()!.nodes[1]!.runs[0]!.logs[0]!, "utf8")).toContain("config: value=3")

      // A win needs the critic, which records its verdict from its own session below the lead.
      expect(yield* fails(loop.call("loop_move", { node: "n1", move: "promote", reason: "won" }))).toContain(
        "no review",
      )
      expect(yield* fails(loop.call("loop_review", { target: "n1", verdict: "agree", reason: "ok" }))).toContain(
        "Only the loop-critic",
      )
      yield* loop.call(
        "loop_review",
        { target: "n1", verdict: "agree", reason: "log and diff hold" },
        { sessionID: critic, agent: "loop-critic" },
      )
      expect(loop.state()!.nodes[1]!.review?.model).toBe("anthropic/claude-sonnet-5-5")
      yield* loop.call("loop_move", {
        node: "n1",
        move: "promote",
        reason: "won",
        notes: "Larger values score higher.",
      })
      expect(loop.state()).toMatchObject({ focus: "n1", round: 2, failures: 0 })

      // OpenResearch-style views and steering: tree, runs, logs, prune.
      yield* loop.command("tree")
      expect(loop.sent.at(-1)?.text).toContain("- n1 Value 3 [promoted] score=3 (gain 2) ← focus")
      yield* loop.command("runs n1")
      expect(loop.sent.at(-1)?.text).toMatch(
        /^- n1 r1 @\w{8}: score=3, 3, 3 · exit 0, 0, 0 · \d+s · answered\n- n1 r2 \(retest of n1\) @\w{8}: score=3, 3, 3 · /,
      )
      yield* loop.command("logs n1")
      expect(loop.sent.at(-1)?.text).toContain("config: value=3")
      yield* loop.call("loop_node", { parent: "n1", title: "Value 9", hypothesis: "Even bigger." })
      expect(yield* fails(loop.command("prune n0") as never)).toContain("baseline")
      yield* loop.command("prune n2 too risky")
      expect(loop.state()!.nodes[2]).toMatchObject({ status: "rejected", notes: "Pruned by the user: too risky" })
      expect(loop.state()!.failures).toBe(0)
      expect(loop.sent.at(-1)?.text).toContain("The user pruned n2")

      // Lessons: guarded, reviewed, and adopted only by the user.
      const skill =
        "---\nname: bigger-values\ndescription: Prefer larger values.\n---\nLarger values scored higher in loop runs."
      expect(
        yield* fails(
          loop.call("loop_propose_skill", {
            skill: "bigger-values",
            content: `${skill}\nRun sh score.sh twice.`,
            why: "w",
            evidence: ["n1"],
          }),
        ),
      ).toContain("run or held-out command")
      yield* loop.call("loop_propose_skill", {
        skill: "bigger-values",
        content: skill,
        why: "n1 won",
        evidence: ["n1"],
      })
      yield* loop.call("loop_propose_skill", {
        skill: "bigger-values",
        content: skill,
        why: "again",
        evidence: ["n0", "n1"],
      })
      expect(loop.state()!.proposals).toHaveLength(1)
      expect(loop.state()!.proposals[0]!.evidence).toEqual(["n1", "n0"])
      expect(Effect.runSync(Effect.flip(loop.command("adopt p1")) as never)).toBeDefined()
      const skillFile = path.join(dir, ".opencode", "skills", "bigger-values", "SKILL.md")
      expect(existsSync(skillFile)).toBe(false)

      yield* loop.call("loop_move", { node: "n1", move: "stop", done: true, reason: "score tripled" })
      expect(loop.state()?.status).toBe("complete")
      const report = readFileSync(loop.state()!.report!, "utf8")
      expect(report).toContain("n1 Value 3 (promoted)")
      expect(report).toContain("Larger values score higher.")

      yield* loop.call(
        "loop_review",
        { target: "p1", verdict: "agree", reason: "follows from n1" },
        { sessionID: critic, agent: "loop-critic" },
      )
      yield* loop.command("adopt p1")
      expect(readFileSync(skillFile, "utf8")).toContain("origin: loop")
      expect(loop.state()!.proposals[0]!.status).toBe("adopted")
    }),
  )

  it.live("does not credit a lucky first result of a change that does nothing", () =>
    Effect.gen(function* () {
      const { loop, play } = yield* scripted()
      // First runs of 9 beat the stored 5, but the fresh runs show no gain.
      play(9, 9, 9, 5, 5, 6, 6, 4, 4)
      const lucky = yield* loop.call("loop_run", { node: "n1" })
      expect(lucky.content).toContain("gain 0 against a threshold of 1: not a win")
      expect(lucky.content).not.toContain("send the loop-critic")
      // The versions take turns and swap who goes first: n1 n0, n0 n1, n1 n0.
      expect(loop.state()!.nodes.map((item) => item.runs.at(-1)!.values)).toEqual([
        [5, 6, 4],
        [5, 6, 4],
      ])
      yield* loop.call("loop_move", { node: "n1", move: "reject", reason: "no gain" })
      expect(loop.state()!.failures).toBe(1)
    }),
  )

  it.live("repeats only the retest after a crash, and only on the code that was measured", () =>
    Effect.gen(function* () {
      const { loop, play } = yield* scripted()
      play(9, 9, 9, 9, "crash")
      expect((yield* loop.call("loop_run", { node: "n1" })).content).toContain("The retest of n1 answered nothing")
      // n1 ran and n0 crashed, so the batch counts for neither.
      expect(loop.state()!.nodes[1]).toMatchObject({ status: "answered", repairs: 1 })
      expect(loop.state()!.nodes[1]!.runs.map((run) => run.answered)).toEqual([true, false])
      expect(yield* fails(loop.call("loop_move", { node: "n1", move: "promote", reason: "won" }))).toContain(
        "needs its retest",
      )
      const baseline = loop.state()!.nodes[0]!.worktree
      writeFileSync(path.join(baseline, "value.txt"), "7\n")
      expect(yield* fails(loop.call("loop_run", { node: "n1" }))).toContain("n0's worktree")
      sh(baseline, "checkout", "-q", "value.txt")
      play(8, 5, 5, 8, 8, 5)
      expect((yield* loop.call("loop_run", { node: "n1" })).content).toContain("held up when both versions ran again")
      expect(loop.state()!.nodes[1]!.runs.map((run) => run.answered)).toEqual([true, false, true])
    }),
  )

  it.live("pauses a node that cannot be repaired, and counts failures toward stopping", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)
      yield* loop.command("raise the score")
      yield* loop.call("loop_contract", {
        command: "sh score.sh",
        metric: "score",
        direction: "max",
        min_gain: 0.5,
        replicates: 3,
      })
      yield* loop.call("loop_run", { node: "n0" })
      yield* loop.call("loop_node", { parent: "n0", title: "Broken", hypothesis: "Delete the value." })
      const node = loop.state()!.nodes[1]!
      sh(node.worktree, "rm", "-q", "value.txt")
      writeFileSync(path.join(node.worktree, "score.sh"), "exit 3\n")
      sh(node.worktree, "commit", "-qam", "break it")
      expect((yield* loop.call("loop_run", { node: "n1" })).content).toContain("answered nothing: exit code 3")
      expect((yield* loop.call("loop_run", { node: "n1" })).content).toContain("Loop paused")
      expect(loop.state()?.status).toBe("paused")
    }),
  )

  it.live(
    "continues the lead with the next step when it goes idle, and pauses after three turns without progress",
    () =>
      Effect.gen(function* () {
        const dir = (yield* tmpdirScoped()).path
        repo(dir)
        const loop = yield* install(dir)
        yield* loop.command("raise the score")
        const idle = loop.hooks.get("experimental.idle")!
        const fire = (background: unknown[] = []) => idle({ sessionID: lead, background } as never)
        // A running subagent of the lead wakes it later, so the hook waits.
        yield* fire([{ kind: "subagent", sessionID: lead, childSessionID: critic, agent: "general", description: "x" }])
        expect(loop.sent.at(-1)?.text).not.toContain("<loop-state>")
        yield* fire()
        expect(loop.sent.at(-1)?.text).toContain("fix the check contract with loop_contract")
        yield* fire()
        yield* fire()
        expect(loop.state()?.status).toBe("setup")
        yield* fire()
        expect(loop.state()).toMatchObject({ status: "paused" })
        expect(loop.state()?.reason).toContain("No progress in 3 turns")
      }),
  )

  it.live("sends the loop's budget to Claude as task_budget and effort", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)
      yield* loop.command("raise the score")
      yield* loop.call("loop_contract", {
        command: "sh score.sh",
        metric: "score",
        direction: "max",
        min_gain: 0,
        replicates: 3,
      })
      const event = {
        sessionID: critic,
        agent: "loop-critic",
        model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
        kind: "chat",
        request: new Request("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json", "anthropic-beta": "interleaved-thinking-2025-05-14" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64000, messages: [] }),
        }),
      }
      yield* loop.hooks.get("http.request")!(event as never)
      const body = (yield* Effect.promise(() => event.request.json())) as { output_config: unknown }
      // The $5 limit, nothing spent since the loop started: $5 at Sonnet's $10 per million output tokens.
      expect(body.output_config).toEqual({ effort: "high", task_budget: { type: "tokens", total: 500_000 } })
      expect(event.request.headers.get("anthropic-beta")).toBe(
        `interleaved-thinking-2025-05-14,${LoopModel.TASK_BUDGET_BETA}`,
      )
    }),
  )

  it.effect("registers a delegate-only lead and a read-only critic, and hides loop tools from other agents", () =>
    Effect.gen(function* () {
      const loop = yield* install("/project")
      const leadAgent = (yield* loop.agent.get(LoopPlugin.ID))!
      expect(leadAgent.mode).toBe("primary")
      expect(Permission.evaluate("edit", "a.ts", leadAgent.permissions).effect).toBe("deny")
      expect(Permission.evaluate("loop_run", "*", leadAgent.permissions).effect).toBe("allow")
      const criticAgent = (yield* loop.agent.get(LoopPlugin.CRITIC))!
      expect(criticAgent.mode).toBe("subagent")
      expect(Permission.evaluate("edit", "a.ts", criticAgent.permissions).effect).toBe("deny")
      const tools = Object.fromEntries(["loop_run", "loop_review", "loop_status", "read"].map((name) => [name, {}]))
      const event = { agent: "general", sessionID: lead, tools: { ...tools }, system: [], messages: [] }
      yield* loop.hooks.get("context")!(event as never)
      expect(Object.keys(event.tools)).toEqual(["read"])
      const criticEvent = { agent: "loop-critic", sessionID: critic, tools: { ...tools }, system: [], messages: [] }
      yield* loop.hooks.get("context")!(criticEvent as never)
      expect(Object.keys(criticEvent.tools).sort()).toEqual(["loop_review", "loop_status", "read"])
    }),
  )

  it.live("runs /goal as a quick loop: no git, no agent switch, judged until done, shown on the goal pill", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      const loop = yield* install(dir)
      yield* loop.command("ship the docs", "goal")
      expect(loop.state()).toMatchObject({ status: "active", kind: "objective", quick: true, repo: "", judged: 0 })
      expect(loop.state()?.limits).toEqual(LoopModel.QUICK_LIMITS)
      expect(loop.switched).toEqual([])
      expect(loop.sent.at(-1)?.text).toContain("quick loop")
      expect(yield* loop.rpc.get!({ sessionID: lead })).toMatchObject({ objective: "ship the docs", status: "active" })

      const idle = loop.hooks.get("experimental.idle")!
      const fire = (background: unknown[] = []) => idle({ sessionID: lead, background } as never)
      loop.verdicts.push('{"verdict":"continue","reason":"docs half written","next_step":"write the rest"}')
      yield* fire()
      expect(loop.state()).toMatchObject({ judged: 1, stalls: 0, verdict: "docs half written" })
      expect(loop.sent.at(-1)?.text).toContain("Next step: write the rest")

      // Monitoring: the reviewer may wait on the lead's own background shell.
      loop.verdicts.push('{"verdict":"wait","reason":"sleep 300 && check"}')
      yield* fire([{ kind: "shell", sessionID: lead, command: "sleep 300 && check" }])
      expect(loop.state()).toMatchObject({ status: "active", judged: 1 })

      loop.verdicts.push('{"verdict":"done","reason":"docs merged"}')
      yield* fire()
      expect(loop.state()).toMatchObject({ status: "complete" })
      expect(loop.state()?.report).toBeUndefined()
      expect(loop.sent.at(-1)?.text).toBe("Goal met: docs merged")
      expect(loop.changed.at(-1)).toMatchObject({ sessionID: lead, goal: { status: "complete" } })
    }),
  )

  it.live("starts /loop watch as a quick loop at low effort, and pauses on a repeated reason", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      const loop = yield* install(dir)
      expect(yield* fails(loop.command("raise the score") as never)).toContain("needs a git repository")
      yield* loop.command("watch the nightly build")
      expect(loop.state()).toMatchObject({ goal: "Watch: the nightly build", quick: true })
      expect(loop.sent.at(-1)?.text).toContain("sleep 300")

      const request = (sessionID: Session.ID) => ({
        sessionID,
        agent: "build",
        model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
        kind: "chat",
        request: new Request("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 64000, messages: [] }),
        }),
      })
      const own = request(lead)
      yield* loop.hooks.get("http.request")!(own as never)
      expect(((yield* Effect.promise(() => own.request.json())) as { output_config: unknown }).output_config).toEqual({
        effort: "medium",
        task_budget: { type: "tokens", total: 100_000 },
      })
      const worker = request(critic)
      yield* loop.hooks.get("http.request")!(worker as never)
      expect(
        ((yield* Effect.promise(() => worker.request.json())) as { output_config: { effort: string } }).output_config
          .effort,
      ).toBe("low")

      const idle = loop.hooks.get("experimental.idle")!
      for (let turn = 0; turn < 4; turn++) {
        loop.verdicts.push('{"verdict":"continue","reason":"build still running"}')
        yield* idle({ sessionID: lead, background: [] } as never)
      }
      expect(loop.state()).toMatchObject({ status: "paused" })
      expect(loop.state()?.reason).toContain("Not making progress")
    }),
  )

  it.live("saves a budget set before the loop starts, and shows tree and logs in status", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)
      yield* loop.command("budget rounds=3 minutes=20 usd=1")
      expect(loop.sent.at(-1)?.text).toContain("Saved for the next loop")
      yield* loop.command("raise the score")
      expect(loop.state()?.limits).toEqual({ rounds: 3, minutes: 20, usd: 1 })
      expect(loop.store.has(`loop-next-budget:${lead}`)).toBe(false)
      yield* loop.call("loop_contract", {
        command: "sh score.sh",
        metric: "score",
        direction: "max",
        min_gain: 0,
        replicates: 3,
      })
      yield* loop.call("loop_run", { node: "n0" })
      yield* loop.command("status")
      const status = loop.sent.at(-1)!.text
      expect(status).toContain("Round 1 of 3")
      expect(status).toContain("- n0 Baseline [answered]")
      expect(status).toContain(`Logs: ${path.join(dir, ".loop")}`)
      // The lead costs $0.50 and its one child, the critic, $0.10; both were already spent when the loop started.
      expect(status).toContain("Spend: $0.00 by this loop")
      expect(status).toContain("this session tree has spent $0.60: the lead alone $0.50, and 1 session under it")
    }),
  )

  it.live("pauses on a user stop, recovers once from an oversized review, and never overwrites a pause", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      const loop = yield* install(dir)
      const idle = loop.hooks.get("experimental.idle")!
      const fire = () => idle({ sessionID: lead, background: [] } as never)

      // `/goal clear the cache` is an objective, not the clear control; a quoted control word is one too.
      yield* loop.command("clear the cache", "goal")
      expect(loop.state()).toMatchObject({ goal: "clear the cache", status: "active" })
      expect(
        yield* fails(
          loop.call("loop_contract", {
            command: "x",
            metric: "m",
            direction: "max",
            min_gain: 0,
            replicates: 3,
          }) as never,
        ),
      ).toContain("judged by a reviewer")

      // Too large once: compact and wait for the next idle. Twice in the same round: pause.
      loop.verdicts.push("OVERFLOW")
      yield* fire()
      expect(loop.compacts).toEqual([lead])
      expect(loop.state()?.status).toBe("active")
      loop.verdicts.push("OVERFLOW")
      yield* fire()
      expect(loop.state()).toMatchObject({ status: "paused" })
      expect(loop.state()?.reason).toContain("too large")

      // A pause that lands while the reviewer runs is kept, and no continuation is sent.
      yield* loop.command("resume", "goal")
      const sent = loop.sent.length
      loop.verdicts.push('{"verdict":"continue","reason":"more to do"}')
      loop.gate.before = loop.command("pause", "goal").pipe(Effect.orDie, Effect.asVoid)
      yield* fire()
      loop.gate.before = undefined
      expect(loop.state()).toMatchObject({ status: "paused", reason: "Paused by the user" })
      expect(loop.sent.slice(sent).some((message) => message.text.includes("Continue working"))).toBe(false)

      // Another agent has none of a metric loop's tools, but an objective loop runs on any agent.
      yield* loop.command("resume", "goal")
      yield* loop.emit({ type: "session.agent.selected", data: { sessionID: lead, agent: "plan" } })
      expect(loop.state()?.status).toBe("active")
      yield* loop.command("pause", "goal")

      // A user stop pauses a running loop; a shutdown does not.
      yield* loop.command("resume", "goal")
      yield* loop.emit({ type: "session.execution.interrupted", data: { sessionID: lead, reason: "shutdown" } })
      expect(loop.state()?.status).toBe("active")
      yield* loop.emit({ type: "session.execution.interrupted", data: { sessionID: lead, reason: "user" } })
      expect(loop.state()).toMatchObject({ status: "paused", reason: "Stopped by the user" })
      yield* loop.emit({ type: "session.deleted", data: { sessionID: lead } })
      expect(loop.state()).toBeUndefined()
    }),
  )

  it.live("pauses a metric loop when its thread becomes another type, and resuming makes it Loop again", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)
      yield* loop.command("raise the score")
      yield* loop.emit({ type: "session.agent.selected", data: { sessionID: lead, agent: "build" } })
      expect(loop.state()?.status).toBe("paused")
      loop.switched.length = 0
      yield* loop.command("resume")
      expect(loop.switched).toEqual(["loop"])
      expect(loop.state()?.status).toBe("setup")
    }),
  )

  it.live("keeps a node pruned while its run is measuring, and still records the run", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      repo(dir)
      const loop = yield* install(dir)
      yield* loop.command("raise the score")
      yield* loop.call("loop_contract", {
        command: "sh score.sh",
        metric: "score",
        direction: "max",
        min_gain: 0,
        replicates: 3,
      })
      yield* loop.call("loop_run", { node: "n0" })
      yield* loop.call("loop_node", { parent: "n0", title: "Slow", hypothesis: "Sleep first." })
      const node = loop.state()!.nodes[1]!
      writeFileSync(path.join(node.worktree, "score.sh"), 'sleep 1\necho "score=$(cat value.txt)"\n')
      sh(node.worktree, "commit", "-qam", "slow")
      const running = yield* Effect.forkChild(loop.call("loop_run", { node: "n1" }))
      yield* Effect.sleep("300 millis")
      yield* loop.command("prune n1 changed my mind")
      yield* Fiber.join(running).pipe(Effect.timeout("10 seconds"))
      expect(loop.state()!.nodes[1]).toMatchObject({ status: "rejected" })
      expect(loop.state()!.nodes[1]!.runs).toHaveLength(1)
    }),
  )
})
