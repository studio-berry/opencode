# `opencode research`

The research record's command line. Every command but `run` works on the record in `<directory>/.research/`
(`--directory`, default the current directory) and never creates one: a directory with no record fails with
`no research record`. `verify`, `export`, `publish`, `replay` and `show` open the record read-only.

## Exit codes

| Code | Meaning                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | The command did what it was asked.                                                                                                          |
| `1`  | It could not: no record in the directory, an unknown id, a refused or failed call, or no research agent on the server. Nothing was written. |
| `2`  | It ran, and the record failed a check: `verify` or `export` found problems, or `replay` could not confirm every step.                       |

| Command                           | `0`                                                                                                               | `1`                                                                                                                                                                          | `2`                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `verify`                          | The record verifies.                                                                                              | No record.                                                                                                                                                                   | Problems, listed one per line before the count.                               |
| `export <out>`                    | Bundle written and it verifies; each answer rendered into `answers/`.                                             | No record, or `<out>` holds something other than an earlier export of this record, or the record has problems and `<out>` holds an earlier export: it is left as it was.     | Bundle written, but it carries problems that `node verify.mjs` reports too.   |
| `verify --github <owner/repo>`    | The record verifies and continues the one published there.                                                        | As above, or not signed in to GitHub, or nothing is published there.                                                                                                         | As above, or the published head is not one of this record's commits.          |
| `publish <owner/repo>`            | Published, or already there as it is.                                                                             | No record, a record with problems, not signed in, or a repository that cannot take it. Nothing was published.                                                                | —                                                                             |
| `replay [--run]`                  | Every step confirmed, Code Mode scripts run again from their call logs.                                           | No record.                                                                                                                                                                   | A mismatch, an unverifiable step, or nothing to replay.                       |
| `show <id>`                       | The newest revision, as JSON.                                                                                     | No record, or no object has the id.                                                                                                                                          | —                                                                             |
| `add <target>`                    | Added, or declined at the prompt (`nothing was recorded`).                                                        | No record, or the file or URL could not be added.                                                                                                                            | —                                                                             |
| `adopt <claim>`, `reject <claim>` | Ruled, or declined at the prompt (`nothing was recorded`).                                                        | No record, not a claim, or not at a terminal: a ruling counts only when confirmed there.                                                                                     | —                                                                             |
| `accept <verdict> [n]`            | Without `n`, the verdict's open findings, numbered. With `n` and `--reason`, accepted, or declined at the prompt. | No record, no such verdict or finding, no reason, or not at a terminal: an agent cannot accept.                                                                              | —                                                                             |
| `run <question>`                  | The run finished, gaps and "no support" included.                                                                 | The server has no research agent after 30 s (the `research` flag is off), the user's config denies the subagent tool or `webfetch`, the run failed, or it wrote no protocol. | The run ended without an answer: answered plus disclosed did not equal asked. |

`add <target>` prints `already in the library: source <id>` when the library already held the exact bytes the target
answered with (or, for a URL already added with its text, without fetching it again). It is not a failure, but several
URLs that resolve to one source are worth a look: one error page served for all of them reads the same way. A URL whose
path ends in `.pdf` must give a PDF: when it answers, at once or after a redirect, with a page that leads to no PDF (a
maintenance or sign-in page), or with anything else that is not a PDF, the add fails with exit `1` and stores nothing.

Every add commits, a re-add of bytes already held included: the record is an append-only log of calls, and its receipt
records that the researcher asked again (and any text, DOI check or standing that was new). So the head's seq and
digest move on every run of a build script, even when no work is new. Pin a snapshot by its seq and digest after the
last add, and do not re-run the build against a pinned store.

`research_answer` also runs the integrity check before it writes an answer: every number a sentence states
must be in a quote or computation result of its claim (years in context, page and section labels are skipped); a
sentence about the run's own method ("we searched X", "a systematic review", "we found N studies") must match the
protocol and the run's receipts; the critic (a model, not a rule) must have judged each sub-question's evidence
enough as it now stands (`evidence_thin`, an `integrity` judgment of mode `thin-evidence`), unless a gap recorded after
a "thin" judgment names the OpenAlex search or fetch that failed to find better (once the budget is spent, unjudged or
thin evidence is disclosed instead); no sentence may cite a claim of tier `unsupported` (version 3): a sentence
the sources do not support is written without a claim, and the answer marks it; and an author or year a sentence
names as a citation ("Ranehill et al.", "(Western, 2011)") must match the stored metadata of the sources its claim
quotes (version 5), unless the quotes contain the name and the sentence says the finding is reported, such as
"according to" or "as reported in" (version 6).
A refused draft names its verdict (an artifact). `accept <verdict>` lists its open findings, and `accept <verdict> <n>
--reason "..."` records the researcher's acceptance of one, confirmed at a terminal. An acceptance stands only while
the finding rests on the same claim and evidence revisions. `replay` reruns each verdict at its recorded fence.

A run that ends with open sub-questions recorded as gaps, or that finds the sources do not support the question, has
finished: it exits 0. The answer discloses each gap. 1 means the run could not finish (#31 item 1). 2 means a run it started (a protocol written since the command began) has no answer: `research_answer`
composes one only once every sub-question is answered by an evidenced claim or disclosed as a gap or as unfinished, so a
run without one did not account for what it was asked.

`run` uses the running server, or starts one for itself when none is running. The server needs the `research` flag
(`OPENCODE_FLAGS=research` or `experimental.research`; on by default in local and dev builds). With
the flag off it prints `the server has no research agent; turn the research flag on with OPENCODE_FLAGS=research or
experimental.research` and exits `1` without starting a session.

`run` never waits on a permission prompt. It creates its session with the metadata `{ "unattended": true }`, which the
subagents it sends inherit. In such a session:

- Core denies any permission request that would ask (`Permission.Unattended`, settled as `[]`), even with the research
  plugin missing. Configured denies and allows still apply first.
- The research plugin keeps each denial in the record as a `research.denied` receipt (what was asked, by which agent).
  `research_status` lists the run's denials, the answer has a section "Not done: nobody was present to approve these",
  and `run` prints how many there were. A sub-question a denial leaves unanswered is recorded as a gap.
- Web access goes only through the library tools' gate: `library_find`, `library_add`, `library_add_many` and
  `library_standing` may fetch a URL the program worked out (OpenAlex, Crossref, a DOI's resolution, the PDF a landing
  page links to, redirects), never a URL the model typed or any URL on its host, and never a loopback, link-local or
  private address (not even when a config allows `webfetch`). A URL a model types asks, so it is denied and kept;
  add the work by DOI instead. A page that needs JavaScript is not rendered, since a browser follows redirects without
  asking the gate.
- `library_add` and `library_add_many` take only DOIs the run has seen: one a `library_find` result named, one a stored
  work holds as its identifier or prints whole in its text or reference list, or one in the question put to `run`. A
  DOI a model made up could carry what it read to whoever holds the DOI's prefix, so it is refused before any fetch and
  kept as a denial. A URL that names a DOI (doi.org, arXiv, bioRxiv) is held to the same rule, and a seen DOI is sent
  in its normal form (lower case, no resolver prefix). The record itself (`.research/`) is never added as a work, in
  any session, since its text is what agents wrote.
- A model still chooses which seen works to add and in what order, and a paper written to steer it can name many real
  DOIs whose open-access copies sit on one host. Each add tells that host a little, so a run may ask for at most twice
  the sources its protocol plans (sub-questions times sources for each; 192 for a deep run, and before a protocol).
  Works asked for count, added or not, and a call past the cap is refused and kept as a denial. What is left: within
  the cap, the choice still carries a few bits per add to whoever hosts the works.
- Agents are offered the research team's tools only (the `library_`, `evidence_` and `research_` tools, by name, `subagent`,
  `message_parent`, `todowrite`, `skill`, `read`, `glob`, `grep`, Code Mode's `execute`). Shell, raw `webfetch` and
  `websearch`, edits, MCP tools and `question` are not offered, and a call to one, from a Code Mode program too, is
  refused and kept as a denial. A Code Mode program's own `fetch` is denied by the rule above.
- Researcher acts stay at the terminal: `accept`, `adopt` and `reject` confirm at a TTY, no agent has a tool for them,
  and nothing in an unattended run allows anything but the library gate.

The mark is never cleared: core keeps it through any later metadata update, and a subagent created with metadata of
its own still carries it.

Before a fetch is allowed, its host name is resolved, and a name that resolves to a loopback, link-local or private
address, or that does not resolve within 5 seconds, is denied. The library then resolves the name once more for the
request itself, refuses it if any address is local, and connects to the address it checked without resolving again,
so a name that answers with a public address and then a private one (DNS rebinding) never reaches the private one.
Where a proxy is set (`HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY`), the proxy resolves names, so for a host it serves
the library uses the ordinary `fetch`: the check before the request is then all there is, and the proxy's own rules
decide the rest. A host `NO_PROXY` names (the host, a domain it is in, optionally with a port, or `*`; CIDR ranges are not
read) goes direct and is pinned as without a proxy. When some hosts go through the proxy, `run` says at its start that
DNS rebinding protection is off for them, and `research_status` says so in the run.

`export <out>` writes to a new or empty directory, or brings an earlier export of the same record up to date. The bundle
carries a `.gitattributes`, so it can be committed to git and cloned with every byte intact. See
[research-store](../research-store/STORE.md#export).

`publish <owner/repo>` pushes that export to GitHub and `verify --github <owner/repo>` checks the record against it. They
use `GH_TOKEN` or `GITHUB_TOKEN`, else the GitHub CLI's sign-in (`gh auth login`). A repository that does not exist is
created private; a public one needs `--public`. Only SHA-256 repositories are accepted: see
[GitHub](../../docs/research.md#github).

`export` also renders every answer in the record into `<out>/answers/<answer-id>.html` and `.md`, with no model: each
sentence links to the claim it rests on, with the claim's tier, or shows `unsupported`; each cited claim's quotes and
computations appear once in the evidence appendix, with back-links to the sentences that cite it; a number a sentence
states that its claim's evidence does not is marked, by the integrity check's rule, and the checks the answer passed are
listed with any finding the researcher accepted. Tiers are derived at the record's head, so a claim adopted after
the answer shows as adopted. Deriving the `computed` tier runs each computation's stored script again. The open items
use the budget the answer recorded. An answer the record cannot render (a missing file or revision) is reported and
skipped; the bundle and the exit code are unchanged. The renderer is `@opencode/research/answer` (reads the record) and
`@opencode/research/answer-render` (pure view to Markdown or HTML, for the desktop app's answer view). Each open item and
unanswered question ends with an action chip (`Run Critic Now`, `Find Evidence Now`, `Search Again Now`,
`Find More Sources`): a `<button data-action data-prompt>`. `data-prompt` is the prompt (`AnswerRender.actionPrompt`)
the desktop answer view puts in a new session's message box; the exported page has no scripts, so there the chip is a
label.

Detractor and "critic stands" labels count only critic receipts that pin the critic skill as this build ships it, so an
export by a later build that changed the skill drops those labels from older answers.

`packages/cli/test/research.test.ts` runs each code above.
