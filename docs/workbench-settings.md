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
| Project defaults     | project         | The model and effort new chats start with, and the model of each type of agent         |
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
- **A project's model goes to the agent that leads its chats**, in place of that agent's own. The other agents run on
  their chat's model, unless the project or the configuration gives them one. The project's wins. A model whose provider
  is not connected is skipped until it is.
- **An agent's effort is optional.** One saved with its model wins over the effort asked for with a task.
- **Templates are untrusted input.** An archive with a link, a password, a path outside its folder, or more than 200 MB
  or 2,000 files is refused.
- **The order of providers is a person's own**, kept by the app beside their favorite models, not by the server. Move up
  and Move down sit in each provider's menu on the Models page, and the chat's model picker follows. Free models stay
  last, and a provider that is not connected keeps its place.
- **Model sizes on the computer page are estimates**: 0.56 bytes a weight, as common four-bit formats average, plus
  1.5 GB.

## Publishing to GitHub

`opencode.publishing` (`packages/core/src/plugin/publishing.ts`) puts a project in a private GitHub repository and can
keep it up to date. It uses the person's own `gh` sign-in and stores no token. Its settings are in
`<data>/publishing/settings.json`.

- **A check comes first.** It covers every commit that would be sent, not only the files there now: files over 100 MB,
  names such as `.env` or `id_rsa`, and known token formats in up to 20,000 file versions of up to 1 MB. A finding, or a
  check that could not finish, needs the person's agreement. It is a net with holes, not proof that nothing is secret.
- **Only the checked commit is pushed**, never by force, and only after GitHub confirms that the repository is private.
- **Keep up to date** uploads new commits after a chat's turn. Sub-agents and unattended runs never start an upload, and
  a finding stops it until the person looks.
- **Publish new projects** is off by default and leaves out projects that were there before it was turned on.
- The remote is named `github`, because a project's id comes from `origin`.

## Overleaf

`opencode.overleaf` (`packages/core/src/plugin/overleaf.ts`) keeps a folder of a project in step with an Overleaf
project, through Overleaf's Git integration and the person's Git token. Overleaf offers that integration on paid plans.

- The sync works on its own copy in `<data>/overleaf/`. The project's own Git repository is never read or changed.
- The token is kept there as text in a file only its owner can read, and is given to Git for `git.overleaf.com` alone.
- A file changed on both sides is a conflict: neither copy changes until the person picks one, or keeps both.
- If one side suddenly has no files, the sync stops instead of emptying the other.
- Local files that a sync deletes, or that the person replaces with Overleaf's, are kept in `<data>/overleaf/kept/`.
- Build output, hidden files, links and files over 50 MB are not synced.

## Moving the data folder

`opencode.relocation` (`packages/core/src/plugin/relocation.ts`) plans and schedules a move of the server's data folder.
The next `serve` makes it, before its log or database opens the folder (`packages/core/src/relocation/move.ts`, whose
header lists every step and how a crash at each is undone).

- The data is copied and compared, its databases are checked, and then a link is put at the usual path. Programs and
  permissions that use the usual path keep working.
- The original stays beside it as `<folder>.old-<id>` until the person deletes it.
- If something is using the folder, the server starts as usual and the move waits for a later start.
- If the disk with the data is missing, the server does not start. Starting would show an empty set of chats.
- The server cannot be reached during a move, which takes as long as the copy.
