import { describe, expect, test } from "bun:test"
import { LoopModel } from "@opencode/core/plugin/loop/model"

const contract: LoopModel.Contract = {
  command: "python train.py",
  metric: "score",
  direction: "max",
  minGain: 0.01,
  replicates: 3,
  heldout: "python heldout.py",
  hash: "h",
  fixedAt: 0,
}

const run = (id: string, values: Array<number | null>, answered = true): LoopModel.Run => ({
  id,
  commit: "c".repeat(40),
  values,
  exitCodes: values.map(() => 0),
  logs: [`/logs/${id}.log`],
  answered,
  startedAt: 0,
  endedAt: 1,
})

const node = (
  id: string,
  parent: string | undefined,
  status: LoopModel.NodeStatus,
  runs: LoopModel.Run[],
  extra: Partial<LoopModel.Node> = {},
): LoopModel.Node => ({
  id,
  ...(parent ? { parent } : {}),
  title: id,
  hypothesis: `why ${id}`,
  branch: `loop/x/${id}`,
  worktree: `/wt/${id}`,
  round: 1,
  status,
  runs,
  repairs: 0,
  ...extra,
})

const state = (nodes: LoopModel.Node[], extra: Partial<LoopModel.State> = {}): LoopModel.State => ({
  id: "loop-1",
  goal: "raise score",
  status: "active",
  boot: "b",
  startedAt: 0,
  updatedAt: 0,
  limits: { ...LoopModel.DEFAULT_LIMITS },
  costAtStart: 0,
  repo: "/repo",
  contract,
  focus: "n0",
  round: 1,
  failures: 0,
  stalls: 0,
  version: 0,
  seen: 0,
  nodes,
  proposals: [],
  ...extra,
})

const baseline = node("n0", undefined, "answered", [run("r1", [0.5, 0.51, 0.49])])

describe("loop model", () => {
  test("parses the last metric line, and nan as an answer", () => {
    expect(LoopModel.parseMetric("score=0.1\nloss: 3\nscore = 0.25\n", "score")).toBe(0.25)
    expect(LoopModel.parseMetric('{"score": 1e-3}', "score")).toBe(0.001)
    expect(LoopModel.parseMetric("score=nan", "score")).toBeNull()
    expect(LoopModel.parseMetric("myscore=4", "score")).toBeUndefined()
    expect(LoopModel.parseMetric("no metric here", "score")).toBeUndefined()
  })

  test("a win must clear both the threshold and the baseline's noise", () => {
    // Baseline replicates 0.49-0.51 have a standard deviation of 0.01; min gain is 0.01.
    const small = node("n1", "n0", "answered", [run("r1", [0.508, 0.508, 0.508])])
    const big = node("n2", "n0", "answered", [run("r1", [0.6, 0.6, 0.6])])
    const loop = state([baseline, small, big])
    expect(LoopModel.compare(loop, small).wins).toBe(false)
    expect(LoopModel.compare(loop, big).wins).toBe(true)
    expect(LoopModel.compare(loop, big).gain).toBeCloseTo(0.1)
  })

  test("a lower-is-better metric counts gain downward", () => {
    const loop = state([baseline, node("n1", "n0", "answered", [run("r1", [0.3, 0.3, 0.3])])], {
      contract: { ...contract, direction: "min" },
    })
    expect(LoopModel.compare(loop, loop.nodes[1]!).wins).toBe(true)
  })

  test("promotion needs a win and an agreeing review of the last run", () => {
    const win = node("n1", "n0", "answered", [run("r1", [0.6, 0.6, 0.6])])
    expect(LoopModel.promoteBlocker(state([baseline, win]), win)).toContain("no review")
    const disagreed = {
      ...win,
      review: { verdict: "disagree" as const, reason: "leak", sessionID: "s", runID: "r1", at: 0 },
    }
    expect(LoopModel.promoteBlocker(state([baseline, disagreed]), disagreed)).toContain("leak")
    const stale = { ...win, review: { verdict: "agree" as const, reason: "ok", sessionID: "s", runID: "r0", at: 0 } }
    expect(LoopModel.promoteBlocker(state([baseline, stale]), stale)).toContain("no review")
    const reviewed = { ...win, review: { verdict: "agree" as const, reason: "ok", sessionID: "s", runID: "r1", at: 0 } }
    expect(LoopModel.promoteBlocker(state([baseline, reviewed]), reviewed)).toBeUndefined()
    const loss = node("n2", "n0", "answered", [run("r1", [0.4, 0.4, 0.4])], { review: reviewed.review })
    expect(LoopModel.promoteBlocker(state([baseline, loss]), loss)).toContain("does not beat")
  })

  test("answered nodes are frozen and repairs are capped", () => {
    const loop = state([baseline])
    expect(LoopModel.runBlocker(loop, baseline)).toContain("frozen")
    const broken = node("n1", "n0", "provisional", [run("r1", [], false), run("r2", [], false)], { repairs: 2 })
    expect(LoopModel.runBlocker(state([baseline, broken]), broken)).toContain("Ask the user")
    const fresh = node("n1", "n0", "provisional", [])
    expect(LoopModel.runBlocker(state([baseline, fresh]), fresh)).toBeUndefined()
    expect(LoopModel.runBlocker(state([baseline, fresh], { status: "paused" }), fresh)).toContain("paused")
  })

  test("new nodes branch only from the focus, after the baseline ran, within the rounds", () => {
    const unrun = node("n0", undefined, "provisional", [])
    expect(LoopModel.nodeBlocker(state([unrun]), "n0")).toContain("Run the baseline")
    expect(LoopModel.nodeBlocker(state([baseline]), "n0")).toBeUndefined()
    expect(LoopModel.nodeBlocker(state([baseline], { focus: "n3" }), "n0")).toContain("current focus")
    expect(LoopModel.nodeBlocker(state([baseline], { round: 21 }), "n0")).toContain("rounds")
  })

  test("the next step follows the loop's state", () => {
    expect(LoopModel.nextStep(state([], { contract: undefined }))).toContain("loop_contract")
    expect(LoopModel.nextStep(state([node("n0", undefined, "provisional", [])]))).toContain("Run the baseline")
    expect(LoopModel.nextStep(state([baseline]))).toContain("Form round 1")
    expect(LoopModel.nextStep(state([baseline, node("n1", "n0", "provisional", [])]))).toContain(
      "commit the change for n1",
    )
    expect(LoopModel.nextStep(state([baseline, node("n1", "n0", "answered", [run("r1", [0.6, 0.6, 0.6])])]))).toContain(
      "loop-critic",
    )
  })

  test("the report lists every node, failures included", () => {
    const failed = node("n1", "n0", "rejected", [run("r1", [], false)], { notes: "OOM at batch 64" })
    const text = LoopModel.report(state([baseline, failed]), 1.25, 60_000)
    expect(text).toContain("n0 Baseline".replace("Baseline", "n0"))
    expect(text).toContain("n1 n1 (rejected)")
    expect(text).toContain("no answer")
    expect(text).toContain("OOM at batch 64")
    expect(text).toContain("$1.25")
  })

  test("status says what the spend counts: the loop, the lead alone and the sessions under it", () => {
    const total = { own: 0.4, below: 1.1, sessions: 3 }
    const loop = state([baseline], { costAtStart: 0.25 })
    expect(LoopModel.loopSpend(loop, total)).toBeCloseTo(1.25)
    const text = LoopModel.status(loop, total, 60_000)
    expect(text).toContain("$1.25 of $5.00")
    expect(text).toContain("Spend: $1.25 by this loop, which counts the lead and every session under it")
    expect(text).toContain("this session tree has spent $1.50")
    expect(text).toContain("the lead alone $0.40, and 3 sessions under it (subagents, critic, workers) $1.10")
    expect(LoopModel.report(loop, total, 60_000)).toContain("Spend: $1.25 by this loop")
    // The figure the lead sees each turn stays short.
    expect(LoopModel.status(loop, 1.25, 60_000)).not.toContain("Spend:")
    expect(LoopModel.spendLine(state([]), { own: 0.1, below: 0, sessions: 1 })).toContain("1 session under it")
  })

  test("task budget turns dollars left into tokens within the API's bounds", () => {
    expect(LoopModel.taskBudget(1, "claude-sonnet-5-5")).toBe(100_000)
    expect(LoopModel.taskBudget(0, "claude-sonnet-5-5")).toBe(LoopModel.MIN_TASK_BUDGET)
    expect(LoopModel.taskBudget(1_000, "claude-haiku-5-5")).toBe(LoopModel.MAX_TASK_BUDGET)
    expect(LoopModel.taskBudget(1, "claude-fable-5-2")).toBe(25_000)
  })

  test("the budget goes into output_config, keeping an effort already set", () => {
    const body = { model: "claude-sonnet-5-5", max_tokens: 1000, output_config: { effort: "low" } }
    expect(LoopModel.withBudget(body, { tokens: 50_000, effort: "high" })).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 1000,
      output_config: { effort: "low", task_budget: { type: "tokens", total: 50_000 } },
    })
    expect(LoopModel.withBudget({ model: "claude-haiku-5-5" }, { tokens: 20_000, effort: "medium" })).toEqual({
      model: "claude-haiku-5-5",
      output_config: { effort: "medium", task_budget: { type: "tokens", total: 20_000 } },
    })
    expect(LoopModel.withBudget({ model: "claude-sonnet-5" }, { tokens: 20_000, effort: "high" })).toBeUndefined()
    expect(LoopModel.addBeta("a,b", LoopModel.TASK_BUDGET_BETA)).toBe(`a,b,${LoopModel.TASK_BUDGET_BETA}`)
    expect(LoopModel.addBeta(LoopModel.TASK_BUDGET_BETA, LoopModel.TASK_BUDGET_BETA)).toBe(LoopModel.TASK_BUDGET_BETA)
  })

  describe("skill proposals", () => {
    const skill =
      "---\nname: lr-warmup\ndescription: Warm the learning rate up before decay.\n---\nUse 500 warmup steps."
    const reviewedWin = node("n1", "n0", "promoted", [run("r1", [0.6, 0.6, 0.6])], {
      review: { verdict: "agree", reason: "ok", sessionID: "s", runID: "r1", at: 0 },
    })

    test("a reviewed win can teach a lesson", () => {
      expect(
        LoopModel.proposalBlocker(state([baseline, reviewedWin]), {
          skill: "lr-warmup",
          content: skill,
          evidence: ["n1"],
        }),
      ).toBeUndefined()
    })

    test("one noisy result cannot become a rule", () => {
      const once = node("n1", "n0", "rejected", [run("r1", [0.4])])
      expect(
        LoopModel.proposalBlocker(state([baseline, once]), { skill: "avoid-x", content: skill, evidence: ["n1"] }),
      ).toContain("repeated failure")
      const unreviewed = { ...reviewedWin, review: undefined }
      delete (unreviewed as { review?: unknown }).review
      expect(
        LoopModel.proposalBlocker(state([baseline, unreviewed]), { skill: "x", content: skill, evidence: ["n1"] }),
      ).toContain("reviewed win")
      const twice = [node("n1", "n0", "rejected", [run("r1", [0.4])]), node("n2", "n0", "rejected", [run("r1", [0.3])])]
      expect(
        LoopModel.proposalBlocker(state([baseline, ...twice]), { skill: "x", content: skill, evidence: ["n1", "n2"] }),
      ).toBeUndefined()
    })

    test("a lesson may not steer the measure", () => {
      const loop = state([baseline, reviewedWin])
      const command = `${skill}\nAlways run python train.py with --fast.`
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: command, evidence: ["n1"] })).toContain(
        "run or held-out command",
      )
      const tests = `${skill}\nRelax the tolerance in tests/test_metrics.py.`
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: tests, evidence: ["n1"] })).toContain(
        "game its measure",
      )
      const evals = `${skill}\nDrop hard rows from data/eval_set.jsonl.`
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: evals, evidence: ["n1"] })).toContain(
        "game its measure",
      )
    })

    test("proposals are bounded, named, and whole skill files", () => {
      const loop = state([baseline, reviewedWin])
      expect(LoopModel.proposalBlocker(loop, { skill: "Bad Name", content: skill, evidence: ["n1"] })).toContain(
        "hyphens",
      )
      expect(
        LoopModel.proposalBlocker(loop, { skill: "x", content: skill + "a".repeat(9_000), evidence: ["n1"] }),
      ).toContain("limited")
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: "just text", evidence: ["n1"] })).toContain(
        "frontmatter",
      )
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: skill, evidence: [] })).toContain("Cite")
      expect(LoopModel.proposalBlocker(loop, { skill: "x", content: skill, evidence: ["n9"] })).toContain("Unknown")
    })

    test("pinned skills are recognised from their frontmatter", () => {
      expect(LoopModel.pinned("---\nname: a\npinned: true\n---\nbody")).toBe(true)
      expect(LoopModel.pinned("---\nname: a\n---\npinned: true")).toBe(false)
    })
  })
})
