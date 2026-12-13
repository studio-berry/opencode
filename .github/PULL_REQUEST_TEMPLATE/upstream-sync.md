<!-- Upstream sync: merge anomalyco/opencode dev (the `upstream` branch) into `main`.
     The daily sync-upstream workflow opens these with this body. If you open one by
     hand, use ?template=upstream-sync.md. Merge with a merge commit, never squash or rebase. -->

### Upstream range

<!-- anomalyco/opencode commits this brings in, e.g. compare link old...new and the count. -->

### Conflicts

<!-- Whoever resolves this (any agent or person): list every conflicted file from `git merge upstream`, or write "None". -->

| File | Fork change it collides with | Upstream change |
| --- | --- | --- |
|  |  |  |

### Conflict resolution plan

<!-- Whoever resolves this (any agent or person): fill this in BEFORE resolving, and wait for review if the PR is a draft.
     For each conflicted file, say which side wins or how the two are combined, and why.
     Defaults: take upstream for files the fork doesn't own; keep the fork's research
     packages (packages/research*), fork-check, sync workflows and AGENTS.md fork lines;
     for bun.lock, take upstream's then run `bun install` to regenerate, never hand-merge. -->

### Resolution done

<!-- Whoever resolves this (any agent or person): what you actually did, if it differs from the plan, and the follow-ups left. -->

### Verification

<!-- Commands run after resolving (bun install, typecheck, lint, the research packages' tests) and their results. -->

- [ ] `bun install` with no lockfile drift
- [ ] Typecheck and lint pass
- [ ] Research package tests pass
- [ ] fork-check is green on this PR
