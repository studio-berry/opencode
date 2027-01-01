# @opencode/research

The research harness plugin: tools, agents, skills, `/research`, and model-call capture. Core loads it only when the
`research` flag is on (`packages/core/src/plugin/internal.ts`), so it stays out of core's runtime dependencies.

User guide: [docs/research.md](../../docs/research.md). Command line: [CLI.md](CLI.md).

| File              | What it holds                                                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/index.ts`    | The plugin: opens the record lazily (no `.research/` until the first research call), installs tools, agents, skills and `/research`.       |
| `src/tools.ts`    | The `library_*`, `evidence_*` and `research_*` tools, and the budget gate that refuses spending tools once a run's budget is spent.        |
| `src/evidence.ts` | Quotes, computations, claims, gaps, disputes, protocol and effort budgets, run status.                                                     |
| `src/agents.ts`   | The research, reader, critic and writer prompts, their permission rules and default models, and the orchestrator's lead-researcher prompt. |
| `src/skills.ts`   | The method skill registry: reads `skills/<id>/SKILL.md`, checks a protocol's choice, builds each agent's method text and pins.             |
| `src/method.ts`   | Puts a run's chosen skills into its agents' requests in place of the defaults; in the lean arm, refuses loading a skill the run left out.  |
| `skills/`         | One folder per method skill: SKILL.md (frontmatter, then the method text) and optional `references/*.md`. Listed in `src/skill-files.ts`.  |
| `src/capture.ts`  | `Capture`: keeps every model call of a run on the record as a `model` receipt. Registered last so it sees the request as sent.             |
| `src/record.ts`   | The record handle shared by the plugin and capture.                                                                                        |
| `bench/record.ts` | 10k-receipt benchmark for the record's graph indexes.                                                                                      |

Related packages: [research-record](../research-record/CONTRACT.md) (the contract),
[research-store](../research-store/STORE.md) (storage, verify, export, replay),
[research-library](../research-library/README.md) (adding and reading works).
