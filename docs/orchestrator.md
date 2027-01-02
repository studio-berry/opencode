# Orchestrator and model tiers

Fork-only (`packages/core/src/plugin/orchestrator.ts`).

## The orchestrator runs every chat

Every chat opens with the `orchestrator` agent instead of `build`. The desktop app has no agent picker in a chat. It works like a coordinator:

- It answers quick asks itself (a handful of tool calls).
- It delegates deep work, and every file change: to a [thread](#threads) when you would follow the work, else to a
  subagent. `general` takes small supporting changes and multi-step work, `explore` read-only searches, and specialists
  such as the research team their own jobs. It cannot edit files; its shell use is meant for
  quick read-only checks.
- Subagents run in the background. It steers a running one by calling `subagent` again with its `sessionID`.
- A subagent can message it mid-task with the `message_parent` tool (a question that blocks it, or a finding that
  changes the plan). The message arrives as a `<subagent-message>`.
- It combines results into one short answer.

The orchestrator's edit ban is a permission rule, so `"edit": "allow"` in its agent config re-enables editing,
as for Plan.

With the `research` flag on, the orchestrator is also the lead researcher: it answers a research question
in any chat, with helpers where it wants them (see [research.md](research.md)).

## Threads

A thread is a child session led by one of three primary agents. The orchestrator picks the type when it starts one:

| Type | Agent   | For                                                                                                |
| ---- | ------- | -------------------------------------------------------------------------------------------------- |
| Work | `build` | Making or fixing something.                                                                        |
| Plan | `plan`  | An approach you review before anything changes. Once you approve, the same thread goes on as Work. |
| Loop | `loop`  | Improving one measured number over many experiments (see [loop-mode.md](loop-mode.md)).            |

Only the orchestrator can start these; other agents still cannot start a primary agent. Threads run on the
chat's model, as other subagents do, or on the lead tier when config sets [model tiers](#model-tiers).

Loop threads need the opt-in `loop_mode` flag (see [loop-mode.md](loop-mode.md)). With it off, the orchestrator is not
told about them and the desktop app does not offer Loop.

In the desktop app:

- Threads are listed under their chat, with their state, in the sidebar and in the project overview.
- A thread has its own composer. Its picker offers Work, Plan and Loop, and the type you pick applies from your next
  message. Picking Loop starts a loop with that message as the goal.
- Any other child session, such as `explore`, is a helper: you can read it but not type in it.

The TUI still lets you switch a chat's agent.

### Messages between threads

Threads of the same chat can work together without going through the orchestrator:

- `list_threads` names the chat's other threads, with their type and whether they are running.
- `message_thread` sends one of them a message. It arrives at that thread's next step, or wakes it when it is idle. A
  thread that was woken reports to the orchestrator when it finishes, as after any follow-up.

Only threads get these tools. A thread cannot reach a helper, or a thread of another chat; for its own chat it uses
`message_parent`. The receiving model is told that the message is another thread's request and that it approves nothing
on your behalf. The threads of a chat can send each other 30 messages; a prompt from you in the chat or in any of its
threads renews that, so two threads cannot keep each other busy forever.

In the desktop app, a message from another session shows as "From" and the sender's title, then the message, then a link
that opens the sender. This covers messages between threads, `message_parent` messages in the chat, and what the
orchestrator writes to a thread it already started. In the session that sent it, the call shows as "Messaged" and the
recipient's title, which opens it. The TUI shows only who a message is from.

## Replacing the orchestrator

Set `default_agent` in your config to open chats with another agent. This is the only way to change it in the desktop
app, and it is the weaker setup:

- No Work, Plan or Loop threads are started for you, and work is not split across them.
- `/loop <goal>` turns the chat itself into the loop instead of starting a thread.
- With the `research` flag on, the chat's agent no longer leads the research team.

```jsonc title="opencode.jsonc"
{
  "default_agent": "build",
}
```

## Which model runs

Selecting a cloud model is the consent to use it, so there is no extra prompt per run, and nothing moves a session from
a local model to a cloud one by itself. Connecting a key selects nothing. A chat starts on the first of these:

1. The model picked for the chat.
2. The `model` set in config, on the agent or for everything.
3. The model used last, local or cloud.
4. A local model, when one is available.

With none of them, the chat asks for a model. A selected local model that is gone, such as when its app is closed, never
gives way to a cloud model: another local model takes over, or the chat asks. A session that already runs on a local
model fails by name instead.

LM Studio and Ollama models count as local, and so does any provider whose address is on this machine or a private
network. The models Ollama runs in its own cloud do not (`isLocal` in `packages/core/src/model.ts`).

An agent on a local model can't name a cloud model for a subagent, a script, a new session, an automation, or a
generated image or video. Setting that model in config is a selection, so it still works.

## What subagents run on

A subagent inherits the orchestrator's model. The orchestrator sets its effort by how hard the task is, with the
`subagent` tool's `effort` (`minimal`, `low`, `medium`, `high`, `xhigh` or `max`); without one it is `medium`, whatever
effort the orchestrator itself runs at. A model that lacks the level uses its nearest one, the higher on a tie, and a
model without effort levels runs as it is. Code Mode's `agent()` takes the same `effort`.

Another model, or another cloud provider, is used only when config names it, in this order:

1. The model the user asked for in the task.
2. The agent's own model, such as `"agents": { "explore": { "model": "anthropic/claude-haiku-5-5#low" } }`. Put it in a
   project's config to set it for that project. An effort after `#` wins over the one the orchestrator asks for.
3. The agent's tier, below.

When the `subagent` tool finds that model's provider is not connected, the subagent inherits the orchestrator's model. Scripts, commands
and automations keep a model set on an agent, so a missing one fails by name there.

## Model tiers

Tiers set the models of many agents at once. None apply without config:

| Tier                | Agents                                                             | Set by                                                |
| ------------------- | ------------------------------------------------------------------ | ----------------------------------------------------- |
| 0, lead             | `orchestrator`, `build`, `plan`, `research`, `loop`, `loop-critic` | the first entry of `experimental.model_tiers`         |
| 1, deep subagents   | `general`, `writer`                                                | the second entry                                      |
| 2, narrow subagents | `explore`, `reader`                                                | the third entry, or the second when there is no third |
| `small`             | `critic`, `reviewer`                                               | `experimental.small_model`                            |

A missing tier takes the one above it, and entries that are not `providerID/modelID` are skipped. The tiers apply to
every session, local ones included.

### With an OpenCode Go key

With OpenCode Go connected, these models lead the list, and the desktop app's key setup selects the first one Go still
offers ahead of time (`PREFERRED_GO` in `packages/core/src/model.ts`). Starting from that setup selects it:

| Order | Model                    | Id                                |
| ----- | ------------------------ | --------------------------------- |
| 1     | Muse Ember 1.1           | `opencode-go/muse-ember-1.1`      |
| 2     | DeepSeek V4.1 Flash 1214 | `opencode-go/deepseek-v4.1-flash` |
| 3     | Hy4.1 flash              | `opencode-go/hy4-flash`           |
| 4     | MiMo-V2.6-Flash          | `opencode-go/mimo-v2.6-flash`     |

This is the starting model only. A chat does not move to the next one when a request fails or a usage limit is hit.

### The small tier

The `small` tier sits outside the chain: a cheap model from another family, so the agents that check the team's work
(the critic and the reviewer) do not share the writer's blind spots. Without it they run on the orchestrator's model,
which is the writer's model too. `experimental.small_model` sets it, for example to `opencode-go/mimo-v2.6-flash`,
`opencode-go/hy4-flash` or `opencode-go/deepseek-v4.1-flash`. `experimental.agent_tiers` moves any agent to any tier,
`small` included (`{"critic": 1}` puts the critic on the deep subagent tier). Once it is set, the `subagent` tool takes
`model: "small"` too. The model receipts record what each call used.

```jsonc title="opencode.jsonc"
{
  "experimental": {
    "model_tiers": ["anthropic/claude-opus-5-5", "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"],
    "small_model": "opencode-go/hy4-flash",
    "agent_tiers": { "general": "small", "critic": 1 },
  },
}
```

## Advisor

Work never moves to a bigger model by switching. Instead, agents consult a stronger model, which reads the
conversation and returns short advice. Two systems do this, and they never run on the same step:

- **Native advisor.** Anthropic's advisor tool (beta `advisor-tool-2026-03-01`), added to Anthropic requests by an
  `http.request` hook. It allows at most 3 consultations per model call, and is offered only when the advisor ranks above
  the model doing the work (Haiku 5.5 < Sonnet 5.5 < Opus 5.5 < Fable 5.2). Every Anthropic step outside research uses
  it.
- **Harness-run advisor** (`packages/core/src/plugin/consult.ts`). The model doing the work sees an `advisor` tool
  too. When it calls the tool, the harness asks the stronger model itself through `session.generate`, and the advice
  comes back as the tool's result. It serves two kinds of step:
  - **Research agents on Anthropic:** `research`, `reader` and `critic`, plus the orchestrator when the `research`
    flag makes it the lead researcher. They use the same advisor model as the native tool. The native tool returns
    Opus 5.5's advice encrypted, so the record could not keep it, and research needs the record to show what the
    advisor said. The writer's tools are sealed, so it gets no advisor.
  - **Providers other than Anthropic,** with the outside advisor set for that provider.

Because the harness-run advisor goes through `session.generate`:

- It reads the session's context up to the calling agent's previous step: system prompt, tools, earlier turns and tool
  results. The step that calls it is not finished yet, so it is not included; anything from that step goes in `question`.
- Its usage counts toward the session's totals, priced at the advisor's rates.
- Its HTTP call passes the session's hooks, so a research run keeps the request and the advice on the record.

The two systems are to merge once the native tool leaves beta or reaches more platforms, because its built-in advisor
caching makes repeat consults much cheaper.

### Settings

One setting, `experimental.advisor`, covers both systems:

| Setting                            | Default                       | Effect                                                                                                     |
| ---------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `experimental.advisor.model`       | `"anthropic/claude-opus-5-5"` | The Anthropic advisor, for the native tool and for research agents on Anthropic. `false` turns it off.     |
| `experimental.advisor.outside`     | off                           | The outside advisor, as `providerID/modelID`, or a list with one entry per provider. Anthropic is ignored. |
| `experimental.advisor.max_per_run` | `8`                           | Harness-run consults per run: a root session and all its subagents together.                               |
| `experimental.advisor_model`       |                               | Older alias of `advisor.model`. `advisor` wins where both are set.                                         |
| `experimental.consult_model`       |                               | Older alias of `advisor.outside`.                                                                          |

```jsonc
{
  "experimental": {
    "advisor": {
      "model": "anthropic/claude-opus-5-5",
      "outside": ["mistral/mistral-large-4", "amazon-bedrock/us.anthropic.claude-opus-5-5"],
      "max_per_run": 8,
    },
  },
}
```

### Rules for the harness-run advisor

- **Same provider only.** `session.generate` can swap the model only within the session's provider. So a Mistral step
  consults the Mistral entry, and a Bedrock step consults the Bedrock entry. A provider with no entry gets no tool.
  Consulting a model on another provider is not built yet.
- **Rank.** The advisor must outrank the model doing the work. Claude models are ranked by name, including ids that
  wrap one, such as Bedrock's. Any other configured model counts as stronger as long as it is a different model.
- **Limits.** At most 3 consults per model step, and `max_per_run` (8) per run, shared by the lead and its subagents.
  After that the tool stays defined, so the cached prefix holds, and answers that the advisor is unavailable.
- **Output.** The advisor's output is capped at 2048 tokens per consult. Its prompt also asks it to keep to about
  100 words. Advice that hits the cap ends with a note saying it was cut.
- **Failures.** A failure never fails the step. A cap reached, a timeout (90 s), a transcript too long for the
  advisor, a missing model or a provider error each come back as "Advisor unavailable (code). Continue without advice."

Not built yet: nudges for small models that under-call it, and cross-provider consults.

## Compaction for research agents

With the `research` flag on, sessions of the `research`, `reader`, `critic` and `writer` agents compact when their
context reaches about 400k tokens, instead of near the top of the window. Other agents keep the default from
`compaction.buffer`. On a window of 600k tokens or less, the research setting is ignored and the default applies.

This uses a per-agent buffer that core's compaction now supports (`agents.<id>.buffer` in `SessionCompaction`
settings). It is set by the research plugin, not from a config file.
