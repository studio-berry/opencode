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

## Model tiers

Agents get their model by tier, from the lead down:

| Tier                | Agents                                                             | Default                                  |
| ------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| 0, lead             | `orchestrator`, `build`, `plan`, `research`, `loop`, `loop-critic` | `anthropic/claude-sonnet-5-5`            |
| 1, deep subagents   | `general`, `writer`                                                | `anthropic/claude-haiku-5-5`             |
| 2, narrow subagents | `explore`, `reader`                                                | the tier-1 model unless a third is given |
| `small`             | `critic`, `reviewer`                                               | `opencode-go/mimo-v2.6-flash`            |

Swap the chain with `experimental.model_tiers`, lead first. A missing tier takes the one above it, and entries that are
not `providerID/modelID` are skipped. An agent's own `model` in config still wins.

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

Work never moves to a bigger model by switching. Instead, agents consult a stronger model through Anthropic's advisor
tool (beta `advisor-tool-2026-03-01`), which reads the conversation and returns advice. It is added to Anthropic
requests by an `http.request` hook, at most 3 consultations per model call, and only when the advisor ranks above the
model doing the work (Haiku 5.5 < Sonnet 5.5 < Opus 5.5 < Fable 5.2).

| Setting                             | Default                       | Effect                                                 |
| ----------------------------------- | ----------------------------- | ------------------------------------------------------ |
| `experimental.advisor_model`        | `"anthropic/claude-opus-5-5"` | The advisor, as `providerID/modelID` (Anthropic only). |
| `experimental.advisor_model: false` |                               | No advisor.                                            |

## Compaction for research agents

With the `research` flag on, sessions of the `research`, `reader`, `critic` and `writer` agents compact when their
context reaches about 400k tokens, instead of near the top of the window. Other agents keep the default from
`compaction.buffer`. On a window of 600k tokens or less, the research setting is ignored and the default applies.

This uses a per-agent buffer that core's compaction now supports (`agents.<id>.buffer` in `SessionCompaction`
settings). It is set by the research plugin, not from a config file.
