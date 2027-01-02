# Research harness

Fork-only. Behind the `research` flag. The research harness answers a question with an answer whose every sentence
rests on a quoted, checkable claim, and keeps the whole run on a tamper-evident record in `.research/`.

## Turn it on

`OPENCODE_FLAGS=research`, or `"experimental": { "research": true }` in config. It is on by default in local and dev
builds and off in releases.

## Ask a question

- In any chat, ask a research question: the orchestrator acts as the lead researcher (see
  [orchestrator.md](orchestrator.md)).
- `/research <question>` starts a run explicitly.
- The `research` agent is a session that does nothing else.
- From the command line, `opencode research run <question>`.
- From any HTTP client or the SDK, through the server's research API (below).

## HTTP API

Experimental: the routes may change without compatibility guarantees. They answer `503` where the server runs no
research plugin (the flag is off). Each takes the usual location query (`location[directory]=...`; the SDK's `location`)
and the server's own auth. The SDK has them as `client.experimental.research.start`, `.status` and `.answer`.

| Route                                            | Does                                                                                                                                                                                         |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/experimental/research/runs`           | `{ question, effort? }` starts an unattended run, as `opencode research run` does, and returns `{ id, sessionID, directory }` once its first message is queued. `400` for an empty question. |
| `GET /api/experimental/research/runs/:id`        | The run's status. `404` when no run or session has the id.                                                                                                                                   |
| `GET /api/experimental/research/runs/:id/answer` | The newest answer as the answer view (JSON). `?format=html` gives a standalone HTML document, `?format=markdown` Markdown. `404` until the run has an answer.                                |

- `id` is the lead session's id that `start` returned, or the record's run id (`run-...`) once the protocol is written.
- A run started with an `effort` is held to it: the session carries it as the metadata `research.effort`, and
  `research_protocol` writes the protocol at that effort whatever the lead passes. Without one, the lead chooses.
- The run is the same as one `opencode research run` starts: the `research` agent, the same first message (it follows
  `OPENCODE_RESEARCH_HARNESS` and `OPENCODE_RESEARCH_PROMPTS` in the server's environment), and a session marked unattended, so nothing waits
  on a permission prompt and every denial is kept on the record. The CLI's checks that the config does not deny a tool
  the team needs are not run here.
- Status fields: `stage` (`scoping` before the protocol, `researching`, `answered`), `running` and `outcome` (from the
  lead session), `run`, `question`, `effort`, `answer` (the newest answer's id), `account` (sub-questions asked,
  answered, disclosed and missing), `claims`, `gaps`, `open`, `unfinished`, `budget` (as `research_status` reports it),
  `cost` (the server's recorded cost of the lead and every session that worked in the run, in USD, with sessions it
  could not read counted apart), `denied`, `integrity` and `standing`. `screening` and `review` are passed through when
  the research plugin reports them. Fields typed in the research package (`budget`, `integrity`, `standing`, the answer
  view) are JSON here; their shapes are `Evidence.Budget`, `Integrity.latest`, `Integrity.standing` and
  `AnswerRender.View`.
- Reading a status or an answer never creates a `.research/` record; the run's first research call does.
- The HTML answer is served with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`: it carries
  quoted source text, so nothing in it runs or loads.
- The routes call the research plugin's RPC `opencode.research` (methods `start`, `status`, `answer`; schemas in
  `@opencode/schema/research`), which a plugin or client can also call through `POST /api/rpc/opencode.research/:method`.
- Not here on purpose: MCP servers and connectors as research tools. Research agents are offered their own tools only;
  a source that should reach a run comes in through the library, where its response is stored and checkable.

## How a run works

By default the lead decides how to work, and the program holds it to the record, the checks and the limits: see
[The minimal harness](#the-minimal-harness). The steps below are the fixed workflow of `OPENCODE_RESEARCH_HARNESS=current`.
What this page says of quotes, checks, gaps and limits holds for both, except where that section says otherwise.

1. **Scope.** The lead restates the question, splits it into sub-questions, and writes the protocol with
   `research_protocol` before searching: question, scope, sub-questions, criteria, plan and effort. The record's hash
   chain then shows the criteria came before the evidence.
2. **Read.** One `reader` subagent per open sub-question, each in a fresh context. It finds works on OpenAlex, adds
   them to the library, reads full text, cuts quotes by address, and writes claims. Arithmetic over quoted numbers goes
   through `evidence_compute`, never mental math.
3. **Challenge.** A `critic` (the anti reader) takes each reader's claim ids, without the reader's report, and looks
   for published detractors. Each objection is a quote attached with `evidence_dispute`. When honest searching finds
   none, it records that with `evidence_stands`.
4. **Gaps.** A sub-question that cannot be answered gets a gap (`evidence_gap`) naming the searches it rests on and how
   to close it. Silence is not an answer. The program searches every source for what is missing before it records the
   gap (below).
5. **Answer.** The `writer` cannot search or read. It composes the answer from claim ids with `research_answer`, one
   claim per sentence, and the program numbers the citations. Gaps and unfinished work are disclosed in the answer.

The goal is to assess what the sources support, not to find support: a sub-question the sources support only in part,
disagree on, or do not support is answered by a claim that says so. Answered plus disclosed must equal asked:
`research_answer` refuses until every sub-question has a claim that cites evidence, a gap, or (once the budget is
spent) a place among the unfinished, and `opencode research run` exits 2 when its run ended without an answer.
It then runs the integrity check. With no model, a number no quote or computation result states, a method the record
does not show ("we searched PubMed", "a systematic review"), a claim citing a source that was retracted or drew an
expression of concern (#59, below), or a sentence citing a claim of tier `unsupported` (no shown, verified quote
supports it, such as a claim its quotes only qualify or challenge; integrity version 3) refuses the draft. From
integrity version 9 three kinds of number are no longer taken for invented ones: a power of ten whose superscript the
extracted text lost (10^7, quoted as 107), a number a scan misread (1700, quoted as "I 700"), and digits in a name, a
symbol or the run's question (a year it names, written as a date, or a number with the same word beside it; never a percentage). It also reads one
amount written two ways: "12 thousand" is 12,000 and "16,8" is 16.8, neither of them 12 or 16 alone, 1,200,000 can be
written "1.2 million", and a quoted "twelve hands" states 12 hands (a word this short counts only with its own noun). A figure
nothing states is still refused, and version 8 receipts replay as version 8. A sentence
the sources do not support is written without a claim, and the answer marks it unsupported. Whether a sub-question's
evidence is enough is a model's call: the critic judges it with `evidence_thin`, and a sub-question it judged thin, or
has not judged as its evidence now stands, refuses the draft too, unless a later gap names the search for better
evidence (integrity version 4; earlier verdicts replay with the abstract-or-secondary rule they ran). With no model
again, a sentence that names an author or a year as a citation ("Ranehill et al.", "Western (2011)", "(Western and
Rosenfeld, 2011)") must match the stored authors and year of the sources its claim quotes (integrity version 5, after
an evaluation run found quotes from a 2024 paper credited to "Ranehill et al."): a name none of them wrote, or a year more than three
years from that author's source, refuses the draft. It passes a name from the source's title, an author of a source
another sentence cites (a contrast), and a second-hand report the sentence owns up to ("Smith (2024), citing Ranehill
et al. (2015)", with the name in the quote). Integrity version 6 also passes a name the claim's
quotes contain when the sentence says the finding is reported ("as reported in", "according to", "cited by", "as
summarised in a review", "a commentary reports that"): on that evaluation's answers, 34 of version 5's 37 findings were such honest
second-hand reports. A name the quotes never contain, or one credited as if cited directly, still refuses the draft;
version 5 verdicts replay as version 5. A single name before a year counts as an author only when the library
holds a work by that name, or when the claim's quotes name it and the sentence names no author of the cited sources
(the one-author form of that case), so "Brexit (2016)" and "the United States (2019)" are left alone; words before
a comma ("Similarly, Western (2011)") are not read as co-authors, and a given name never matches; a source with no stored authors leaves the sentence
unchecked, and only the program's and the researcher's metadata count, never an agent's. The finding names the
sources by author, year and title. The writer fixes it, or the researcher accepts the finding with a reason at a terminal
(`opencode research accept`); an agent cannot. Each verdict is recorded as an artifact that replay reruns, and the
answer lists the checks it passed. Beside the integrity check, and with its own version (`research.contrary`), a
sentence that says the library or its sources do not support something, or hold nothing on it, is refused when the
claim it cites has a `challenges` quote attached. The refusal opens with `contrary-evidence:`, quotes the challenging
source, and asks the writer to say the evidence is mixed and what that source found. No model reads the sentence: a
list of wordings does (`denial.ts`), so a paraphrase it does not know gets through, and "does not clearly support" is
read as a hedge. Each claim is refused for this once in a run, once in all after the wrap-up point, and not at all when
under a quarter of the reserve is left in model calls or input tokens. After that the answer is written, the sentence is
marked in it, and the check's artifact, one of the answer's inputs, lists it as `unresolved`.

A fact with one good quote is reported as resting on one source, and never withheld for want of a second. "Does the
quote answer the question?" and "is the evidence enough?" are two judgments: beside enough or thin, `evidence_thin` asks
the critic which claims' own quotes answer the sub-question, for the measure, group, place and period it asks about.
When the critic names a claim and no quote contradicts it (`challenges`), a thin verdict no longer blocks the answer.
The program prints it as a limit after the sentence, "This rests on one source.", or for more than one source that the
critic judged the evidence thin. A draft is refused (`fact-withheld:`) when it leaves such a claim out, says that it is
not established, gives none of its figures (however either is written: "1.2 million" gives 1,200,000), or calls it missing elsewhere: twice a run, once past the wrap-up, and then
the answer is let through with what it withholds marked or listed. A quote that only narrows the claim (`qualifies`) is
no reason to withhold it: the limit then also says that another quote narrows it, and points to the note. A claim the
critic did not name, one a quote challenges, and one that rests on a retracted source are treated as before, and so is a
claim that never names the one year its sub-question asks about. The integrity check still records the thin verdict;
this check (`research.single-source@1`) records which of its findings it answers. It takes the critic's word that a
quote answers the question. "Not established" is found by a list of wordings, and "missing" only where every word of the
statement is in the claim or its quotes.

A statement that something is missing needs a search of every source behind it. `evidence_gap` asks for the missing
fact in at least two wordings, with its period or place and its unit. The program looks for them in every stored text,
titles, headings and tables included (`Sweep`), whatever searches the agent names. While a source comes close the gap is not
recorded (`NOT RECORDED YET`): the agent gets up to three passages from each of the eight closest sources, and
quotes one in a claim or dismisses the source with a reason (other period, other population, other measure, not about
this). A dismissal counts only for passages the agent was given. The gap then reads as the program writes it, "Not found:
orchard yield, 2023. Searched 12 of 12 readable sources; 9 passages checked.", never that no source has it. Its receipt keeps the
terms, the texts searched, and how each match was settled. A claim or a sentence of the answer that says the library
lacks something is refused (`missing-unproven:`); a sentence of the answer can name a gap instead, in `gap`, and the
program puts in the gap's words. When a source added since a gap was checked comes close, `research_status` lists the
gap and the answer's sentence says so.

These checks send a run's agents back eight times in all, a gap twice, the same words once and an answer's drafts twice,
or once after the wrap-up point. After that, at the end of a reader's time or past the wrap-up, a gap is recorded as
"Not checked", and a sentence is written and marked. The checks have their own versions and receipts that replay reruns
(`research.sweep`, `research.missing`). They read words, not meaning: a list of wordings (`absent.ts`) finds the
statements, so a paraphrase it does not know gets through, a source that says the thing in words nobody listed is
not found, and nobody checks that a dismissal is right.

What a run finds and does not use is listed by the program, since a finding is otherwise dropped with nobody deciding
to. `evidence_claim` and `research_claims` name the quotes a session cut that no claim cites. `research_answer` refuses
once a draft that uses only some of the run's claims (`unused-claims:`): the writer rests a sentence on each of the others,
or names it in `leave_out` with a reason. Claims it could not cite are not asked for: the critic's own, those of tier
`unsupported`, and those resting on a retracted source. After that one refusal, or with under a quarter of the reserve
left in model calls or input tokens, the answer is written and lists what it left out under "Found but not used". The
check has its own version and a receipt that replay reruns (`research.unused`). It cannot see a figure that was read and
never quoted.

Only
the lead starts a run: `research_protocol` has its own permission, which the reader, critic and writer are not given,
and it refuses a session that works in its parent's run.

Screening checks each source a run added against the eligibility criteria its protocol fixed before the first
search, as a systematic review does (PRISMA 2020, Page et al., BMJ 2021, doi:10.1136/bmj.n71). `library_screen` takes up
to 50 sources the run added and a call, include, exclude or unsure, with a reason (an exclusion must give one), and
writes one `screening` judgment per source against the protocol, in one commit. It refuses a run with no protocol, a
protocol that states no criteria, and a source the run did not add. Screening a source again revises its judgment, so
the record keeps every earlier call. `research_status` and `opencode research run` report the counts a PRISMA-style flow
needs: sources added, included, excluded, unsure and unscreened. From integrity version 8 an answer may call the run a
systematic review only once every source it added is included or excluded (a source left unsure is undecided), and the
verdict names the screening judgments it passed on; version 7 and earlier verdicts replay as they ran.

Whether a source was retracted, corrected, or drew an expression of concern is looked up, without a model, when
`library_add` confirms its DOI, and again on demand with `library_standing`: Crossref's update metadata (`updated-by`,
which carries Retraction Watch's data) and OpenAlex's `is_retracted`. Each service's answer is stored as it arrived, as
a program artifact over the source, and the standing is read from the newest answer of each service at the record
position asked about, so a lookup that later fails never hides a notice. `research_status` lists the cited sources with
a notice and those never looked up; the answer shows each notice beside the claims that cite the source and marks it in
the references. The claim's tier is not changed: a retraction is a finding the researcher accepts or the writer fixes.

Each source also has an authority card and a rating, with no model. The card is what Crossref and OpenAlex record
about the work's venue, peer review, preprint status, reception, standing, authors and field, each field with the stored
answer and date it came from, or `unknown` with the reason. Rubric v1, the draft on #59 as adopted, grades it A to D
(or unknown) with written reasons; what the metadata cannot settle is unknown, and an unknown never fails a gate.
`library_sources` lists the sources the project holds (short address, authors, year, title, and whether there is text to
read) from the record alone; `research_protocol` returns the first 30 of them to the lead. `library_card` shows a source's card and grade (and looks it up again with `refresh`), `research_claims` gives each
cited source's grade, and `opencode research show <source>` prints both. Readers and the critic are told to weigh sources
by their cards, never by memory, and the critic weighs a detractor by its grade. When the writer composes, the cited
sources' ratings are recorded under the pinned rubric, and the answer marks a claim whose sources are all grade C or D
("grey sources only") and shows each source's grade in its references. Rubric v1 and PDF extractor
`4+pdfjs-6.4.299` are frozen, so results measured with them stay comparable; changing either means a new version
([packages/research-library/FREEZE.md](../packages/research-library/FREEZE.md)).

Every Code Mode program a run's agents execute is kept as a script receipt: its code, each tool call it made in start
order with its input and what came back, and its result. `opencode research replay` runs it again in Code Mode's
interpreter with every tool call answered from that log, so no live call is made, and compares the result's digest. A
program that used `fetch` or another extension, searched the catalog, or read the clock or randomness is unverifiable.

The program enforces the rules: a claim citing a fragment this session never cut is refused, so is a claim that nothing
it cites supports, and nobody types a
citation or byte range.

### Effort and budgets

The protocol's effort sets every budget, and the budget is written into the protocol so runs can be compared:

| Effort     | Sub-questions | Sources each | Full text | Gap rounds | Minutes | Model calls | Input tokens |
| ---------- | ------------: | -----------: | --------- | ---------: | ------: | ----------: | -----------: |
| `fast`     |             2 |            3 | no        |          1 |      10 |          60 |           2M |
| `standard` |             4 |            8 | yes       |          2 |      30 |         260 |          13M |
| `deep`     |             8 |           12 | yes       |          3 |      60 |         500 |          60M |

Each limit keeps a 10% reserve for the wrap-up (`reserve` in the protocol's budgets). Once a run uses the rest of any
limit, it reaches its wrap-up point: searching, adding, reading and sending readers or critics are refused, and a
reader or critic still running is interrupted at its next model call (its lead is told it was cancelled). The lead can
still read the status, record a claim or a gap, look up a source's standing and send the writer, which composes from
what the run holds; what is left is listed as unfinished in the answer. At the limit of model calls or input tokens
itself, every session of the run is interrupted at its next model call, the lead's and the writer's too, so a run cannot
pass its limit by more than the calls already in flight. Each session is interrupted once per run, so a lead the
researcher prompts again afterwards carries on. Minutes start the wrap-up but never interrupt: they keep counting after
a run. None of this binds once the run has an answer. A protocol written before the reserve existed keeps none, and is
never interrupted at its limit: it stops researching there, as before, and the writer may still compose.

Each budget also keeps the critic's share (`critic` in the protocol's budgets, 0.35): for every sub-question that has
had neither a critic's `evidence_thin` judgment nor a gap recorded before any claim answered it, 35% of that
sub-question's even slice of the model calls and input tokens before the wrap-up (21 calls and about 1M tokens at standard effort, 20 calls and 2.4M at deep).
Readers stop at the wrap-up point less those shares: past it no reader may be sent, the lead and readers may not search
or read, and the program stops a reader still running an eighth of a share later, after room to write claims for what
it quoted. Critics may still be sent and search until the wrap-up. A sub-question leaves the count at its first judgment,
enough or thin, or at a gap recorded while no claim answered it (a reader's gap beside its claims, for a full text
it could not reach, leaves the sub-question owed), and never comes back, so the stop point only moves later and
readers get its room back.
Each critic session may spend one share: at three quarters of it the program refuses its searches and reads, so it
can still record and judge, and at the whole share it stops the critic. Every tool result tells the critic how many
model calls it has left, and its last two calls accept only `evidence_thin`, so it judges before it is stopped. A
judgment made then may follow little searching: `research_status` still lists each claim the critic did not pass. A
critic sent for several sub-questions has one share for all of them. The run keeps exactly one share per
sub-question owed, so no critic eats into another's (the lead's own calls still come out of it).

The lead is told to survey first: straight after the protocol one reader takes every sub-question and writes a quoted
claim or a gap on each, then one critic judges those with claims, and further readers go deeper, one sub-question each,
while the budget allows. A run whose readers work one at a time, as on a local model that answers one request at a
time, otherwise spends its minutes on the first sub-question. The cost is thinner evidence where the budget ends early.

A reader may use half the time left before the wrap-up when its first model call starts. For three quarters of that it
may search and read, and each tool result says how long is left; then it may only quote what it has read and write
claims and gaps. Once its time is over it is stopped, though never before three model calls in which to write. A
reader sent again gets a new share.

A minimal run keeps the limits and the wrap-up and none of these shares (see [The minimal harness](#the-minimal-harness)).

A protocol written before the critic's share existed keeps none. An evaluation run is why: at standard effort 15 of 16
runs reached the wrap-up with readers still running, and only 11 of 54 sub-questions got the critic's judgment. The
35% is an estimate (a deep live run spent 48% of its calls on critics), to be measured on the next live runs. The deep run's input-token limit is 60M (it was 25M, which left a deep run with 4 of
its 8 sub-questions because cache reads count in full). The standard run's limits are 260 model calls and 13M input tokens (they were 200 and 10M,
which could not fit four readers and their critics before the wrap-up).

`research run` checks the agents' permissions before it starts. If the user's config denies the subagent tool
(`permission.task`) or `webfetch`, which config rules do for every agent after the research plugin's, it says so and
stops with exit code 1 rather than override the config.

Minutes run from the protocol or the first call made while scoping it. Model calls are the `model` receipts on the
record. Input tokens come from OpenCode's own per-session usage (`Session.Info.tokens`), summed over every session
the record shows working in the run. The lead is counted from its latest prompt before the protocol. If that figure is
not held in memory (after a restart, or once 32 newer prompts have pushed it out, or when it could not be read), the
lead is counted from when the protocol was written; a second protocol written without a new prompt also starts there.
Readers, critics and the writer count in full. `research_status` reports fresh input, cache reads and cache writes
apart, plus output. All three kinds of input count toward the limit, because whether a prefix was still in the prompt
cache depends on timing, not on the run's work, and the limit exists to compare runs.

Usage is recorded when a model step ends, so the step in flight is counted only then. A session that can't be read is
skipped and reported, and its tokens drop out of the count. If the usage can't be counted at all, the token limit goes
unchecked and status says so. The protocol receipt's stored output also holds the lead's usage before the run
(`before`), and the answer receipt's holds what the run had spent when it answered (`budget`). Neither is part of
what the tool returns.

## Agents

| Agent                       | Role                                                 | Tier   |
| --------------------------- | ---------------------------------------------------- | ------ |
| `orchestrator` / `research` | Lead: scope, dispatch, check status, send the writer | lead   |
| `reader`                    | Surveys the sub-questions, or answers one in depth   | narrow |
| `critic`                    | Breaks claims and finds detractors                   | small  |
| `writer`                    | Composes the answer from claims only                 | deep   |
| `reviewer`                  | Reviews the finished answer, sentence by sentence    | small  |

Research agents may use only their own tools and ask you questions: no shell, no edits. Reading files outside the
project, `.env` files, and fetching any URL ask first, so an instruction hidden in a web page cannot read a private file
and send it elsewhere. Readers and critics may message the lead mid-task. Each agent gets its method skills' text in its
system prompt, and every receipt pins the skills it worked under.

### The minimal harness

`OPENCODE_RESEARCH_HARNESS` says how much of the work the program prescribes. `minimal`, the default, leaves the way of
working to the lead. `current` is the team this page describes:

|                        | `current`                                                           | `minimal`                                               |
| ---------------------- | ------------------------------------------------------------------- | ------------------------------------------------------- |
| Who submits the answer | the writer only                                                     | the lead                                                |
| Critic                 | must judge each sub-question's evidence                             | optional; its verdict counts if it gives one            |
| Budget                 | a share kept for each critic, readers stopped at half the time left | one budget for everything, no shares                    |
| Instructions           | a workflow for each role, with its skills pasted in                 | a few sentences; the skills load through the skill tool |
| Time                   | readers and critics hear what is left of their share                | every tool result says what the run has used            |

The rest is the same: the tools and permissions, the record and its replay, quoting by address, the checks that ask no
model, the account of every sub-question (the whole question may be the only one), and the limits with their wrap-up. The
lead may still send a reader, a critic or, after the answer, a reviewer.

A minimal run's protocol says `harness: minimal` and `critic: 0` in its budgets, and what the program requires is read
from there, so an answer reads and replays the same whatever the environment says later. Its receipts pin the short
instructions as `minimal-prompt`. An answer whose evidence no critic judged says that none was required, and lists no
passed check for it. A run whose protocol says nothing was a current one.

Set it in the environment of the server and of `opencode research run`, which stops when the two differ. Any other value
is an error, and so is `OPENCODE_RESEARCH_PROMPTS=lean` without `OPENCODE_RESEARCH_HARNESS=current`: it shortens the
current harness's instructions and changes nothing else.

A run started under `current` keeps that setting's requirements, so its answer must come from a writer. A server with the
default setting cannot finish it, and says so when the lead submits: set `OPENCODE_RESEARCH_HARNESS=current` for that run.

### Method skills

A run chooses its method skills in its protocol, before the first search: `research_protocol` takes `skills`, a list of
skill ids. Leaving it out chooses the defaults (`scope-question`, `search-strategy`, `read-and-quote`,
`find-detractors`, `write-from-claims`, `review-answer`), the skills every run worked under before runs could choose. Each skill serves
one or more roles, and an agent gets the chosen skills of its role, in the order the protocol names them. The build also
ships `scoping-review`, a lead skill for mapping questions (what has been studied, how and where), which a protocol can
choose in place of `scope-question`.

- An id no skill has is refused, and so is a list without `find-detractors`: the program recognizes the critic's work by
  that skill's pin.
- The choice is kept in the stored input of the receipt that wrote the protocol, so it is in the hash chain before any
  search. The protocol body is unchanged. A run recorded before skills were chosen reads as the defaults.
- Every receipt in the run pins the skills its agent worked under. The call that writes the protocol runs before the run
  exists, under the default lead skill, and pins that.
- `opencode research show <run-id>` (or the protocol's id) prints the protocol, the skills it chose and every skill
  pinned on the run's receipts with its count and digest, so two runs can be compared on method.
- A skill is method text only. Each lives in `packages/research/skills/<id>/SKILL.md` with Agent Skills frontmatter
  (`name`, `description`, `metadata`: `research/title`, `research/roles`, `research/default`, `research/required`) and
  may hold `references/*.md` files, which are appended to its text and pinned. The registry refuses any other file and
  any other key, `allowed-tools` included, so a skill cannot add tools or permissions.
- In the lean arm skills are offered through the skill tool instead of pasted in; it loads only the skills the run chose
  for the agent's role.

Research agents compact at about 400k tokens of context (see [orchestrator.md](orchestrator.md#compaction-for-research-agents)).

## Tools

| Namespace  | Tools                                                                                             |
| ---------- | ------------------------------------------------------------------------------------------------- |
| `library`  | `find` (paper search, see below), `add`, `add_many`, `outline`, `read`, `grep`, `search`, `cites` |
| `evidence` | `quote`, `compute`, `claim`, `gap`, `dispute`, `stands`, `check`                                  |
| `research` | `protocol`, `claims`, `status`, `answer`, `view`, `review`                                        |

### Search providers

`library_find` searches one or more providers:

| Provider          | What it indexes                                                                       |
| ----------------- | ------------------------------------------------------------------------------------- |
| `openalex`        | General scholarly index; the default.                                                 |
| `crossref`        | DOI registrations; the first fallback.                                                |
| `semanticscholar` | General scholarly index; the second fallback.                                         |
| `europepmc`       | The life sciences: PubMed, PMC, preprints. Results carry a PubMed id when it has one. |
| `clinicaltrials`  | ClinicalTrials.gov registrations. Results carry a trial id (`NCT` and eight digits).  |

With no `provider` (or `auto`) it searches OpenAlex first. OpenAlex charges for search ($0.001 a query, out of $1 a day
with a free `OPENALEX_API_KEY`, $0.10 without one, reset at 00:00 UTC); its single-work lookups, which `add`, cards and
standing use, are free. When OpenAlex cannot answer (credit spent, down, or refused by the session's rules), search goes
to Crossref, then Semantic Scholar. Once OpenAlex refuses for spent credit, search skips it until 00:00 UTC. `auto` never
falls into Europe PMC or ClinicalTrials.gov: a biomedical or trial search is asked for by name.

Naming one provider searches it alone, and it is an error when it cannot answer. Naming several (`provider: ["openalex",
"europepmc"]`) searches each at once and keeps each one's results apart, so the record shows a deliberate search of
several databases rather than the first that answered: no single database finds every relevant study (Bramer et al.
2017), and trial registries hold the unpublished and ongoing trials journals miss. One provider failing does not stop
the others; the call fails only when none answers.

To keep searches cheap: a search repeated within 24 hours (same provider, query and size) is answered from the
process's cache, and its receipt says when it was fetched (`cachedAt`); each provider is asked only for the fields a
result shows; requests to Semantic Scholar (1.1 s), Crossref (1.1 s, or 0.35 s in its polite pool), Europe PMC (0.35 s)
and ClinicalTrials.gov (1.2 s) go one at a time, spaced that far apart process-wide; and a 429 is retried once after the
wait the server names (up to 30 s). Europe PMC and ClinicalTrials.gov publish no fixed per-second allowance, so their
gaps are conservative choices.

| Variable                   | Effect                                                                                                                           |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCODE_RESEARCH_SEARCH` | `auto` (default): the order above. A provider's name pins the run to it: that provider only, and an error when it cannot answer. |
| `OPENALEX_API_KEY`         | OpenAlex's key, sent as a query parameter that never reaches a receipt.                                                          |
| `S2_API_KEY`               | Semantic Scholar's key (`SEMANTIC_SCHOLAR_API_KEY` also read), sent only as a header to its API.                                 |
| `CROSSREF_MAILTO`          | An address for Crossref's polite pool. None is sent without it, and it is left out of the recorded request.                      |

The indexes rank differently and hold different works: on eight union-decline queries, OpenAlex's and Crossref's top 20
shared a tenth of their titles on average. So results from different providers are never pooled into one list, and
every `library.find` receipt records which provider each list came from. Pin the provider (`OPENCODE_RESEARCH_SEARCH`)
in experiments, and don't pool runs whose searches came from different providers. A pinned run's tool has no `provider`
input and keeps its earlier description (pinned to `openalex`, the text runs had before the other sources were added),
so its prompt does not change; a call that names another provider is refused.

#### What a search keeps in the record

Each provider's raw answer is stored as a blob, in a program `artifact` with no inputs whose transformation names the
provider (`search.europepmc@1`), and the `library.find` receipt names those artifacts in `written`. Its output
(`library.find-output@3`) lists, per provider, the works read from the answer, the request (without credentials or the
polite-pool address), and the answer's origin in the contract's own spelling, `{ by: "service", service, response }`.
So:

- `verify` fails a record that lost an answer, since the contract requires an artifact's bytes.
- `opencode research replay` (and `evidence_check`) reads each stored answer again with that provider's reader and
  requires the works the receipt recorded, with no network. Receipts from before this (output version 2 or 1) are still
  checked for intact files.
- `research_status` lists each provider the run's receipts show answering, with its searches and works, so the method
  sentence can name every database searched. The integrity check (version 7) holds a sentence that says the run
  searched a provider no receipt shows answering, or any database no tool searches.

None of this changes `research-record@1`: an artifact, its transformation and a blob schema are names the contract
leaves to the layer that owns them, so every earlier record keeps its ids.

#### Trial registrations

`library_add` (and `library_add_many`) take `trial`, a ClinicalTrials.gov id from a search result. The registration is
added as a source of CSL type `dataset`, identified as `nct`. Its copy is the registry's JSON record byte for byte, which
is also the origin of every citation field (title, short title, lead sponsor as author, first-submitted date, last
update as `version`, status); its text is the record's fields laid out as sections (summary, description, conditions,
design, interventions, outcomes, eligibility, status), so a quote cites the registry's words by address like any other
text. The registry revises records in place: fetched again with other bytes, a record is another copy. An unattended run
may add a trial id it was not shown, unlike a DOI: the registry's host is fixed, so an id carries nothing to a third
party; it counts toward the run's cap on adds.

The Europe PMC and ClinicalTrials.gov readers follow those services' documented response shapes; they have not yet been
checked against a live answer.

A passage's address names a sentence, such as `ab12:1/p1/s2`. A heading's own words are `p0` of its section. Every passage comes back with its address, and a quote is
cut by it. `library_search` returns whole paragraphs with each sentence numbered, so `[s4]` in `ab12:3/p2` is quoted as
`ab12:3/p2/s4`. `evidence_quote` also takes `words`, a few words copied from the source, and finds the sentence that
holds them within the address, which may then be a paragraph, a section or the whole work. Case, line breaks, and the
forms of quotes and dashes make no difference, and longer wording is found where a PDF's text has stray spaces. Words
that fit several places or none are refused with the places that do hold them. The words only say where: the program
still copies the quote from the stored text. A paragraph named without a sentence is refused, unless it has only one or
`sentences` is given. The quote comes back with the sentences beside it, so one cut a sentence off is seen.

A paragraph that a search has already given a session in full is not printed again: a later search gives its address and
the one sentence that shares most words with the query, marked `repeated`. What the model already has is taken from the
messages of the model call itself, and from the searches made beside it in the same step, so a paragraph a summary
removed is printed in full again. The receipt keeps every hit whole. `library_read` and `library_grep` always print what
they are asked for.

Five of these changes can be switched off, each alone, to measure what it does: `OPENCODE_RESEARCH_OFF` in the
environment of the server and of `opencode research run` takes `sentence-numbers` (numbered search results, quoting by
words and the sentences beside a quote), `unused-findings` (listing what a run found and did not use),
`repeated-passages`, `missing-claims` (the search behind a gap, and refusing statements that something is missing) and
`single-source` (stating a quoted fact on thin evidence with that limit), separated by commas. A name it does not know
is an error. Receipts written by the research agents' tool calls pin what was off as `switched-off`.

A quoted table row also comes with its table's title, column headings and whole row, copied by the program from
the stored source, never typed by a model. They are kept beside the quote, in the receipt of the call that cut it, so the
quote itself and what checks it are unchanged. Where the title or headings are not clearly that table's, they are said not
to be found. The reader, the critic, the writer and the answer all show them. See [packages/research-library/README.md](../packages/research-library/README.md) for how works are added.

## The record

Everything a run does is committed to `.research/` beside the project: sources, copies, extracted texts, quotes,
claims, judgments, and a receipt for every call. Every model call a run makes is kept too, with the exact request and
response bodies, as an audit trail and the count the model-call budget is checked against. The token budget is
counted from OpenCode's session usage, not from these bodies.

- What the record holds and how tiers are derived: [packages/research-record/CONTRACT.md](../packages/research-record/CONTRACT.md).
- How it is stored, verified, exported and replayed, and how skill pins are kept:
  [packages/research-store/STORE.md](../packages/research-store/STORE.md).
- The command line (`opencode research verify|export|replay|show|add|adopt|reject|run`) and its exit codes:
  [packages/research/CLI.md](../packages/research/CLI.md).

### Tiers

Each claim shows a tier, derived from the record and never stored: `unsupported`, `quoted`, `computed` (rests on a
computation that replayed) or `adopted` (you adopted this exact claim revision at a terminal with
`opencode research adopt`). An agent cannot adopt or reject: a ruling counts only when you confirm it at a terminal.

## Independent review

After the answer, the lead sends the `reviewer`. It runs on the lead's model unless config sets another; set
`experimental.small_model` to a different model family for a reading that doesn't share the writer's blind spots. The program writes its brief: the answer and an optional focus (`general`, `method`, `statistics`,
`citations`), never the lead's reasoning. The reviewer reads the numbered sentences with `research_view`, checks them
against the claims, and records one `review` judgment with `research_review`: each finding names a sentence, the issue,
the claim, evidence or fragment it rests on, and the change it asks for. It may also record that the answer held up.
The judgment stores the reviewer's and the writer's models from the model receipts.

Review is advisory. It never blocks or changes the answer, and a failed or skipped review leaves the answer standing.
The answer view and export show a Review section with each finding open or accepted. A researcher accepts a finding at
a terminal with `opencode research accept-review <review> [finding] --reason "..."`, which records a
`review-acceptance` decision bound to the sentence's claim and basis as they stood. The reviewer has its own share of
the budget (`review`, 10% of each limit, after the answer), and the program stops it at that share.

## Testing the checks together

A check must never refuse a true sentence and then accept a false version of it: a writer that only wants its answer
accepted would end up less true than it started. Two tests hold every check to that together, with made-up cases from
`packages/research/test/fixture/cascade.ts`:

- `packages/research/test/cascade.test.ts` pairs a true sentence, which has to pass, with false rewrites, which must
  not. It runs each with every check on, then with each switch of `OPENCODE_RESEARCH_OFF` off, to show which check
  refuses what.
- `packages/core/test/plugin/research-cascade.test.ts` runs whole runs with a scripted writer that sends the truth
  first. If that is refused, it copies damaged text, calls the fact missing or leaves it out until it is accepted.

What the checks get wrong today is an expected failure, with its reason. A test fails when one changes, so a fix has to
remove it. When a new case of this kind turns up, add it to the fixture first.
