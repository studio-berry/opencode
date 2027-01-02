# Loop mode

Fork-only (`packages/core/src/plugin/loop.ts`, `loop/model.ts`). Loop mode drives one measurable goal through an
experiment tree, after alphaXiv/OpenResearch's auto-research loop. While it is on, it also replaces upstream's `/goal`.

It is off by default in every build. Turn it on with `OPENCODE_FLAGS=loop_mode` or `experimental.loop_mode: true`
(`all` and `all_flags` leave it off). With it off, `/goal` is upstream's goal reviewer and the `loop_*` tools are absent.

## Two kinds of loop

| Start with                                  | Kind            | What it does                                                                                                                                                                                                        | Default budget                      |
| ------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `/loop <goal>`                              | Experiment loop | Starts a Loop thread (see below), fixes a run command that prints a number, and searches an experiment tree for a better number. Needs a git repository.                                                            | 20 rounds, 120 minutes, $5          |
| `/loop watch <what>` or `/goal <objective>` | Quick loop      | Stays on the session's own agent. No metric, tree or critic: after each turn a reviewer checks the conversation against the goal and asks the agent to continue until the evidence shows it met. Works outside git. | 50 reviewer rounds, 240 minutes, $1 |

Only one loop runs per session. `/loop clear` ends it.

### Where an experiment loop runs

In a chat the orchestrator leads, `/loop <goal>` starts a Loop [thread](orchestrator.md#threads) under the chat, and the
chat stays with the orchestrator. In a thread, or in a chat led by another agent, it switches that session to the `loop`
agent. Run the other `/loop` commands in the session that has the loop.

In the desktop app, choose Loop in the composer's plus menu and type the goal. In a thread you can also pick Loop as its
type. Changing a Loop thread to Work or Plan pauses its loop. `/loop resume` turns the thread back into Loop
and continues it; picking Loop again starts a new loop with your next message as the goal.

## How an experiment loop runs

1. **Contract.** The lead fixes the contract once with `loop_contract`: the run command (it must print
   `<metric>=<value>`), the metric, its direction (`max` or `min`), the smallest gain that counts, replicates per node
   (3 to 5), and optionally a held-out command and a per-replicate timeout. It never changes afterwards.
2. **Baseline.** `n0` is the code as it stands, in its own git worktree. Its replicates set the noise floor.
3. **Rounds.** Each round is the co-equal options of one decision, each a node branched from the current focus with
   its own worktree and branch. A worker subagent changes and commits the node; `loop_run` runs every replicate on the
   committed code and reads the metric from the logs. Uncommitted edits do not run.
4. **Retest.** A node that beats its parent's stored result by more than the minimum gain and the baseline's noise has
   not won yet. `loop_run` reruns both versions at once and decides on the fresh runs (see [Wins](#wins)).
5. **Moves.** After each result the lead refills (runs the next option), promotes, rejects or stops. Only a node that
   won its retest can be promoted, and a fresh-context `loop-critic` must agree with it after reading the raw logs and
   the diff. A node a run answered is frozen; a run that answered nothing is repaired in place, and after two failed
   runs the loop asks you.
6. **Stop.** The loop stops on its budget, after three consecutive failed or regressed runs, when a node cannot be
   repaired, or when the lead stops it. If a held-out command is set, it runs on the winner and the baseline before the
   loop may stop as done. The lead then writes what each node taught and proposes skill lessons.

The lead (`loop`) cannot edit files: workers do. The lead and critic run on the lead model tier (see
[orchestrator.md](orchestrator.md)).

### Wins

Comparing a new result with the parent's stored one rewards luck: among several noisy results the best is partly chance,
and the parent might have done as well on another try. So a first result only earns a retest.

- A retest runs the parent and the node again on the commits already measured, in turns, swapping which goes first. Each
  runs as often as the contract's replicates, which is at least three.
- Only the retest's runs decide. With no gain the node loses. It wins when its gain exceeds both the minimum gain and the
  noise, here the standard deviation of the retest's runs within each version.
- Anything in between gets one more batch. Both batches then count, and the noise to clear is divided by √2 because the
  means rest on twice the runs. Still inside it is not a win.
- Later children of a winner are compared with its retest, not with the first result.

The first batch costs at least six runs, and a close call costs as many again, so budget time for it. If a retest is cut
short or a run crashes, its batch is dropped and `loop_run` on the same node repeats only the retest. The run command should leave tracked files
unchanged: a retest is refused while either worktree has edits.

How often a change that does nothing is credited, simulated with normally distributed noise and a minimum gain of 0
(20,000 trials a cell). The last two columns are for a change that really improves the metric by one and two standard
deviations.

| Replicates | False win, stored result only | False win, with retest | Real gain of 1 SD found | Real gain of 2 SD found |
| ---------- | ----------------------------- | ---------------------- | ----------------------- | ----------------------- |
| 1          | 50%                           | 10%                    | 76% → 56%               | 92% → 91%               |
| 2          | 25%                           | 5%                     | 58% → 43%               | 85% → 84%               |
| 3          | 17%                           | 3%                     | 55% → 41%               | 88% → 87%               |
| 5          | 9%                            | 1%                     | 53% → 41%               | 93% → 93%               |

These are rates for one node. They add up: a loop that only tries changes that do nothing, one after another until it
stops on three without a gain, still credits one in 29% of loops at 1 replicate, 19% at 2, about 15.5% at 3 and 7% at 5 (from
75%, 52%, 43% and 32%). That is why a contract needs at least three replicates: fewer would credit 19% or more of such
loops. Loops started before this minimum keep their contract, but their retests still run each version three times. Use
more replicates, or a minimum gain, when the metric is noisy.

The design follows two preprints: [EviMap](https://arxiv.org/abs/2612.48915), where setups that had failed every earlier
try passed 32% of fresh ones unchanged, and [Ruler-SI](https://arxiv.org/abs/2612.43788), where strict significance rules
turned down many real improvements and extra runs on close calls worked better.

### Files

Everything a loop writes is under `<repo>/.loop/<loop id>/`, kept out of `git status`:

- one worktree per node (`n0-baseline`, ...), each on its own branch;
- `logs/<node>-<run>-<replicate>.log`, one per replicate;
- `report.md` at the end, with the tree, spend and skill proposals.

## Commands

| Command                                             | What it does                                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `/loop <goal>`                                      | Start an experiment loop.                                                                                   |
| `/loop watch <what>`                                | Start a quick loop that watches something, such as a job.                                                   |
| `/goal <objective>`                                 | Start a quick loop (upstream's `/goal`, now an alias). The app's and TUI's goal pill shows it.              |
| `/loop status`                                      | Contract, budget and spend, tree, log folder, report.                                                       |
| `/loop tree`                                        | The experiment tree.                                                                                        |
| `/loop runs [node]`                                 | Each run's metric values, for all nodes or one.                                                             |
| `/loop logs <node>`                                 | The last 40 lines of each replicate log of the node's latest run.                                           |
| `/loop prune <node> [reason]`                       | Reject a node yourself. It does not count as a failure.                                                     |
| `/loop pause`, `/loop resume`                       | Pause, or resume a paused loop. Resuming over a limit is refused until you raise it.                        |
| `/loop clear`                                       | End and forget the loop.                                                                                    |
| `/loop budget [rounds=N] [minutes=N] [usd=N]`       | Show or raise the limits of the running loop. With no loop running, saves them for the session's next loop. |
| `/loop adopt <proposal>`, `/loop reject <proposal>` | Rule on a skill proposal (see below).                                                                       |

Only you raise a limit; the agent cannot.

## Budgets

The loop checks rounds, minutes and dollars every 30 seconds and whenever the lead would go idle, and pauses when one
runs out (`/loop budget` then `/loop resume` to go on). Dollars are the loop's spend since it started, summed over
the lead session and every session under it (subagents, the critic, workers and their own subagents), as core records
each session's cost.

`/loop status` and `report.md` spell that out on a `Spend:` line, with the all-time figures beside it: the lead alone,
and the sessions under it with their count. Compare an API bill with the figure that covers the same calls. The lead's
own cost reads lower than the bill for the whole loop, and the loop's figure leaves out what the session spent before
the loop started.

Every Anthropic request in a running loop also carries the budget in the API's own terms: a task budget
(`output_config.task_budget`, beta `task-budgets-2026-03-13`) sized from the dollars left, and an effort level. The lead
and critic use `high` and workers `medium`. Quick loops use `medium` for the agent's own turns and `low` for anything it
delegates.

## Skill lessons

When an experiment loop stops, the lead proposes lessons for the skills (what worked, and dead ends), each citing its
nodes, and the `loop-critic` reviews each one. Nothing changes until you rule:

- `/loop adopt p1` needs an agreeing critic review. It writes the skill to `.opencode/skills/<name>/SKILL.md` (or the
  existing skill's file), stamped with `origin: loop`, the loop and proposal ids, and the evidence. It refuses a pinned
  skill, or one that changed since the proposal was made.
- `/loop reject p1` drops it.

Later loops load adopted lessons into their opening prompt as data to weigh, not rules to obey.

## Differences from upstream `/goal`

Upstream's `GoalPlugin` (`goal.ts`) is kept unedited for clean syncs but is no longer registered. The loop serves its
RPC (`opencode.goal`) so the goal pill and its dialog (pause, resume, clear) work with loops, and the objective
reviewer reuses goal's prompt (`loop/judge.txt`).
