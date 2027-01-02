export * as LoopModel from "./model.js"

import { Schema } from "effect"

/**
 * Fork-only. The pure half of loop mode (`../loop.ts`): the loop's stored state and the rules that decide what a move
 * may do. Everything here is a plain function of the state, so the rules are tested without a session.
 *
 * The loop follows alphaXiv/OpenResearch's experiment tree (agent-skills/orx-experiment-tree): a baseline with one
 * fixed run command, child nodes that each change one thing, rounds of sibling options under the last winner, nodes
 * frozen once a run answered them, and four moves after each result (repair, refill, promote, stop).
 */

export const DEFAULT_LIMITS = { rounds: 20, minutes: 120, usd: 5 } as const
/**
 * Quick loops (`/goal`, `/loop watch`): the off-ramp for simple asks such as monitoring a job. No contract, baseline,
 * critic or tree, and no git needed; a reviewer judges each turn. Rounds count reviewer rounds here.
 */
export const QUICK_LIMITS = { rounds: 50, minutes: 240, usd: 1 } as const
/** OpenResearch stops after about three consecutive failed or regressed runs. */
export const MAX_FAILURES = 3
/** Two unanswered runs on one node means the loop asks the user (OpenResearch repair.md). */
export const MAX_REPAIRS = 2
/** Continuations without any change to the loop before it pauses. */
export const MAX_STALLS = 3
/**
 * Fewest runs per version. With fewer, a loop that only tries changes that do nothing credits one too often (the table in
 * docs/loop-mode.md). Loops stored with a smaller contract still load, and their retests use this minimum.
 */
export const MIN_REPLICATES = 3
export const MAX_REPLICATES = 5
/** Batches a retest may take: a second one only when the first is too close to call. */
export const MAX_RETEST_BATCHES = 2
/** Objective loops: the backstop on reviewer rounds, as upstream /goal's MAX_ROUNDS. */
export const MAX_JUDGED = 50
/** The API's minimum task budget. */
export const MIN_TASK_BUDGET = 20_000
export const MAX_TASK_BUDGET = 1_000_000
export const TASK_BUDGET_BETA = "task-budgets-2026-03-13"

export const Direction = Schema.Literals(["max", "min"])
export type Direction = typeof Direction.Type

export const Limits = Schema.Struct({ rounds: Schema.Finite, minutes: Schema.Finite, usd: Schema.Finite })
export type Limits = typeof Limits.Type

/** The words after `/loop` that act on the session's loop instead of naming a goal. */
const CONTROLS = new Set("status tree runs logs prune pause resume clear budget adopt reject watch".split(" "))

/** Text for `/loop` that always reads as a goal, for one that starts with a control's word ("watch the loss fall"). */
export const goalText = (goal: string) =>
  CONTROLS.has(goal.trim().split(/\s+/)[0]?.toLowerCase() ?? "") ? `Goal: ${goal.trim()}` : goal

/** All-time spend in USD of the lead (`own`) and of the `sessions` at any depth below it (`below`). */
export type Tally = { readonly own: number; readonly below: number; readonly sessions: number }

/** Fixed when the loop starts and never changed after: the run command is the experiment's contract. */
export const Contract = Schema.Struct({
  command: Schema.String,
  metric: Schema.String,
  direction: Direction,
  /** The smallest improvement over the parent that counts as a win, in the metric's units. */
  minGain: Schema.Finite,
  replicates: Schema.Finite,
  /** Run on the winner and on the baseline before the loop may stop as done. */
  heldout: Schema.optionalKey(Schema.String),
  timeoutMinutes: Schema.optionalKey(Schema.Finite),
  hash: Schema.String,
  fixedAt: Schema.Finite,
})
export type Contract = typeof Contract.Type

/** `null` is a run that printed `nan`: an answer, unlike a crash. */
export const Value = Schema.NullOr(Schema.Finite)

export const Run = Schema.Struct({
  id: Schema.String,
  commit: Schema.String,
  /** One value per replicate; missing when a replicate printed no metric. */
  values: Schema.Array(Value),
  exitCodes: Schema.Array(Schema.Finite),
  logs: Schema.Array(Schema.String),
  answered: Schema.Boolean,
  heldout: Schema.optionalKey(Schema.Boolean),
  /** Set on a retest's runs, to the node whose win is being retested: on that node and on its parent. */
  retest: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  startedAt: Schema.Finite,
  endedAt: Schema.optionalKey(Schema.Finite),
})
export type Run = typeof Run.Type

export const Review = Schema.Struct({
  verdict: Schema.Literals(["agree", "disagree"]),
  reason: Schema.String,
  sessionID: Schema.String,
  model: Schema.optionalKey(Schema.String),
  runID: Schema.String,
  at: Schema.Finite,
})
export type Review = typeof Review.Type

export const NodeStatus = Schema.Literals(["provisional", "answered", "promoted", "rejected"])
export type NodeStatus = typeof NodeStatus.Type

export const Node = Schema.Struct({
  id: Schema.String,
  parent: Schema.optionalKey(Schema.String),
  title: Schema.String,
  hypothesis: Schema.String,
  branch: Schema.String,
  worktree: Schema.String,
  round: Schema.Finite,
  status: NodeStatus,
  runs: Schema.Array(Run),
  repairs: Schema.Finite,
  review: Schema.optionalKey(Review),
  notes: Schema.optionalKey(Schema.String),
})
export type Node = typeof Node.Type

/**
 * A lesson the loop proposes for the skills (Hermes-style learning): stored with the loop, never written
 * to the skills folder until the researcher adopts it with `/loop adopt`.
 */
export const Proposal = Schema.Struct({
  id: Schema.String,
  skill: Schema.String,
  kind: Schema.Literals(["new", "patch"]),
  /** The whole SKILL.md as it would be after adoption. */
  content: Schema.String,
  /** The skill's text when proposed, for a patch: adoption refuses if the skill changed since. */
  base: Schema.optionalKey(Schema.String),
  why: Schema.String,
  evidence: Schema.Array(Schema.String),
  status: Schema.Literals(["pending", "adopted", "rejected"]),
  review: Schema.optionalKey(
    Schema.Struct({
      verdict: Schema.Literals(["agree", "disagree"]),
      reason: Schema.String,
      sessionID: Schema.String,
      model: Schema.optionalKey(Schema.String),
      at: Schema.Finite,
    }),
  ),
  at: Schema.Finite,
})
export type Proposal = typeof Proposal.Type

export const MAX_PROPOSAL = 8_000

export const Status = Schema.Literals(["setup", "active", "paused", "complete"])
export type Status = typeof Status.Type

export const State = Schema.Struct({
  id: Schema.String,
  goal: Schema.String,
  status: Status,
  reason: Schema.optionalKey(Schema.String),
  boot: Schema.String,
  startedAt: Schema.Finite,
  updatedAt: Schema.Finite,
  limits: Limits,
  /** Spend of the session tree when the loop started, so earlier chat in the session does not count. */
  costAtStart: Schema.Finite,
  repo: Schema.String,
  contract: Schema.optionalKey(Contract),
  /** The node the next round branches from: the baseline, then each promoted winner. */
  focus: Schema.optionalKey(Schema.String),
  round: Schema.Finite,
  failures: Schema.Finite,
  stalls: Schema.Finite,
  /** Bumped on every change to the loop; the idle hook compares it to tell progress from a stall. */
  version: Schema.Finite,
  seen: Schema.Finite,
  nodes: Schema.Array(Node),
  report: Schema.optionalKey(Schema.String),
  proposals: Schema.Array(Proposal),
  /**
   * `metric` (the default) runs the experiment tree; `objective` has no number to move and runs until a reviewer finds
   * the goal met from evidence, as upstream's `/goal` did before loop mode superseded it.
   */
  kind: Schema.optionalKey(Schema.Literals(["metric", "objective"])),
  /** Objective loops: continuations sent since the loop started or was last resumed. */
  judged: Schema.optionalKey(Schema.Finite),
  /** Objective loops: the reviewer's last reason, to tell a stall from progress. */
  verdict: Schema.optionalKey(Schema.String),
  /** Quick loops run on the session's own agent, at low effort, with no report file. Always objective. */
  quick: Schema.optionalKey(Schema.Boolean),
})
export type State = typeof State.Type

export const decode = Schema.decodeUnknownOption(State)

export function node(loop: State, id: string) {
  return loop.nodes.find((item) => item.id === id)
}

export function baseline(loop: State) {
  return loop.nodes.find((item) => item.parent === undefined)
}

/** The last run, which is the one a review or a move is about. */
export function lastRun(item: Node) {
  return item.runs.at(-1)
}

/** The mean of a run's values, `null` when any replicate printed `nan`, `undefined` when it answered nothing. */
export function mean(run: Run | undefined): number | null | undefined {
  if (run === undefined || !run.answered || run.values.length === 0) return undefined
  return average(run.values)
}

/** `null` when any value is `nan`. */
function average(values: ReadonlyArray<number | null>) {
  return values.reduce((sum, value) => (sum === null || value === null ? null : sum + value / values.length), 0)
}

/** The standard deviation within groups of runs, pooled over the groups; 0 when no group has two values. */
function spread(groups: ReadonlyArray<ReadonlyArray<number | null>>) {
  const known = groups.map((group) => group.filter((value) => value !== null)).filter((group) => group.length > 1)
  const freedom = known.reduce((sum, group) => sum + group.length - 1, 0)
  if (freedom === 0) return 0
  const squares = known.flatMap((group) => {
    const center = group.reduce((sum, value) => sum + value, 0) / group.length
    return group.map((value) => (value - center) ** 2)
  })
  return Math.sqrt(squares.reduce((sum, value) => sum + value, 0) / freedom)
}

/** The baseline's spread across replicates: a gain inside it is noise, whatever the threshold says. */
export function noise(loop: State) {
  return spread([lastAnswered(baseline(loop))?.values ?? []])
}

/** The last answered run of the node's own round: held-out checks and retests are kept apart from it. */
export function lastAnswered(item: Node | undefined) {
  return item?.runs.findLast((run) => run.answered && run.heldout !== true && run.retest === undefined)
}

/** The run a review must cover: the node's last retest, or its only result when it was never retested. */
export function decidingRun(item: Node) {
  return item.runs.findLast((run) => run.answered && run.retest === item.id) ?? lastAnswered(item)
}

export interface Comparison {
  readonly parent: number | null | undefined
  readonly child: number | null | undefined
  /** Improvement in the contract's direction; positive is better. */
  readonly gain: number | undefined
  readonly threshold: number
  /** The node beat its parent's stored result, and a retest of both versions has yet to decide. */
  readonly pending: boolean
  /** The node won its retest. */
  readonly wins: boolean
}

/**
 * A node that beats its parent's stored result only earns a retest: the best of several noisy results is partly luck,
 * and the parent might have done as well on another try. The retest runs both versions again, and its fresh runs alone
 * decide. No gain loses, a gain over the threshold wins, and anything between gets one more batch, because a strict
 * rule on few runs turns down real improvements.
 */
export function compare(loop: State, item: Node): Comparison {
  const contract = loop.contract
  const parentNode = item.parent === undefined ? undefined : node(loop, item.parent)
  const threshold = Math.max(contract?.minGain ?? 0, noise(loop))
  const parent = standing(parentNode)
  const child = mean(lastAnswered(item))
  if (contract === undefined || typeof parent !== "number" || typeof child !== "number")
    return { parent, child, gain: undefined, threshold, pending: false, wins: false }
  const gain = contract.direction === "max" ? child - parent : parent - child
  if (gain <= threshold) return { parent, child, gain, threshold, pending: false, wins: false }
  const batches = retests(item, parentNode!)
  if (batches.length === 0) return { parent, child, gain, threshold, pending: true, wins: false }
  return decide(contract, batches)
}

function decide(contract: Contract, batches: ReadonlyArray<{ readonly parent: Run; readonly child: Run }>): Comparison {
  const parents = batches.flatMap((batch) => batch.parent.values)
  const children = batches.flatMap((batch) => batch.child.values)
  const parent = average(parents)
  const child = average(children)
  // Twice the runs make the means steadier, so the noise a gain must clear shrinks with the number of batches.
  const threshold = Math.max(contract.minGain, spread([parents, children]) / Math.sqrt(batches.length))
  if (parent === null || child === null)
    return { parent, child, gain: undefined, threshold, pending: false, wins: false }
  const gain = contract.direction === "max" ? child - parent : parent - child
  const wins = gain > threshold
  return { parent, child, gain, threshold, pending: !wins && gain > 0 && batches.length < MAX_RETEST_BATCHES, wins }
}

/** The retest batches in which both versions answered. A batch adds one run to the node and one to its parent. */
function retests(item: Node, parent: Node) {
  const theirs = parent.runs.filter((run) => run.retest === item.id)
  return item.runs
    .filter((run) => run.retest === item.id)
    .flatMap((child, index) => {
      const run = theirs[index]
      return run?.answered && child.answered ? [{ parent: run, child }] : []
    })
}

/** What a node's children are compared with: its own retest when it has one, since the result that earned it was lucky. */
function standing(item: Node | undefined) {
  const own = item?.runs.filter((run) => run.answered && run.retest === item.id) ?? []
  return own.length > 0 ? average(own.flatMap((run) => run.values)) : mean(lastAnswered(item))
}

/** Whether loop_run owes the node a retest, also after one was cut short. */
export function awaitsRetest(loop: State, item: Node) {
  return item.status === "answered" && compare(loop, item).pending
}

export function retestReplicates(contract: Contract) {
  return Math.max(contract.replicates, MIN_REPLICATES)
}

/** Why `promote` is refused, or undefined when it may go ahead. */
export function promoteBlocker(loop: State, item: Node) {
  if (item.parent === undefined) return "The baseline is already the first focus; promote a child instead."
  if (item.status !== "answered") return `Node ${item.id} is ${item.status}; only an answered node can be promoted.`
  const run = decidingRun(item)
  if (run === undefined) return `Node ${item.id} has no answered run.`
  const comparison = compare(loop, item)
  if (comparison.pending)
    return `Node ${item.id} still needs its retest against ${item.parent}: call loop_run on it again.`
  if (!comparison.wins)
    return `Node ${item.id} does not beat its parent by more than ${format(comparison.threshold)} (gain ${format(comparison.gain)}). Reject it or refill the round instead.`
  if (item.review?.runID !== run.id)
    return `Node ${item.id} has no review of its last run. Send the loop-critic subagent to review it first.`
  if (item.review.verdict !== "agree") return `The critic disagreed: ${item.review.reason}`
  return undefined
}

/** Why a node may not be run now, or undefined. */
export function runBlocker(loop: State, item: Node) {
  if (loop.status !== "active") return `The loop is ${loop.status}.`
  if (loop.contract === undefined) return "Fix the contract with loop_contract first."
  if (item.status !== "provisional" && !awaitsRetest(loop, item))
    return `Node ${item.id} is ${item.status}: a node a run has answered is frozen. Branch a child instead.`
  if (item.repairs >= MAX_REPAIRS)
    return `Node ${item.id} has failed to answer ${MAX_REPAIRS} times. Ask the user before trying again.`
  return undefined
}

/** Why a new node under `parent` is refused, or undefined. */
export function nodeBlocker(loop: State, parent: string) {
  if (loop.status !== "active") return `The loop is ${loop.status}.`
  const base = baseline(loop)
  if (base === undefined) return "Fix the contract with loop_contract first."
  if (lastAnswered(base) === undefined) return `Run the baseline (${base.id}) before branching from it.`
  if (parent !== loop.focus)
    return `New nodes branch from the current focus (${loop.focus}), the baseline or the last promoted winner, so the tree grows downward.`
  if (loop.round > loop.limits.rounds) return `The loop has used its ${loop.limits.rounds} rounds.`
  return undefined
}

/** Parses the last `<metric>=<value>` or `<metric>: <value>` in a run's output. `null` is `nan`. */
export function parseMetric(output: string, metric: string): number | null | undefined {
  const pattern = new RegExp(
    `(?:^|[\\s,{"'])${escapeRegExp(metric)}["']?\\s*[=:]\\s*([-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?|nan|NaN)`,
    "gm",
  )
  let found: string | undefined
  for (const match of output.matchAll(pattern)) found = match[1]
  if (found === undefined) return undefined
  if (found.toLowerCase() === "nan") return null
  const value = Number(found)
  return Number.isFinite(value) ? value : undefined
}

export function slug(text: string) {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
  return base === "" ? "node" : base
}

/** Output price per million tokens of the Anthropic models the harness uses (2026-12). Unknown models price as Sonnet. */
export const OUTPUT_PRICE: Record<string, number> = {
  "claude-haiku-5-5": 0.5,
  "claude-sonnet-5-5": 10,
  "claude-opus-5-5": 20,
  "claude-fable-5-2": 40,
}

/**
 * The task budget for one model request: the tokens the loop's remaining dollars buy at the model's output price,
 * which undercounts on purpose (input is cheaper), within the API's minimum and the context window.
 */
export function taskBudget(remainingUsd: number, modelID: string) {
  const price = OUTPUT_PRICE[modelID] ?? OUTPUT_PRICE["claude-sonnet-5-5"]!
  const tokens = Math.floor((Math.max(remainingUsd, 0) / price) * 1_000_000)
  return Math.min(MAX_TASK_BUDGET, Math.max(MIN_TASK_BUDGET, tokens))
}

/** Models that accept `output_config.task_budget` (claude-api skill, 2026-11). */
export function supportsTaskBudget(modelID: string) {
  return /^claude-(opus-5|opus-5-5|fable-5|fable-5-1|fable-5-2|mythos-5|mythos-5-1|mythos-5-2|sonnet-5-5|haiku-5-5|opus-4-8|opus-4-7)$/.test(
    modelID,
  )
}

/**
 * Adds the loop's budget to an Anthropic Messages body in the API's own terms: `output_config.task_budget` (tokens)
 * and `output_config.effort`. An effort the request already sets is kept. Returns undefined when nothing changes.
 */
export function withBudget(
  body: unknown,
  input: { readonly tokens: number; readonly effort: string },
): Record<string, unknown> | undefined {
  if (typeof body !== "object" || body === null) return undefined
  const record = body as Record<string, unknown>
  if (typeof record.model !== "string" || !supportsTaskBudget(record.model)) return undefined
  const config = (
    typeof record.output_config === "object" && record.output_config !== null ? record.output_config : {}
  ) as Record<string, unknown>
  return {
    ...record,
    output_config: {
      ...config,
      effort: config.effort ?? input.effort,
      task_budget: { type: "tokens", total: input.tokens },
    },
  }
}

export function addBeta(header: string | null, beta: string) {
  const betas = (header ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
  return [...new Set([...betas, beta])].join(",")
}

/** What the loop needs next, told to the lead in every continuation. */
/** Reviewer rounds an objective loop may use: its round budget, which the user can raise. */
export function judgeLimit(loop: State) {
  return loop.limits.rounds
}

export function nextStep(loop: State) {
  if (loop.quick)
    return "Take the next concrete step. To watch something, start one background shell that sleeps and then checks it (for example `sleep 300 && <check>`) and end the turn; it wakes you with the result. End each turn with the evidence. If the ask turns out to need experiments on a number, say so: the user can start a full loop with /loop."
  if (loop.kind === "objective")
    return "Take the next concrete step toward the goal. Before you end the turn, verify the result and show the evidence: command output, test results or the relevant file contents. A reviewer checks the goal against that evidence."
  if (loop.contract === undefined)
    return "If the goal has a number to move, fix the check contract with loop_contract: the run command, the metric it prints, its direction, the smallest gain that counts, and the replicates per node. If it has none (a feature to ship, a question to answer), call loop_judge instead: the loop then runs until a reviewer finds the goal met from evidence."
  const base = baseline(loop)!
  if (lastAnswered(base) === undefined) return `Run the baseline with loop_run node=${base.id}.`
  const open = loop.nodes.filter((item) => item.parent === loop.focus && item.status === "provisional")
  const ready = open.filter((item) => item.runs.length === 0 || !item.runs.at(-1)!.answered)
  if (ready.length > 0)
    return `Have a worker commit the change for ${ready.map((item) => item.id).join(", ")} in its worktree, then loop_run it. A run that answered nothing needs a repair in place first.`
  const answered = loop.nodes.filter((item) => item.parent === loop.focus && item.status === "answered")
  const pending = answered.filter((item) => awaitsRetest(loop, item))
  if (pending.length > 0)
    return `Finish the retest of ${pending.map((item) => item.id).join(", ")} with loop_run: a win counts only after both versions ran again.`
  const unreviewed = answered.filter((item) => compare(loop, item).wins && item.review?.runID !== decidingRun(item)?.id)
  if (unreviewed.length > 0)
    return `Send the loop-critic subagent to review ${unreviewed.map((item) => item.id).join(", ")}, which beat the parent in a retest. Then promote or reject.`
  if (answered.length > 0)
    return `Decide on ${answered.map((item) => item.id).join(", ")} with loop_move: promote a reviewed win, reject the rest.`
  return `Form round ${loop.round}: the co-equal options of one decision, each a loop_node under ${loop.focus}. Or stop with loop_move if the goal is met or the tree is exhausted.`
}

/** What a run was for, when it is not a node's own result. */
export function label(run: Run) {
  if (run.heldout) return " (held-out)"
  return run.retest ? ` (retest of ${run.retest})` : ""
}

export function format(value: number | null | undefined) {
  if (value === undefined) return "n/a"
  if (value === null) return "nan"
  return Number.isInteger(value) ? String(value) : value.toPrecision(4)
}

/** The tree as text, one line per node, indented by depth. */
export function tree(loop: State) {
  const lines: string[] = []
  const walk = (parent: string | undefined, depth: number) => {
    for (const item of loop.nodes.filter((entry) => entry.parent === parent)) {
      const comparison = compare(loop, item)
      const result =
        item.parent === undefined
          ? format(comparison.child)
          : `${format(comparison.child)} (gain ${format(comparison.gain)})`
      const focus = item.id === loop.focus ? " ← focus" : ""
      lines.push(
        `${"  ".repeat(depth)}- ${item.id} ${item.title} [${item.status}] ${loop.contract?.metric ?? "metric"}=${result}${focus}`,
      )
      walk(item.id, depth + 1)
    }
  }
  walk(undefined, 0)
  return lines.join("\n")
}

/**
 * Every run of the loop, or of one node, newest last: the user's view of OpenResearch's `orx runs` and
 * `orx metrics` (alphaXiv/OpenResearch, MIT), written for this tree.
 */
export function runs(loop: State, nodeID?: string) {
  const metric = loop.contract?.metric ?? "metric"
  const lines = loop.nodes
    .filter((item) => nodeID === undefined || item.id === nodeID)
    .flatMap((item) => item.runs.map((run) => ({ item, run })))
    .toSorted((a, b) => a.run.startedAt - b.run.startedAt)
    .map(({ item, run }) => {
      const values = run.values.map((value) => format(value)).join(", ")
      const codes = run.exitCodes.join(", ")
      const seconds = run.endedAt === undefined ? "?" : ((run.endedAt - run.startedAt) / 1000).toFixed(0)
      return `- ${item.id} ${run.id}${label(run)} @${run.commit.slice(0, 8)}: ${metric}=${values || "none"} · exit ${codes || "?"} · ${seconds}s · ${run.answered ? "answered" : "no answer"}${run.error ? ` · ${run.error}` : ""}`
    })
  return lines.length > 0 ? lines.join("\n") : nodeID ? `No runs of ${nodeID} yet.` : "No runs yet."
}

/** Why the user may not prune a node, or undefined. Pruning steers; it never undoes a recorded answer's meaning. */
export function pruneBlocker(loop: State, item: Node | undefined, id: string) {
  if (item === undefined) return `No node ${id}.`
  if (item.parent === undefined) return "The baseline cannot be pruned."
  if (item.status === "promoted" || item.status === "rejected") return `${item.id} is already ${item.status}.`
  return undefined
}

/** The loop's own spend: the lead's tree since the loop started. Budgets are checked against this. */
export function loopSpend(loop: State, total: Tally) {
  return Math.max(0, total.own + total.below - loop.costAtStart)
}

/**
 * Says what the loop's dollar figure counts, so it is compared with the right part of an API bill: the lead alone
 * reads lower, and so does a bill for a window that misses the spend before the loop started.
 */
export function spendLine(loop: State, total: Tally) {
  const all = total.own + total.below
  const sessions = `${total.sessions} session${total.sessions === 1 ? "" : "s"}`
  return [
    `Spend: $${loopSpend(loop, total).toFixed(2)} by this loop, which counts the lead and every session under it`,
    `since the loop started. All time, this session tree has spent $${all.toFixed(2)}:`,
    `the lead alone $${total.own.toFixed(2)}, and ${sessions} under it (subagents, critic, workers) $${total.below.toFixed(2)}.`,
  ].join(" ")
}

/** With a `Tally` in place of a dollar figure, the status also says what the figure counts (`spendLine`). */
export function status(loop: State, spent: number | Tally, now: number) {
  const minutes = (now - loop.startedAt) / 60_000
  const spentUsd = typeof spent === "number" ? spent : loopSpend(loop, spent)
  return [
    `Loop ${loop.status}: ${loop.goal}`,
    loop.reason ? `Reason: ${loop.reason}` : undefined,
    loop.kind === "objective"
      ? `${loop.quick ? "Quick" : "Objective"} loop: reviewer round ${loop.judged ?? 0} of ${judgeLimit(loop)} · ${minutes.toFixed(0)} of ${loop.limits.minutes} minutes · $${spentUsd.toFixed(2)} of $${loop.limits.usd.toFixed(2)}`
      : `Round ${loop.round} of ${loop.limits.rounds} · ${minutes.toFixed(0)} of ${loop.limits.minutes} minutes · $${spentUsd.toFixed(2)} of $${loop.limits.usd.toFixed(2)} · ${loop.failures} consecutive failures of ${MAX_FAILURES}`,
    typeof spent === "number" ? undefined : spendLine(loop, spent),
    loop.kind === "objective"
      ? "Judged by a reviewer from evidence (no metric)."
      : loop.contract
        ? `Contract: \`${loop.contract.command}\` → ${loop.contract.metric} (${loop.contract.direction}), win > ${format(Math.max(loop.contract.minGain, noise(loop)))}, ${loop.contract.replicates} replicate(s)${loop.contract.heldout ? `, held-out \`${loop.contract.heldout}\`` : ""}`
        : "Contract: not fixed yet",
    loop.nodes.length > 0 ? tree(loop) : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n")
}

/** The write-up at stop: every node, failures included, as OpenResearch's reports do. */
export function report(loop: State, spent: number | Tally, now: number) {
  const sections = loop.nodes.map((item) => {
    const comparison = compare(loop, item)
    return [
      `### ${item.id} ${item.title} (${item.status})`,
      "",
      item.hypothesis,
      "",
      `- Branch: \`${item.branch}\`${item.parent ? `, parent ${item.parent}` : ""}, round ${item.round}`,
      `- ${loop.contract?.metric ?? "metric"}: ${format(comparison.child)}${item.parent ? ` vs parent ${format(comparison.parent)}, gain ${format(comparison.gain)}, threshold ${format(comparison.threshold)}` : ""}`,
      ...item.runs.map(
        (run) =>
          `- Run ${run.id}${label(run)} at ${run.commit.slice(0, 12)}: ${run.answered ? `values ${run.values.map(format).join(", ")}` : `no answer${run.error ? ` (${run.error})` : ""}`}; logs ${run.logs.map((log) => `\`${log}\``).join(", ")}`,
      ),
      item.review
        ? `- Review (${item.review.model ?? "unknown model"}): ${item.review.verdict}, ${item.review.reason}`
        : undefined,
      item.notes ? `- What it taught: ${item.notes}` : undefined,
    ]
      .filter((line) => line !== undefined)
      .join("\n")
  })
  return [
    `# Loop report: ${loop.goal}`,
    "",
    status(loop, spent, now),
    "",
    "Reviews are same-lab (Anthropic models only), which is weaker than OpenResearch's cross-lab review.",
    "",
    "## Nodes",
    "",
    ...sections.flatMap((section) => [section, ""]),
  ].join("\n")
}

/** A skill name as the skills folder takes it. */
export function validSkillName(name: string) {
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64
}

/** Whether a skill's frontmatter pins it, so no proposal may touch it. */
export function pinned(content: string) {
  const front = /^---\n([\s\S]*?)\n---/.exec(content)?.[1]
  return front !== undefined && /^pinned:\s*true\s*$/m.test(front)
}

/** Paths of tests, evals and held-out sets, which a lesson may never steer: a loop must not teach itself to game its measure. */
const MEASURE_PATH =
  /(?:^|[\s`'"(/])[\w./-]*(?:tests?|specs?|evals?|heldout|held-out|holdout|benchmarks?)[\w./-]*\.(?:py|ts|tsx|js|mjs|json|jsonl|ya?ml|toml|csv|sh)\b/i

/** Why a proposal is refused, or undefined. The guards for linking loops to skill edits. */
export function proposalBlocker(
  loop: State,
  input: { readonly skill: string; readonly content: string; readonly evidence: ReadonlyArray<string> },
) {
  if (!validSkillName(input.skill)) return "A skill name is lowercase words joined by hyphens, at most 64 characters."
  if (input.content.length > MAX_PROPOSAL)
    return `A proposal is limited to ${MAX_PROPOSAL} characters; keep lessons short.`
  if (!/^---\n[\s\S]*?\bname:\s*\S[\s\S]*?\bdescription:\s*\S[\s\S]*?\n---/.test(input.content))
    return "The content must be a whole SKILL.md with frontmatter giving name and description."
  const contract = loop.contract
  if (contract !== undefined) {
    for (const command of [contract.command, contract.heldout])
      if (command !== undefined && command.trim() !== "" && input.content.includes(command.trim()))
        return "A lesson may not mention the loop's run or held-out command: the measure is not something a skill steers."
  }
  if (MEASURE_PATH.test(input.content))
    return "A lesson may not point at test, eval, benchmark or held-out files: that is how a loop learns to game its measure."
  if (input.evidence.length === 0) return "Cite the nodes the lesson comes from."
  const nodes = input.evidence.map((id) => node(loop, id))
  const missing = input.evidence.filter((_, index) => nodes[index] === undefined)
  if (missing.length > 0) return `Unknown nodes: ${missing.join(", ")}.`
  const found = nodes as ReadonlyArray<Node>
  const reviewedWin = found.some(
    (item) =>
      item.status === "promoted" && item.review?.verdict === "agree" && item.review.runID === decidingRun(item)?.id,
  )
  const rejected = found.filter((item) => item.status === "rejected" && lastAnswered(item) !== undefined)
  const repeatedFailure = rejected.length >= 2 || rejected.some((item) => (lastAnswered(item)?.values.length ?? 0) >= 2)
  if (!reviewedWin && !repeatedFailure)
    return "A lesson needs a reviewed win (a promoted node the critic agreed with) or a repeated failure (two rejected nodes, or one measured over several replicates). One noisy result is not a rule."
  return undefined
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}
