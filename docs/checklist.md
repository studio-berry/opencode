# Task checklist

When a chat's work takes several steps, the server keeps a checklist of it and clients show it: one sentence on what the
agent will do, and each step as done, under way or not started. The harness creates and updates the list. The model can
also write it, but nothing depends on it remembering to.

## When a list appears

- The agent sends one with `todowrite` (3 or more steps), or
- it has worked for 2 steps with tool calls without a list, or ends its turn with subagents of its own still running. The
  server then asks it for a list, with one extra model call that adds nothing to the conversation.

A quick question ends before that and gets no list. The model can also answer that the task is too small for one.

Top chats and Work, Plan and Loop threads have checklists. Helper subagents don't, and neither do unattended sessions such as
research runs: for both, `todowrite` is taken out of the tools, so their prompt and cost stay as they were.

## How it stays true

- **A step completes only against finished work.** One successful tool call since the last step closed backs one step. A
  step marked done without one stays open, whoever marked it, and `todowrite`'s result says so. A failed call, a command
  that exits with an error and a command left running back nothing. A subagent counts once its run succeeds. The reply that
  ends a turn backs one step, for steps such as "Report what was found".
- **The server reviews the list** after 2 steps with tool calls without a change, and when a turn ends. It asks the model
  which steps the conversation shows finished, and applies the same rule to the answer.
- **The model sees changes it did not make**, in a short message before its next step.
- One step is in progress while any is left. The next prompt clears a finished list.

This checks that work happened, not that it was the right work: a successful call that has nothing to do with a step can
still back it.

## Cost

Each draft and review is one short model call on the session's own model and context, and the agent waits for it (60 seconds
at most). After two failed or unusable reviews in a row the server stops asking until the next prompt.

Turn the checklist off in config:

```json
{ "experimental": { "checklist": false } }
```

## In the desktop app

The card sits between the conversation and the composer. Under it is a line with what runs now and for how long. Select the
title to fold the steps; the card folds itself once the work is done. A long list scrolls and follows the step in progress. Icons hold still under Reduce Motion, and nothing
spins while the chat is stopped. It takes the place of the to-do pill, which still shows for servers without the checklist.

## For clients

RPC `opencode.checklist` (`packages/schema/src/checklist.ts`):

- `get({ sessionID })` returns the checklist, or `null`.
- `changed` carries `{ sessionID, checklist }` on every change, as the event `rpc.opencode.checklist.changed`.

`phase` is `running`, `background` (waiting on work the chat left running) or `stopped`. `activity` is what runs now. After a
server restart the list is still there and reads `stopped`.

The code is in `packages/core/src/plugin/checklist.ts` and `packages/core/src/plugin/checklist/`.
