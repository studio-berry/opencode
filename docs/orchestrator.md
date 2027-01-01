# Orchestrator and model tiers

Fork-only (`packages/core/src/plugin/orchestrator.ts`).

## The orchestrator is the default agent

Every chat opens with the `orchestrator` agent instead of `build`. It works like a coordinator:

- It answers quick asks itself (a handful of tool calls).
- It delegates deep work, and every file change, to subagents: `general` for changes and multi-step work, `explore`
  for read-only searches, and specialists such as the research team. It cannot edit files; its shell use is meant for
  quick read-only checks.
- Subagents run in the background. It steers a running one by calling `subagent` again with its `sessionID`.
- A subagent can message it mid-task with the `message_parent` tool (a question that blocks it, or a finding that
  changes the plan). The message arrives as a `<subagent-message>`.
- It combines results into one short answer.

`build` and `plan` are unchanged and still selectable. To open chats with another agent, set `default_agent` in your
config. The orchestrator's edit ban is a permission rule, so `"edit": "allow"` in its agent config re-enables editing,
as for Plan.

With the `research` flag on, the orchestrator is also the lead researcher: a research question in any chat runs the
reader, critic and writer team (see [research.md](research.md)).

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

## Model tiers

Agents are grouped in tiers, from the lead down. The defaults of the subagent tiers apply only in a session that runs on
a cloud model; in a session on a local model, subagents run on the session's model:

| Tier                | Agents                                                             | Default                                  |
| ------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| 0, lead             | `orchestrator`, `build`, `plan`, `research`, `loop`, `loop-critic` | the model selected for the session       |
| 1, deep subagents   | `general`, `writer`                                                | `anthropic/claude-haiku-5-5`             |
| 2, narrow subagents | `explore`, `reader`                                                | the tier-1 model unless a third is given |
| `small`             | `critic`, `reviewer`                                               | `opencode-go/mimo-v2.6-flash`            |

Set the chain with `experimental.model_tiers`, lead first. It then applies to every session, local ones included. A missing tier takes the one above it, and entries that are
not `providerID/modelID` are skipped. An agent's own `model` in config still wins.

### With an OpenCode Go key

With OpenCode Go connected, these models lead the list, and the desktop app's key setup selects the first one Go still
offers ahead of time (`PREFERRED_GO` in `packages/core/src/model.ts`). Starting from that setup selects it:

| Order | Model                    | Id                                |
| ----- | ------------------------ | --------------------------------- |
| 1     | Muse Ember 1.1           | `opencode-go/muse-ember-1.1`      |
| 2     | DeepSeek V4.1 Flash 1214 | `opencode-go/deepseek-v4.1-flash` |
| 3     | Hy4.1 flash              | `opencode-go/hy4-flash`           |
| 4     | MiMo-V2.6-Flash          | `opencode-go/mimo-v2.6-flash`     |

Subagents follow: one whose tier model has no connected provider runs on the model of the chat that started it, whether
the subagent tool, a Code Mode script, a command or an automation starts it. The critic and the reviewer stay on the
small tier, which is a Go model. A `model` set on an agent in config is kept by scripts, commands and automations, so a
missing one still fails by name.

This is the starting model only. A chat does not move to the next one when a request fails or a usage limit is hit.

### The small tier

The `small` tier sits outside the chain: a cheap model from another family, so the agents that check the team's work
(the critic and the reviewer) do not share the writer's blind spots. `experimental.small_model` picks it; the choices
are `opencode-go/mimo-v2.6-flash` (default), `opencode-go/hy4-flash` and `opencode-go/deepseek-v4.1-flash`, and any
other `providerID/modelID` also works. `experimental.agent_tiers` moves any agent to any tier, `small` included
(`{"critic": 1}` puts the critic back on Haiku). The `subagent` tool takes `model: "small"` too. When the small model's
provider is not connected, the subagent runs on its sender's model, and the model receipts record what each call used.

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
