# Live delivery

Fork-only (`packages/core/src/plugin/delivery.ts`), a port of Qwen's Live Delivery. Behind the `live_delivery` flag.

Live delivery has the agent ship a working first version fast, then keep publishing better, checked versions until a
time budget runs out, taking your feedback as it goes.

## Turn it on

`OPENCODE_FLAGS=live_delivery`, or `"experimental": { "live_delivery": true }` in config. Like other flags, it is on by
default in local and dev builds and off in releases.

## Commands

| Command                         | What it does                                                                                  |
| ------------------------------- | --------------------------------------------------------------------------------------------- |
| `/deliver [budget] <objective>` | Start a delivery, for example `/deliver 2h a pendulum experiment`. The budget defaults to 1h. |
| `/deliver`                      | Show the running delivery.                                                                    |
| `/deliver extend <time>`        | Add time, such as `30m` or `2h`.                                                              |
| `/deliver stop`                 | Wrap up: the agent publishes what is already usable and finishes.                             |

Messages you send during a delivery are kept as feedback. Each published version names the feedback it answers.

## What the agent does

The agent gets four tools, in the `delivery` namespace:

- `delivery_plan` commits to the next version: title, scope, observable acceptance criteria, and when it expects to
  publish. It starts with the smallest version that serves the core purpose.
- `delivery_publish` publishes it. Every acceptance criterion needs a passing check with exactly its name; a failed or
  unrun check is never reported as passed. A plan changed by feedback needs its checks run again.
- `delivery_status` reads the objective, time left, versions, the current plan, and unanswered feedback.
- `delivery_done` finishes, only when you stop it or time runs out.

When the agent would go idle with time left, it is told to plan the next version. A deadline timer wraps the delivery
up when the budget runs out. After three continuations in a row without progress, the delivery stops instead of
looping until its deadline. A delivery started by an earlier server process stops rather than resuming on its own.
Finished deliveries stay readable for 30 days.
