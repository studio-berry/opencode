# Fork documentation

This is studio-berry/opencode, a fork of [anomalyco/opencode](https://github.com/anomalyco/opencode) that is the CLI harness
of a research assistant. These pages cover what the fork adds or changes. For
everything else, upstream's docs apply (`services/site/src/docs/content`), except where a page here says otherwise.

| Page                                           | What it covers                                                                                       | Flag            |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------- | --------------- |
| [orchestrator.md](orchestrator.md)             | The orchestrator as default agent, subagent messaging, model tiers, the advisor, research compaction | always on       |
| [loop-mode.md](loop-mode.md)                   | `/loop`, `/loop watch`, `/goal`, budgets, the experiment tree, skill lessons                         | `loop_mode`     |
| [research.md](research.md)                     | The research harness: `/research`, the HTTP API, agents, tools, effort budgets, the record, tiers    | `research`      |
| [live-delivery.md](live-delivery.md)           | `/deliver`: ship a first version, then improved versions until time runs out                         | `live_delivery` |
| [workbench-settings.md](workbench-settings.md) | Settings the desktop app edits, publishing to GitHub, Overleaf sync, moving the data folder          | always on       |
| [checklist.md](checklist.md)                   | The task checklist the server keeps for each chat, and the desktop card that shows it                | always on       |

Package docs:

- [packages/research/README.md](../packages/research/README.md) and [CLI.md](../packages/research/CLI.md)
- [packages/research-library/README.md](../packages/research-library/README.md)
- [packages/research-record/CONTRACT.md](../packages/research-record/CONTRACT.md)
- [packages/research-store/STORE.md](../packages/research-store/STORE.md)

For contributors: branch and sync rules are in [AGENTS.md](../AGENTS.md) (fork lines near the top).

Flags are on by default in local and dev builds and off in releases. Turn one on with `OPENCODE_FLAGS=<flag>` or
`"experimental": { "<flag>": true }` in config.

Where upstream's docs are wrong for this fork: `agents.mdx` lists `build` as the default agent, but chats here open with
`orchestrator`. With the `loop_mode` flag on, upstream's `/goal` starts a quick loop (see [loop-mode.md](loop-mode.md)).
