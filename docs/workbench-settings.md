# Workbench settings

Settings a person edits in the desktop app that the server keeps and applies. They live in one core plugin,
`opencode.workbench` (`packages/core/src/plugin/workbench.ts`), which serves them over an RPC
(`packages/schema/src/workbench.ts`). The pages are the built-in desktop plugin `packages/desktop/plugins/workbench`.

A **global** setting holds for every project. A **project** setting holds for one, and is kept in the server's own data
folder, never in the project's files, so it is not committed or shared with the project.

| Setting              | Scope           | What it does                                                                           |
| -------------------- | --------------- | -------------------------------------------------------------------------------------- |
| Instructions         | global, project | Text every agent reads. The global one is `AGENTS.md` in the config folder             |
| Skills               | global          | Add, change and remove your own skills, in `skills/<id>/SKILL.md` in the config folder |
| Environment          | global, project | Variables for the commands agents run                                                  |
| Literature databases | global, project | Which databases a research search may use                                              |
| Paper templates      | global          | LaTeX templates agents are told about, from a `.tex` or `.zip` file                    |
| Project defaults     | project         | The model, effort and agent new chats start with                                       |
| Sub-agents           | global          | How deep agents may start other agents: `experimental.subagent_depth` in config        |
| Remove project       | project         | Deletes the project's chats and settings here. Its folder is never touched             |

## Where it is kept

`<data>/workbench/`:

- `settings.json`: databases and project defaults
- `variables.json`: environment variables, readable by its owner alone
- `instructions/<project id>.md`: project instructions
- `templates.json` and `templates/<id>/`: paper templates
- `removed-skills/`: removed skills, which can be put back for 30 days

Every open project watches these files, so a change made in another window or by hand is picked up. A file that cannot be
read keeps the last good settings and is never overwritten.

## Rules worth knowing

- **Saves carry a version.** Instructions and skills are saved with the version that was opened. If the file changed
  since, the save is refused with `conflict`.
- **Secrets are not encrypted, and agents can read them.** A variable marked secret is never sent back to the app, but it
  is stored as text, and a command an agent runs can print it. Variables are not sent to remote machines.
- **Some names are refused**: `PATH`, `HOME`, `LD_*`, `DYLD_*`, `NODE_OPTIONS`, `GIT_SSH*` and others that change which
  program runs (`packages/core/src/workbench/variables.ts`).
- **Databases stay on the record.** With no database named, a search tries the general indexes that are on, and lists
  each one turned off among those it did not search. A database that is off is refused when an agent names it. A server
  started with `OPENCODE_RESEARCH_SEARCH` searches that database alone and ignores this setting.
- **A project's model wins over an agent's own** for the agents a chat can start with. Sub-agents keep theirs. If the
  model's provider is not connected, chats use the inherited model until it is.
- **Templates are untrusted input.** An archive with a link, a password, a path outside its folder, or more than 200 MB
  or 2,000 files is refused.
- **Model sizes on the computer page are estimates**: 0.56 bytes a weight, as common four-bit formats average, plus
  1.5 GB.
